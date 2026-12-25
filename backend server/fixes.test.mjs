import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createBillingServer, checkConfiguration } from './server.mjs';
import { razorSubscriptionEntitlement, ProviderError } from './providers.mjs';
import { reconcile } from './maintenance.mjs';
import { ruleValue } from './shops.mjs';

const DAY = 86400000;
const { privateKey } = generateKeyPairSync('ed25519');

test('.dockerignore includes backend server/portal required by Dockerfile', () => {
  const ignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8');
  assert.match(ignore, /^!backend server\/portal\s*$/m);
});

test('razorSubscriptionEntitlement rejects refunded and disputed cycles', () => {
  const now = Date.now();
  const info = { plan_id: 'plan_1', quantity: 1, status: 'active', paid_count: 1, current_end: Math.floor(now / 1000) + 3600 };
  assert.equal(razorSubscriptionEntitlement(info, 'plan_1', now).active, true);
  assert.equal(razorSubscriptionEntitlement(info, 'plan_1', now, { refunded: true }).active, false);
  assert.equal(razorSubscriptionEntitlement(info, 'plan_1', now, { disputed: true }).active, false);
});

test('reconcile does not starve healthy rows when 5+ rows fail with 4xx errors', async () => {
  const now = Date.now();
  const { db, close } = createBillingServer({ privateKey });
  try {
    db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run('a1', 'a@b.example', 'Shop', 'IN', 'x', now);
    const ins = db.prepare('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,status,expiry,verified,created,last_attempt) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    for (let i = 1; i <= 6; i++) {
      ins.run('bad' + i, 'a1', 'dev', 'pro_monthly', 'razorpay', 'sub_bad_' + i, 'active', now + 10 * DAY, now - 5 * DAY + i, now - 5 * DAY, 0);
    }
    ins.run('good1', 'a1', 'dev', 'pro_monthly', 'razorpay', 'sub_good_1', 'active', now + 10 * DAY, now - 2 * DAY, now - 2 * DAY, 0);

    const payments = {
      verifyCheckout: async (row) => {
        if (row.provider_id.startsWith('sub_bad_')) throw new ProviderError('Plan mismatch', 400);
        return { active: true, expiry: now + 30 * DAY };
      },
      verifyPlay: async () => ({ active: false, expiry: 0 }),
    };

    const res = await reconcile(db, payments, () => now);
    assert.equal(res.failed, 6);
    assert.equal(res.active, 1);
    assert.equal(db.prepare('SELECT verified FROM purchases WHERE checkout_id=?').get('good1').verified, now);
    // Failing rows must not extend `verified` (offline lease), only `last_attempt`.
    assert.ok(db.prepare('SELECT verified FROM purchases WHERE checkout_id=?').get('bad1').verified < now - 4 * DAY);
    assert.equal(db.prepare('SELECT last_attempt FROM purchases WHERE checkout_id=?').get('bad1').last_attempt, now);
  } finally {
    close();
  }
});

test('global email spray from other IPs does not lock out owner login or password change', async () => {
  let time = Date.now();
  const { server, close } = createBillingServer({ privateKey, env: { TRUST_PROXY: '1' }, now: () => time });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, session, ip) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        ...(session ? { authorization: 'Bearer ' + session } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    const user = { email: 'owner@example.com', password: 'owner-password-1', business: 'Owner Shop', country: 'IN', deviceId: 'owner-device-123456', platform: 'android' };
    const reg = await call('POST', '/v1/register', user, null, '10.0.0.1');
    assert.equal(reg.status, 200);
    // 45 failed attempts spread across 9 attacker IPs (5 each).
    for (let ip = 2; ip <= 10; ip++) {
      for (let i = 0; i < 5; i++) {
        time += 10000;
        assert.equal((await call('POST', '/v1/login', { ...user, password: 'wrong-password-1' }, null, `10.0.0.${ip}`)).status, 401);
      }
    }
    time += 61000;
    const loginRes = await call('POST', '/v1/login', user, null, '10.0.0.1');
    assert.equal(loginRes.status, 200);
    assert.equal((await call('POST', '/v1/password/change', { current: user.password, password: 'owner-password-2' }, loginRes.data.session, '10.0.0.1')).status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('shops ruleValue rejects empty comma entries instead of mapping them to 0%', () => {
  assert.equal(ruleValue('gst.rates', '500,1800,'), null);
  assert.equal(ruleValue('gst.rates', '500,,1800'), null);
  assert.equal(ruleValue('gst.rates', ''), null);
  assert.equal(ruleValue('gst.rates', '0,500,1800'), '0,500,1800');
});

test('checkConfiguration warns in live mode when REQUIRE_DEVICE_KEY is not enabled', () => {
  const res = checkConfiguration({ PAYMENT_MODE: 'live', RAZORPAY_KEY_ID: 'rzp_live_1', RAZORPAY_WEBHOOK_SECRET: 's' });
  assert.equal(res.problems.length, 0);
  assert.ok(res.warnings.some((w) => w.includes('REQUIRE_DEVICE_KEY')));
});

test('razorSubscriptionEntitlement flags externally cancelled subscriptions', () => {
  const now = Date.now();
  const res = razorSubscriptionEntitlement({ plan_id: 'plan_1', quantity: 1, status: 'cancelled', paid_count: 1, current_end: Math.floor(now / 1000) + 3600 }, 'plan_1', now);
  assert.equal(res.active, true);
  assert.equal(res.canceled, true);
});

test('sync join is idempotent per device and does not create duplicate members', async () => {
  const { server, db, close } = createBillingServer({ privateKey });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, session) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer ' + session } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    const reg = await call('POST', '/v1/register', { email: 'sync@example.com', password: 'strong-password-1', business: 'Sync Shop', country: 'IN', deviceId: 'sync-device-123456', platform: 'android' });
    db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,revoked,reason,issued_by) VALUES(?,?,?,?,?,0,?,?)').run('g1', reg.data.account.id, 'pro_monthly', Date.now(), Date.now() + 30 * DAY, 'test', 't');
    const made = await call('POST', '/v1/sync/companies', { name: 'Biz', salt: 'a'.repeat(24), check: 'b'.repeat(40) }, reg.data.session);
    assert.equal(made.status, 201);
    const j1 = await call('POST', `/v1/sync/companies/${made.data.id}/join`, {}, reg.data.session);
    const j2 = await call('POST', `/v1/sync/companies/${made.data.id}/join`, {}, reg.data.session);
    assert.equal(j1.status, 200);
    assert.equal(j2.status, 200);
    assert.equal(j1.data.member, j2.data.member);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sync_members WHERE company_id=?').get(made.data.id).n, 1);
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('delayed razorpay webhook is not dropped before purchase row exists', async () => {
  const { server, db, close } = createBillingServer({ privateKey, env: { RAZORPAY_WEBHOOK_SECRET: 'secret' } });
  const { createHmac } = await import('node:crypto');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const raw = JSON.stringify({ payload: { subscription: { entity: { id: 'sub_missing_yet' } } } });
    const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
    const r = await fetch(base + '/webhooks/razorpay', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_early_1' },
      body: raw,
    });
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM webhooks WHERE id=?').get('evt_early_1').n, 0);
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('account delete succeeds when Razorpay subscription was already cancelled externally', async () => {
  const { cancelRenewals } = await import('./platform.mjs');
  const { db, close } = createBillingServer({ privateKey });
  try {
    const now = Date.now();
    db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run('u1', 'u1@example.com', 'Shop', 'IN', 'x', now);
    db.prepare('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,status,expiry,verified,created,canceled) VALUES(?,?,?,?,?,?,?,?,?,?,0)').run('c1', 'u1', 'dev1', 'pro_monthly', 'razorpay', 'sub_gone', 'active', now + DAY, now, now);
    const payments = { cancelCheckout: async () => { throw new ProviderError('Subscription is already cancelled', 400); } };
    await cancelRenewals(db, payments, 'u1', now);
    assert.equal(db.prepare('SELECT canceled FROM purchases WHERE checkout_id=?').get('c1').canceled, 1);
  } finally {
    close();
  }
});

test('POST /v1/webshops rejects invalid X25519 keys with 400', async () => {
  const { server, db, close } = createBillingServer({ privateKey });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const regR = await fetch(base + '/v1/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'web@example.com', password: 'strong-password-1', business: 'Web Shop', country: 'IN', deviceId: 'web-device-123456', platform: 'android' }),
    });
    const reg = await regR.json();
    db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,revoked,reason,issued_by) VALUES(?,?,?,?,?,0,?,?)').run('g2', reg.account.id, 'business_monthly', Date.now(), Date.now() + 30 * DAY, 'test', 't');
    // All-zero X25519 public key (low-order point) is rejected by crypto.createPublicKey / invalid JWK.
    const r = await fetch(base + '/v1/webshops', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + reg.session },
      body: JSON.stringify({ shop: 'shop1234', name: 'Store', kind: 'shopify', secret: 'a-very-long-webhook-secret', key: 'not!valid!base64!' }),
    });
    assert.equal(r.status, 400);
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('signup auto-trial grants configured plan and days for new accounts', async () => {
  const t = Date.now();
  const { server, db, close } = createBillingServer({ privateKey, now: () => t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reg = async (email, platform, deviceId) => {
    const r = await fetch(base + '/v1/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'strong-password-1', business: 'Trial Shop', country: 'IN', deviceId, platform }),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    // Default is off -> free tier.
    const offRes = await reg('free@example.com', 'android', 'free-device-123456');
    assert.equal(offRes.status, 200);
    assert.equal(offRes.data.tier, 'free');

    // Turn on 14-day Pro trial.
    db.prepare('INSERT OR REPLACE INTO app_settings VALUES(?,?)').run('trialPlan', 'pro');
    db.prepare('INSERT OR REPLACE INTO app_settings VALUES(?,?)').run('trialDays', '14');
    const cfg = await (await fetch(base + '/v1/app-config?platform=windows')).json();
    assert.deepEqual(cfg.trial, { plan: 'pro', days: 14 });

    const pcRes = await reg('trialpc@example.com', 'windows', 'trial-pc-123456789');
    assert.equal(pcRes.status, 200);
    assert.equal(pcRes.data.tier, 'pro');
    assert.ok(pcRes.data.licence);
    const grant = db.prepare('SELECT product,expiry,issued_by FROM admin_grants WHERE account_id=?').get(pcRes.data.account.id);
    assert.equal(grant.product, 'pro_monthly');
    assert.equal(grant.issued_by, 'trial');
    assert.equal(grant.expiry, t + 14 * DAY);

    // Same device registering a new email must NOT get a second free trial.
    const secondRes = await reg('trialpc2@example.com', 'windows', 'trial-pc-123456789');
    assert.equal(secondRes.status, 200);
    assert.equal(secondRes.data.tier, 'free');
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('POST /v1/licence/check verifies, logs unlicensed/retired/blocked/clock-rollback events, and signs proofs', async () => {
  const { createHash, verify } = await import('node:crypto');
  const { createPublicKey } = await import('node:crypto');
  const pubKey = createPublicKey(privateKey);
  const t = Date.now();
  const { server, db, close } = createBillingServer({ privateKey, now: () => t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const check = async (body) => {
    const r = await fetch(base + '/v1/licence/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-app-version': '1.6.0' },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    // Missing licence logs an event and returns a valid Ed25519 proof.
    const m = await check({ deviceId: 'unlicensed-device-1', platform: 'windows', status: 'missing', clientTime: t });
    assert.equal(m.status, 200);
    assert.equal(m.data.revoked, false);
    const [p, s] = m.data.proof.split('.');
    assert.equal(verify(null, Buffer.from(p, 'base64url'), pubKey, Buffer.from(s, 'base64url')), true);
    // Repeat within 10 minutes is deduplicated.
    await check({ deviceId: 'unlicensed-device-1', platform: 'windows', status: 'missing', clientTime: t });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM licence_events WHERE device_id=?').get('unlicensed-device-1').n, 1);

    // Routine valid offline check is not logged.
    const validHash = createHash('sha256').update('valid-code').digest('hex');
    db.prepare('INSERT INTO admin_offline_licences(id,device_id,business,account_id,created,expiry,retired,reason,issued_by,code_hash) VALUES(?,?,?,?,?,?,0,?,?,?)')
      .run('off-1', 'valid-pc-device-123', 'Shop', null, t - DAY, t + 30 * DAY, 'Paid', 'owner', validHash);
    const ok = await check({ deviceId: 'valid-pc-device-123', platform: 'windows', status: 'offline_active', codeHash: validHash, clientTime: t });
    assert.equal(ok.data.revoked, false);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM licence_events WHERE device_id=?').get('valid-pc-device-123').n, 0);

    // Clock rollback (>1h off) is flagged and logged.
    const clk = await check({ deviceId: 'valid-pc-device-123', platform: 'windows', status: 'offline_active', codeHash: validHash, clientTime: t - 5 * 3600000 });
    assert.equal(clk.data.status, 'clock_rollback');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM licence_events WHERE device_id=? AND status=?').get('valid-pc-device-123', 'clock_rollback').n, 1);

    // Retired offline key is revoked online.
    db.prepare('UPDATE admin_offline_licences SET retired=1 WHERE id=?').run('off-1');
    const ret = await check({ deviceId: 'valid-pc-device-123', platform: 'windows', status: 'offline_active', codeHash: validHash, clientTime: t });
    assert.equal(ret.data.revoked, true);
    assert.equal(ret.data.reason, 'licence_retired');

    // Blocked device is revoked online.
    db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run('ba1', 'b@example.com', 'B', 'IN', 'x', t);
    db.prepare('INSERT INTO devices VALUES(?,?,?,?,?,0)').run('ba1', 'blocked-device-1234', 'windows', t, t);
    db.prepare('INSERT INTO admin_device_blocks VALUES(?,?,1,?,?)').run('ba1', 'blocked-device-1234', 'Piracy', t);
    const blk = await check({ deviceId: 'blocked-device-1234', platform: 'windows', status: 'offline_active', clientTime: t });
    assert.equal(blk.data.revoked, true);
    assert.equal(blk.data.reason, 'device_blocked');
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

test('webshop secrets encrypt at rest and remain readable from plaintext rows', async () => {
  const { randomBytes } = await import('node:crypto');
  const { encryptSecret, decryptSecret } = await import('./portal.mjs');
  const key = randomBytes(32);
  const enc = encryptSecret('my-super-secret-webhook-value', key);
  assert.ok(enc.startsWith('enc1:'));
  assert.ok(!enc.includes('my-super-secret'));
  assert.equal(decryptSecret(enc, key), 'my-super-secret-webhook-value');
  assert.equal(decryptSecret('legacy-plaintext-secret', key), 'legacy-plaintext-secret');
});

test('backupDatabaseAsync runs in worker thread and produces a valid backup', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { backupDatabaseAsync } = await import('./maintenance.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'sb-worker-'));
  const dbPath = join(dir, 'live.sqlite');
  const bkpDir = join(dir, 'backups');
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES(1, 'ok');");
    } finally {
      db.close();
    }
    const res = await backupDatabaseAsync(dbPath, bkpDir, Date.now(), 5);
    assert.ok(res.size > 0);
    const copy = new DatabaseSync(join(bkpDir, res.name), { readOnly: true });
    assert.equal(copy.prepare('SELECT v FROM t WHERE id=1').get().v, 'ok');
    copy.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /v1/play/verify records a payment ledger entry once per expiry cycle', async () => {
  const t = Date.now();
  const payments = {
    mode: 'test',
    hasGoogle: true,
    hasRazor: false,
    supported: () => false,
    verifyPlay: async () => ({ active: true, expiry: t + 30 * DAY }),
  };
  const { server, db, close } = createBillingServer({ privateKey, payments, now: () => t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const reg = await (await fetch(base + '/v1/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'play@example.com', password: 'strong-password-1', business: 'Play Shop', country: 'IN', deviceId: 'play-device-123456', platform: 'android' }),
    })).json();
    const r1 = await fetch(base + '/v1/play/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + reg.session },
      body: JSON.stringify({ product: 'pro_monthly', token: 'play-tok-abcdef12345' }),
    });
    const r2 = await fetch(base + '/v1/play/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + reg.session },
      body: JSON.stringify({ product: 'pro_monthly', token: 'play-tok-abcdef12345' }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const rows = db.prepare("SELECT provider,amount,status FROM payments WHERE provider='play'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].amount, 14900);
    assert.equal(rows[0].status, 'captured');
  } finally {
    await new Promise((r) => server.close(r));
    close();
  }
});

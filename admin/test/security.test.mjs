import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createAdminServer } from '../server.mjs';
import { createAdminUser } from '../auth.mjs';

test('admin queries ignore prototype keys and deleted accounts cannot be modified', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const authKey = randomBytes(32);
  const mail = { configured: true, sent: [], async send(m) { this.sent.push(m); } };
  const admin = createAdminServer({ privateKey, authKey, mailer: mail });
  const owner = createAdminUser(admin.db, { email: 'owner@test.example', name: 'Owner', role: 'owner', password: 'strong-owner-password-1' });
  admin.db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run('del-1', 'deleted-del-1@deleted.invalid', 'Deleted account', 'IN', '!', Date.now());
  await new Promise((r) => admin.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${admin.server.address().port}`;
  const req = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        origin: base,
        'content-type': 'application/json',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json(), cookie: r.headers.getSetCookie?.() || [] };
  };
  try {
    const step1 = await req('POST', '/api/login', { email: owner.email, password: 'strong-owner-password-1' });
    assert.equal(step1.status, 200);
    const code = /(\d{6})/.exec(mail.sent.at(-1).text)[1];
    const step2 = await req('POST', '/api/login/verify', { challenge: step1.data.challenge, code });
    assert.equal(step2.status, 200);
    const cookieHeader = step2.cookie.map((c) => c.split(';')[0]).join('; ');
    const csrf = step2.cookie.find((c) => c.startsWith('sbcsrf=')).split(';')[0].split('=')[1];
    const auth = { cookie: cookieHeader, 'x-csrf-token': csrf };

    // Prototype keys must not trigger HTTP 500.
    const qRes = await req('GET', '/api/accounts?plan=constructor&sort=constructor', null, auth);
    assert.equal(qRes.status, 200);

    // Deleted accounts must be rejected by account/control, grants/issue, and offline/issue.
    assert.equal((await req('POST', '/api/account/control', { accountId: 'del-1', paused: true, deviceLimit: null, reason: 'Check deleted' }, auth)).status, 409);
    assert.equal((await req('POST', '/api/grants/issue', { accountId: 'del-1', tier: 'pro', days: 30, reason: 'Check deleted' }, auth)).status, 409);
    assert.equal((await req('POST', '/api/offline/issue', { accountId: 'del-1', deviceId: 'windows-device-123456', business: 'Test', days: 30, reason: 'Check deleted' }, auth)).status, 409);

    // Failed password changes are audited and throttled.
    for (let i = 0; i < 10; i++) {
      assert.equal((await req('POST', '/api/team/password', { current: 'wrong-password-123', password: 'new-strong-password-1' }, auth)).status, 400);
    }
    assert.equal((await req('POST', '/api/team/password', { current: 'wrong-password-123', password: 'new-strong-password-1' }, auth)).status, 429);
    assert.ok(admin.db.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action='admin.password_failed'").get().n >= 1);
  } finally {
    await new Promise((r) => admin.server.close(r));
    admin.close();
  }
});

test('admin ignores TRUST_PROXY unless ADMIN_TRUST_PROXY is 1', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const authKey = randomBytes(32);
  const mail = { configured: true, sent: [], async send(m) { this.sent.push(m); } };
  const admin = createAdminServer({ privateKey, authKey, env: { TRUST_PROXY: '1' }, mailer: mail });
  createAdminUser(admin.db, { email: 'owner2@test.example', name: 'Owner', role: 'owner', password: 'strong-owner-password-2' });
  await new Promise((r) => admin.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${admin.server.address().port}`;
  try {
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const r = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${i + 1}` },
        body: JSON.stringify({ email: `no${i}@test.example`, password: 'wrong-password-123' }),
      });
      last = r.status;
    }
    assert.equal(last, 429, 'spoofed X-Forwarded-For must not bypass admin login limit when ADMIN_TRUST_PROXY is not 1');
  } finally {
    await new Promise((r) => admin.server.close(r));
    admin.close();
  }
});

test('admin sets HSTS when HTTPS origin is configured, rejects minVersion > latestVersion, rejects prototype promo tier, and reports full paidTotal', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const authKey = randomBytes(32);
  const mail = { configured: true, sent: [], async send(m) { this.sent.push(m); } };
  const origin = 'https://admin.example.test';
  const admin = createAdminServer({ privateKey, authKey, publicOrigin: origin, mailer: mail });
  const owner = createAdminUser(admin.db, { email: 'owner3@test.example', name: 'Owner', role: 'owner', password: 'strong-owner-password-3' });
  const now = Date.now();
  admin.db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run('acc-paid', 'paid@test.example', 'Paid Biz', 'IN', 'hash:salt', now);
  const insPay = admin.db.prepare('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 60; i++) {
    insPay.run('pay_' + i, 'razorpay', 'acc-paid', 'chk_1', 'pro_monthly', 100, 0, 'INR', 'captured', now + i, now + i);
  }
  await new Promise((r) => admin.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${admin.server.address().port}`;
  const req = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, hsts: r.headers.get('strict-transport-security'), data: await r.json(), cookie: r.headers.getSetCookie?.() || [] };
  };
  try {
    const step1 = await req('POST', '/api/login', { email: owner.email, password: 'strong-owner-password-3' });
    assert.ok(step1.hsts?.includes('max-age=31536000'));
    const code = /(\d{6})/.exec(mail.sent.at(-1).text)[1];
    const step2 = await req('POST', '/api/login/verify', { challenge: step1.data.challenge, code });
    const cookieHeader = step2.cookie.map((c) => c.split(';')[0]).join('; ');
    const csrf = step2.cookie.find((c) => c.startsWith('__Host-sbcsrf=')).split(';')[0].split('=')[1];
    const auth = { cookie: cookieHeader, 'x-csrf-token': csrf };

    // paidTotal must sum all 60 payments (6000), not truncate at 50 (5000).
    const detail = await req('GET', '/api/account?id=acc-paid', null, auth);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.paidTotal, 6000);

    // Prototype tier key must return 400, not 500.
    assert.equal((await req('POST', '/api/promos/create', { tier: 'toString', days: 30, maxUses: 1, validDays: 30 }, auth)).status, 400);

    // minAndroidVersion > latestAndroidVersion must be rejected.
    assert.equal((await req('POST', '/api/settings', { minAndroidVersion: '2.0.0', latestAndroidVersion: '1.5.0', maintenance: 'off', registrations: 'on', reason: 'Bad versions' }, auth)).status, 400);

    // Auto free trial validation and save.
    assert.equal((await req('POST', '/api/settings', { trialPlan: 'pro', trialDays: '0', maintenance: 'off', registrations: 'on', reason: 'Bad trial' }, auth)).status, 400);
    assert.equal((await req('POST', '/api/settings', { trialPlan: 'invalid', trialDays: '14', maintenance: 'off', registrations: 'on', reason: 'Bad trial' }, auth)).status, 400);
    assert.equal((await req('POST', '/api/settings', { trialPlan: 'business', trialDays: '14', maintenance: 'off', registrations: 'on', reason: 'Enable 14-day trial' }, auth)).status, 200);
    const saved = await req('GET', '/api/settings', null, auth);
    assert.equal(saved.data.settings.trialPlan, 'business');
    assert.equal(saved.data.settings.trialDays, '14');

    // Licence check-ins list works and returns logged events.
    admin.db.prepare('INSERT INTO licence_events(device_hash,device_id,platform,app_version,status,code_hash,server_time,created) VALUES(?,?,?,?,?,?,?,?)')
      .run('h1', 'pirate-pc-123456', 'windows', '1.6.0', 'clock_rollback', '', now, now);
    const ev = await req('GET', '/api/licenceEvents?status=clock_rollback', null, auth);
    assert.equal(ev.status, 200);
    assert.equal(ev.data.rows.length, 1);
    assert.equal(ev.data.rows[0].device_id, 'pirate-pc-123456');

    // Revenue reports trial metrics and provider split.
    admin.db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,revoked,reason,issued_by) VALUES(?,?,?,?,?,0,?,?)')
      .run('tr-1', 'acc-paid', 'pro_monthly', now, now + 14 * 86400000, 'Auto trial (14 days)', 'trial');
    admin.db.prepare('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,status,expiry,verified,created) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('chk_conv', 'acc-paid', 'dev-1', 'pro_monthly', 'razorpay', 'sub_conv', 'active', now + 30 * 86400000, now, now);
    const rev = await req('GET', '/api/revenue', null, auth);
    assert.equal(rev.status, 200);
    assert.equal(rev.data.totals.activeTrials, 1);
    assert.equal(rev.data.totals.totalTrials, 1);
    assert.equal(rev.data.totals.convertedTrials, 1);
    assert.equal(rev.data.totals.trialConversion, 100);
    assert.equal(rev.data.totals.razorCollected, 6000);
    assert.equal(rev.data.totals.playCollected, 0);
  } finally {
    await new Promise((r) => admin.server.close(r));
    admin.close();
  }
});

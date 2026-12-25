import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBillingServer, checkConfiguration } from './server.mjs';
import { issuePasswordReset, compareVersions, addTicketMessage } from './platform.mjs';
import { backupDatabase, listBackups, reconcile, cleanup, startMaintenance } from './maintenance.mjs';
import { initBillingSchema } from './admin-policy.mjs';
import { ProviderError } from './providers.mjs';

const DAY = 86400000, { privateKey } = generateKeyPairSync('ed25519');

async function harness(env = {}) {
  const state = { time: Date.now(), paid: false, pending: false, cancelled: [], cancelFails: false, outage: false, n: 0 };
  const answer = async () => { if (state.outage) throw new ProviderError('down'); return { active: state.paid, pending: state.pending, expiry: state.time + 30 * DAY }; };
  const payments = { mode: 'test', hasGoogle: true, hasRazor: true, supported: () => true, createCheckout: async () => ({ id: 'sub_' + ++state.n, url: 'https://rzp.io/i/x' }), verifyCheckout: answer, verifyPlay: answer,
    cancelCheckout: async (row) => { if (state.cancelFails) throw new ProviderError('no'); state.cancelled.push(row.provider_id); } };
  const { server, db } = createBillingServer({ privateKey, payments, env: { RAZORPAY_WEBHOOK_SECRET: 'secret', ...env }, now: () => state.time });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, body, session, headers = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(session ? { authorization: 'Bearer ' + session } : {}), ...headers }, ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    return { status: r.status, data: await r.json() };
  };
  const hook = (event, id) => { const raw = JSON.stringify(event); return call('POST', '/webhooks/razorpay', raw, null, { 'x-razorpay-signature': createHmac('sha256', 'secret').update(raw).digest('hex'), 'x-razorpay-event-id': id }); };
  const register = async (name, platform = 'windows') => { state.time += 61000; const user = { email: name + '@example.com', password: 'first-password', business: name, country: 'IN', deviceId: name + '-device-1234567', platform }; const r = await call('POST', '/v1/register', user); assert.equal(r.status, 200, JSON.stringify(r.data)); return { ...user, session: r.data.session, id: r.data.account.id }; };
  return { state, payments, db, call, hook, register, close: async () => { await new Promise((ok) => server.close(ok)); db.close(); } };
}

test('password change and one-time reset end other sessions', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha');
    const second = await h.call('POST', '/v1/login', { ...a, deviceId: 'second-device-123456' });
    assert.equal((await h.call('POST', '/v1/password/change', { current: 'wrong-password', password: 'second-password' }, a.session)).status, 403);
    assert.equal((await h.call('POST', '/v1/password/change', { current: a.password, password: 'short' }, a.session)).status, 400);
    assert.equal((await h.call('POST', '/v1/password/change', { current: a.password, password: 'second-password' }, a.session)).status, 200);
    assert.equal((await h.call('GET', '/v1/me', null, second.data.session)).status, 401);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).status, 200);
    h.state.time += 61000;
    const { code } = issuePasswordReset(h.db, a.id, 'staff', h.state.time);
    assert.ok(!JSON.stringify(h.db.prepare('SELECT * FROM password_resets').all()).includes(code.replaceAll('-', '')));
    const b = await h.register('bravo');
    const reset = { email: a.email, code: code.toLowerCase(), password: 'third-password' };
    assert.equal((await h.call('POST', '/v1/password/reset', { ...reset, email: b.email })).status, 400);
    assert.equal((await h.call('POST', '/v1/password/reset', reset)).status, 200);
    assert.equal((await h.call('POST', '/v1/password/reset', reset)).status, 400);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).status, 401);
    assert.equal((await h.call('POST', '/v1/login', { ...a, password: 'third-password' })).status, 200);
    const late = issuePasswordReset(h.db, a.id, 'staff', h.state.time); h.state.time += 25 * 3600000;
    assert.equal((await h.call('POST', '/v1/password/reset', { ...reset, code: late.code })).status, 400);
  } finally { await h.close(); }
});

test('repeated wrong passwords lock sign-in, and proxies are only trusted on request', async () => {
  const h = await harness({ TRUST_PROXY: '1' });
  try {
    const a = await h.register('alpha'), ip = (n) => ({ 'x-forwarded-for': 'spoofed, 10.0.0.' + n });
    for (let i = 0; i < 10; i++) { h.state.time += 20000; assert.equal((await h.call('POST', '/v1/login', { ...a, password: 'incorrect-pass' }, null, ip(1))).status, 401); }
    h.state.time += 61000;
    assert.equal((await h.call('POST', '/v1/login', a, null, ip(1))).status, 429);
    assert.equal((await h.call('POST', '/v1/login', a, null, ip(2))).status, 200, 'the owner on another network is not locked out');
    h.state.time += 16 * 60000;
    assert.equal((await h.call('POST', '/v1/login', a, null, ip(1))).status, 200);
  } finally { await h.close(); }
});

test('payments and refunds are recorded once and refunds never shrink', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha');
    await h.call('POST', '/v1/windows/checkout', { product: 'lifetime_pc' }, a.session);
    h.state.paid = true;
    const payment = { id: 'pay_1', amount: 499900, amount_refunded: 0, currency: 'INR', status: 'captured', created_at: Math.floor(h.state.time / 1000) };
    const paid = { payload: { payment_link: { entity: { id: 'sub_1' } }, payment: { entity: payment } } };
    assert.equal((await h.hook(paid, 'e1')).status, 200); assert.equal((await h.hook(paid, 'e1')).status, 200);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).data.tier, 'pro');
    h.state.paid = false;
    assert.equal((await h.hook({ payload: { payment: { entity: { ...payment, status: 'refunded', amount_refunded: 499900 } } } }, 'e2')).status, 200);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).data.tier, 'free');
    await h.hook(paid, 'e3-late');
    const rows = h.db.prepare('SELECT * FROM payments').all();
    assert.equal(rows.length, 1); assert.equal(rows[0].refunded, 499900); assert.equal(rows[0].status, 'refunded');
  } finally { await h.close(); }
});

test('Google notifications need the secret and only trigger a fresh check', async () => {
  const token = 'a-long-notification-secret-1', h = await harness({ GOOGLE_RTDN_TOKEN: token });
  try {
    const a = await h.register('alpha', 'android'); h.state.paid = true;
    assert.equal((await h.call('POST', '/v1/play/verify', { product: 'pro_monthly', token: 'play-token-123' }, a.session)).status, 200);
    const note = { message: { data: Buffer.from(JSON.stringify({ subscriptionNotification: { purchaseToken: 'play-token-123' } })).toString('base64') } };
    h.state.paid = false;
    assert.equal((await h.call('POST', '/webhooks/google-play?token=wrong', note)).status, 401);
    assert.equal(h.db.prepare('SELECT status FROM purchases').get().status, 'active');
    assert.equal((await h.call('POST', '/webhooks/google-play?token=' + token, note)).status, 200);
    assert.equal(h.db.prepare('SELECT status FROM purchases').get().status, 'inactive');
  } finally { await h.close(); }
  const off = await harness(); try { assert.equal((await off.call('POST', '/webhooks/google-play?token=', {})).status, 401); } finally { await off.close(); }
});

test('support requests stay private to the account and hide staff notes', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha'), b = await h.register('bravo');
    assert.equal((await h.call('POST', '/v1/tickets', { subject: 'Hi', category: 'bug', body: 'short' }, a.session)).status, 400);
    const made = await h.call('POST', '/v1/tickets', { subject: 'Printer', category: 'bug', body: 'The bill prints twice.' }, a.session, { 'x-app-version': '1.2.0' });
    assert.equal(made.status, 201); assert.equal(made.data.number, 1001);
    assert.equal(h.db.prepare('SELECT app_version FROM support_tickets').get().app_version, '1.2.0');
    addTicketMessage(h.db, made.data.id, { author: 'staff', name: 'Asha', body: 'secret note', internal: true }, h.state.time);
    addTicketMessage(h.db, made.data.id, { author: 'staff', name: 'Asha', body: 'Please update.' }, h.state.time + 1);
    const seen = await h.call('GET', '/v1/tickets/' + made.data.id, null, a.session);
    assert.deepEqual(seen.data.messages.map((m) => m.body), ['The bill prints twice.', 'Please update.']);
    assert.equal((await h.call('GET', '/v1/tickets/' + made.data.id, null, b.session)).status, 404);
    assert.equal((await h.call('POST', '/v1/tickets/' + made.data.id + '/reply', { body: 'x' }, b.session)).status, 404);
    assert.equal((await h.call('POST', '/v1/tickets/' + made.data.id + '/reply', { body: 'Thanks' }, a.session)).data.messages.length, 3);
    const copy = await h.call('GET', '/v1/account/export', null, a.session);
    assert.equal(copy.data.supportTickets.length, 1); assert.ok(!JSON.stringify(copy.data).includes('secret note')); assert.ok(!JSON.stringify(copy.data).includes('password'));
  } finally { await h.close(); }
});

test('promo codes extend access, once per account, up to their limit', async () => {
  const h = await harness();
  try {
    const add = (id, code, max, active = 1) => h.db.prepare('INSERT INTO promo_codes(id,code,product,days,max_uses,expires,active,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)').run(id, code, 'pro_monthly', 30, max, h.state.time + 90 * DAY, active, h.state.time, 'o');
    add('1', 'WELCOME30', 1); add('2', 'SECOND30', 5); add('3', 'OFFCODE', 5, 0);
    const a = await h.register('alpha'), b = await h.register('bravo');
    const used = await h.call('POST', '/v1/promo/redeem', { code: ' welcome-30 ' }, a.session);
    assert.equal(used.status, 200); assert.equal(used.data.tier, 'pro');
    assert.equal((await h.call('POST', '/v1/promo/redeem', { code: 'WELCOME30' }, a.session)).status, 400);
    assert.equal((await h.call('POST', '/v1/promo/redeem', { code: 'WELCOME30' }, b.session)).status, 400);
    assert.equal((await h.call('POST', '/v1/promo/redeem', { code: 'OFFCODE' }, a.session)).status, 400);
    assert.equal((await h.call('POST', '/v1/promo/redeem', { code: 'SECOND30' }, a.session)).status, 200);
    assert.ok(h.db.prepare('SELECT MAX(expiry) e FROM admin_grants').get().e >= h.state.time + 59 * DAY, 'the second code adds to the first');
  } finally { await h.close(); }
});

test('account deletion cancels renewals first, then erases personal data', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha');
    await h.call('POST', '/v1/windows/checkout', { product: 'pro_monthly' }, a.session); h.state.paid = true;
    await h.hook({ payload: { subscription: { entity: { id: 'sub_1' } }, payment: { entity: { id: 'pay_1', amount: 14900, currency: 'INR', status: 'captured' } } } }, 'e1');
    await h.call('POST', '/v1/tickets', { subject: 'Hello', category: 'other', body: 'Some personal text' }, a.session);
    assert.equal((await h.call('POST', '/v1/account/delete', { password: 'incorrect-pass', confirm: 'DELETE' }, a.session)).status, 403);
    h.state.cancelFails = true;
    assert.equal((await h.call('POST', '/v1/account/delete', { password: a.password, confirm: 'DELETE' }, a.session)).status, 503);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).status, 200, 'a failed cancel keeps the account');
    h.state.cancelFails = false;
    assert.equal((await h.call('POST', '/v1/account/delete', { password: a.password, confirm: 'DELETE' }, a.session)).status, 200);
    assert.deepEqual(h.state.cancelled, ['sub_1']);
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).status, 401);
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM payments').get().n, 1);
    const dump = ['accounts', 'devices', 'sessions', 'support_tickets', 'support_messages', 'purchases'].map((t) => JSON.stringify(h.db.prepare('SELECT * FROM ' + t).all())).join();
    assert.ok(!dump.includes('alpha@') && !dump.includes('personal text'));
    assert.equal((await h.call('POST', '/v1/login', { ...a, email: h.db.prepare('SELECT email FROM accounts').get().email })).status, 401);
    h.state.time += 61000; assert.equal((await h.call('POST', '/v1/register', a)).status, 200, 'the email can be used again');
  } finally { await h.close(); }
});

test('app config: versions, targeted announcements, maintenance and closed registration', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha'), set = (k, v) => h.db.prepare('INSERT OR REPLACE INTO app_settings VALUES(?,?)').run(k, v);
    const say = (id, platform, audience, starts = 0) => h.db.prepare('INSERT INTO announcements(id,title,body,level,platform,audience,url,starts,ends,active,created,created_by) VALUES(?,?,?,?,?,?,?,?,?,1,?,?)').run(id, id, 'b', 'info', platform, audience, '', h.state.time + starts, h.state.time + DAY, h.state.time, 'o');
    say('everyone', 'all', 'all'); say('android', 'android', 'all'); say('freeonly', 'all', 'free'); say('paidonly', 'all', 'paid'); say('later', 'all', 'all', 3600000);
    set('minWindowsVersion', '1.2.0'); set('latestWindowsVersion', '1.10.0');
    const anon = await h.call('GET', '/v1/app-config?platform=windows&version=1.1.9');
    assert.deepEqual(anon.data.announcements.map((x) => x.id), ['everyone']); assert.equal(anon.data.updateRequired, true);
    const mine = await h.call('GET', '/v1/app-config?platform=windows&version=1.9.0', null, a.session);
    assert.deepEqual(mine.data.announcements.map((x) => x.id).sort(), ['everyone', 'freeonly']); assert.equal(mine.data.updateRequired, false); assert.equal(mine.data.updateAvailable, true);
    set('registrations', 'off'); h.state.time += 61000;
    assert.equal((await h.call('POST', '/v1/register', { ...a, email: 'new@example.com' })).status, 403);
    set('maintenance', 'on');
    assert.equal((await h.call('GET', '/v1/me', null, a.session)).status, 503); assert.equal((await h.call('GET', '/ready')).status, 200);
    assert.equal((await h.call('GET', '/v1/app-config?platform=windows')).data.maintenance, true);
    assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  } finally { await h.close(); }
});

test('maintenance: verified backups, retention, reconciliation, outage safety and cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-maint-')), h = await harness();
  try {
    const a = await h.register('alpha');
    await h.call('POST', '/v1/windows/checkout', { product: 'pro_monthly' }, a.session); h.state.paid = true;
    assert.equal((await reconcile(h.db, h.payments, () => h.state.time)).active, 1);
    assert.equal((await reconcile(h.db, h.payments, () => h.state.time)).checked, 0, 'recent checks are not repeated');
    h.state.time += DAY; h.state.outage = true;
    assert.equal((await reconcile(h.db, h.payments, () => h.state.time)).failed, 1);
    assert.equal(h.db.prepare('SELECT status FROM purchases').get().status, 'active', 'an outage never cancels a plan');
    writeFileSync(join(dir, 'unrelated.txt'), 'keep me');
    for (let i = 0; i < 4; i++) backupDatabase(h.db, dir, h.state.time + i * 1000, 2);
    assert.equal(listBackups(dir).length, 2);
    const copy = new DatabaseSync(join(dir, listBackups(dir)[0].name), { readOnly: true }); assert.equal(copy.prepare('SELECT COUNT(*) n FROM accounts').get().n, 1); copy.close();
    h.state.time += 40 * DAY; assert.equal(cleanup(h.db, h.state.time).sessions, 1);
    const jobs = startMaintenance({ db: h.db, payments: h.payments, backupDir: dir, now: () => h.state.time }); await jobs.tick(); jobs.stop();
    const runs = Object.fromEntries(h.db.prepare('SELECT name,ok FROM job_runs').all().map((r) => [r.name, r.ok]));
    assert.equal(runs.backup, 1); assert.equal(runs.cleanup, 1);
  } finally { await h.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an older database upgrades in place and the audit log is append-only', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE accounts(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,business TEXT NOT NULL,country TEXT NOT NULL,password TEXT NOT NULL,created INTEGER NOT NULL);CREATE TABLE purchases(checkout_id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),device_id TEXT NOT NULL,product TEXT NOT NULL,provider TEXT NOT NULL,provider_id TEXT UNIQUE,url TEXT,status TEXT NOT NULL,expiry INTEGER NOT NULL DEFAULT 0,verified INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);');
  db.exec("INSERT INTO accounts VALUES('a','a@b.co','Shop','IN','x',1);INSERT INTO purchases VALUES('c','a','d','pro_monthly','play','t',NULL,'active',5,5,1)");
  initBillingSchema(db); initBillingSchema(db);
  assert.equal(db.prepare('SELECT canceled FROM purchases').get().canceled, 0);
  db.exec("INSERT INTO admin_audit(actor_email,action,target_type,target_id,reason,details,at) VALUES('a','b','c','d','e','{}',1)");
  assert.throws(() => db.exec('DELETE FROM admin_audit'), /append-only/); assert.throws(() => db.exec("UPDATE admin_audit SET action='z'"), /append-only/);
  db.close();
});

test('unsafe live configuration is refused at start', () => {
  assert.equal(checkConfiguration({ PAYMENT_MODE: 'live', RAZORPAY_KEY_ID: 'rzp_test_1' }).problems.length, 2);
  assert.equal(checkConfiguration({ PAYMENT_MODE: 'live', RAZORPAY_KEY_ID: 'rzp_live_1', RAZORPAY_WEBHOOK_SECRET: 's' }).problems.length, 0);
});

test('device sync: plan check, newest change wins, paging, privacy and erasure', async () => {
  const h = await harness();
  try {
    const a = await h.register('alpha'), b = await h.register('bravo');
    const biz = { name: 'Alpha Stores', salt: 'c'.repeat(24), check: 'd'.repeat(40) };
    assert.equal((await h.call('POST', '/v1/sync/companies', biz, a.session)).status, 402);
    const grant = (id, product) => h.db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,revoked,reason,issued_by) VALUES(?,?,?,?,?,0,?,\'test\')').run(id + product, id, product, h.state.time, h.state.time + 30 * DAY, 'test');
    grant(a.id, 'pro_monthly');
    const made = await h.call('POST', '/v1/sync/companies', biz, a.session);
    assert.equal(made.status, 201); assert.equal(made.data.tag, '');
    const id = made.data.id, path = (x) => `/v1/sync/companies/${id}/${x}`;
    h.state.time += 61000;
    const phone = (await h.call('POST', '/v1/login', { ...a, deviceId: 'phone-device-1234567', platform: 'android' })).data.session;
    const joined = (await h.call('POST', path('join'), {}, phone)).data;
    assert.equal(joined.tag, 'B', 'the second device numbers its bills apart');
    const stamp = (t, m) => String(t).padStart(15, '0') + '-' + m, body = (c) => Buffer.from(c.repeat(40)).toString('base64');
    const key = (n) => String(n).padStart(4, '0').padEnd(43, 'a');
    const push = (session, member, records) => h.call('POST', path('push'), { member, records }, session);
    const probe = await push(a.session, made.data.member, [{ k: key(1), s: stamp(h.state.time, made.data.member), b: body('x') }]);
    assert.equal(probe.status, 200, JSON.stringify(probe.data));
    const older = await push(phone, joined.member, [{ k: key(1), s: stamp(h.state.time - 5000, joined.member), b: body('y') }]);
    assert.deepEqual(older.data.rejected, [key(1)]);
    const got = (await h.call('GET', path('pull') + `?member=${joined.member}&after=0`, null, phone)).data;
    assert.equal(Buffer.from(got.records[0].b, 'base64').toString(), 'x'.repeat(40));
    assert.equal((await push(a.session, made.data.member, [{ k: key(1), s: stamp(h.state.time + 7 * DAY, made.data.member), b: body('x') }])).status, 409, 'a wrong clock is refused');
    assert.equal((await push(a.session, joined.member, [{ k: key(2), s: stamp(h.state.time, joined.member), b: body('x') }])).status, 404, 'another device cannot use this membership');
    assert.equal((await h.call('GET', path('pull') + `?member=${joined.member}&after=0`, null, b.session)).status, 404, 'another account sees nothing');
    const summary = (await h.call('GET', '/v1/account/export', null, a.session));
    if (summary.status === 200) assert.equal(summary.data.syncedBusinesses[0].devices, 2);
    h.db.prepare('UPDATE admin_grants SET revoked=1').run();
    assert.equal((await push(a.session, made.data.member, [{ k: key(3), s: stamp(h.state.time, made.data.member), b: body('x') }])).status, 402);
    assert.equal((await h.call('GET', path('pull') + `?member=${made.data.member}&after=0`, null, a.session)).status, 200, 'a lapsed plan can still download');
    assert.equal((await h.call('DELETE', '/v1/sync/companies/' + id, null, a.session)).status, 200);
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM sync_records').get().n, 0);
  } finally { await h.close(); }
});

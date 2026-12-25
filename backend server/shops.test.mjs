// Shop profiles, tools per plan, dated tax rules, recalls, sync contract, online
// pages and web shop orders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, webcrypto } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBillingServer } from './server.mjs';
import { TRADES, TOOLS, RULES, ruleValue, saveToolPlans } from './shops.mjs';
import { backupDatabase, drill } from './maintenance.mjs';

const DAY = 86400000, { privateKey } = generateKeyPairSync('ed25519');
async function harness({ mail = [], env = {} } = {}) {
  const state = { time: Date.now() }, mailer = { configured: mail !== null, send: async (m) => { if (state.mailFails) throw new Error('refused'); mail.push(m); } };
  const { server, db } = createBillingServer({ privateKey, env, mailer, now: () => state.time, payments: { mode: 'test', supported: () => true } });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  const raw = (method, path, body, session, headers = {}) => fetch(base + path, { method, headers: { ...(session ? { authorization: 'Bearer ' + session } : {}), ...headers }, ...(body == null ? {} : { body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }) });
  const call = async (...args) => { const r = await raw(...args); return { status: r.status, data: await r.json() }; };
  const register = async (name, platform = 'windows', deviceId = name + '-device-1234567') => { state.time += 61000; const user = { email: name + '@example.com', password: 'first-password', business: name, country: 'IN', deviceId, platform }; const r = await call('POST', '/v1/register', user); assert.equal(r.status, 200, JSON.stringify(r.data)); return { ...user, session: r.data.session, id: r.data.account.id }; };
  const login = async (user, deviceId, platform = 'android') => { state.time += 61000; return (await call('POST', '/v1/login', { ...user, deviceId, platform })).data.session; };
  const grant = (id, product) => db.prepare("INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,'test','test')").run(id + product, id, product, state.time, state.time + 300 * DAY);
  return { state, db, call, raw, register, login, grant, mail, close: async () => { await new Promise((ok) => server.close(ok)); db.close(); } };
}
const on = (options, work) => async () => { const h = await harness(options); try { await work(h); } finally { await h.close(); } };

test('trades and tools have the names the apps use', (t) => {
  const file = new URL('../billing-app/lib/domain/', import.meta.url);
  if (!existsSync(file)) return t.skip('the app source is not here');
  const enumOf = (name, start) => { const s = readFileSync(new URL(name, file), 'utf8'), i = s.indexOf(start); return s.slice(i + start.length, s.indexOf('}', i)); };
  assert.deepEqual(Object.keys(TRADES).sort(), enumOf('models.dart', 'enum ShopType {').match(/\b\w+\b/g).sort());
  assert.deepEqual(Object.keys(TOOLS).sort(), [...enumOf('industry.dart', 'enum Tool {').matchAll(/^\s+(\w+)\('/gm)].map((m) => m[1]).sort());
});

test('a shop tells its trade and tools, and nothing else is accepted', on({}, async (h) => {
  const a = await h.register('alpha'), phone = await h.login(a, 'phone-device-1234567'), shop = { id: 'shop-one', trade: 'pharmacy', mode: 'both', tools: ['shifts', 'eInvoice', 'nonsense'] };
  assert.equal((await h.call('POST', '/v1/shops', { schema: 6, shops: [shop, { id: 'shop-two', trade: 'shoes', mode: 'retail', tools: ['sizes'] }] }, a.session)).status, 200);
  h.state.time += 1000;
  assert.equal((await h.call('POST', '/v1/shops', { schema: 6, shops: [{ ...shop, mode: 'retail' }] }, phone)).status, 200);
  for (const bad of [{ shops: [{ ...shop, trade: 'casino' }] }, { shops: [{ ...shop, mode: 'x' }] }, { shops: 'x' }, { shops: Array(21).fill(shop) }]) assert.equal((await h.call('POST', '/v1/shops', bad, a.session)).status, 400);
  const mine = (await h.call('GET', '/v1/account/export', null, a.session)).data.shops;
  assert.deepEqual(mine.map((s) => [s.shop, s.trade, s.mode, s.tools.join(), s.devices]), [['shop-one', 'pharmacy', 'retail', 'eInvoice,shifts', 2], ['shop-two', 'shoes', 'retail', 'sizes', 1]], 'one business on two devices counts once, as the newest report says');
}));

test('notices reach the trades they are meant for, and pharmacies get recalls', on({}, async (h) => {
  const say = (id, trades, modes) => h.db.prepare("INSERT INTO announcements(id,title,body,level,platform,audience,url,starts,ends,active,created,created_by,trades,modes) VALUES(?,?,'b','info','all','all','',?,?,1,?,'o',?,?)").run(id, id, h.state.time, h.state.time + DAY, h.state.time, trades, modes);
  say('everyone', '', ''); say('chemists', 'pharmacy,optical', ''); say('wholesalers', '', 'wholesale'); say('retail-shoes', 'shoes', 'retail');
  h.db.prepare("INSERT INTO recalls(id,product,batches,reason,country,created,created_by) VALUES('r','Coldex 500','[\"CX17\",\"CX18\"]','Failed the dissolution test','IN',?,'o')").run(h.state.time);
  const seen = async (query) => { const d = (await h.call('GET', '/v1/app-config?platform=windows' + query)).data; return [d.announcements.map((x) => x.id).sort().join(), d.recalls.length]; };
  assert.deepEqual([await seen(''), await seen('&trade=pharmacy&mode=both'), await seen('&trade=shoes&mode=retail'), await seen('&trade=shoes&mode=wholesale'), await seen('&trade=pharmacy&country=GB')],
    [['everyone', 0], ['chemists,everyone,wholesalers', 1], ['everyone,retail-shoes', 0], ['everyone,wholesalers', 0], ['chemists,everyone', 0]]);
}));

test('a tool moves into a plan, and shops that use it keep it', on({}, async (h) => {
  const a = await h.register('alpha'), b = await h.register('bravo'), tools = async (session) => (await h.call('GET', '/v1/app-config?platform=windows', null, session)).data.tools;
  await h.call('POST', '/v1/shops', { schema: 6, shops: [{ id: 'shop-one', trade: 'shoes', mode: 'retail', tools: ['points', 'sizes'] }] }, a.session);
  const save = (next, keep) => saveToolPlans(h.db, next, { keep, by: 'o', now: h.state.time });
  assert.deepEqual(save({ points: 'pro', pay: 'business' }, true), { points: 'pro', pay: 'business' });
  assert.deepEqual([await tools(a.session), await tools(b.session), await tools()], [{ pay: 'business' }, { points: 'pro', pay: 'business' }, { points: 'pro', pay: 'business' }]);
  assert.deepEqual(save({ points: 'pro', pay: 'business', sizes: 'pro' }, false), { sizes: 'pro' });
  assert.deepEqual(await tools(a.session), { pay: 'business', sizes: 'pro' });
  assert.deepEqual(save({}, true), { points: 'free', sizes: 'free', pay: 'free' });
  assert.deepEqual(await tools(b.session), {});
}));

test('tax limits count from their day', on({}, async (h) => {
  assert.deepEqual([ruleValue('clothes.limit', ' 300 000 '), ruleValue('clothes.high', '10001'), ruleValue('gst.rates', '0, 500,500,1800'), ruleValue('gst.rates', '5%'), ruleValue('einvoice.days', '7'), ruleValue('x', '1')], ['300000', null, '0,500,1800', null, '7', null]);
  for (const [name, r] of Object.entries(RULES)) assert.equal(ruleValue(name, r.usual), r.usual, name);
  const add = (id, country, value, starts, active = 1) => h.db.prepare("INSERT INTO law_rules(id,country,name,value,starts,active,created,created_by) VALUES(?,?,'clothes.limit',?,?,?,?,'o')").run(id, country, value, starts, active, h.state.time);
  add('1', 'IN', '300000', '2027-04-01'); add('2', 'IN', '250000', '2025-09-22'); add('3', 'AE', '1', '2020-01-01'); add('4', 'IN', '9', '2026-01-01', 0);
  assert.throws(() => add('5', 'IN', '1', '2027-04-01'), /UNIQUE/, 'one value per day');
  assert.deepEqual((await h.call('GET', '/v1/app-config?platform=windows')).data.rules, [{ name: 'clothes.limit', value: '250000', starts: '2025-09-22' }, { name: 'clothes.limit', value: '300000', starts: '2027-04-01' }]);
}));

test('sync: older apps cannot write into newer data, and a place has one device', on({}, async (h) => {
  const a = await h.register('alpha'); h.grant(a.id, 'pro_monthly');
  const biz = { name: 'Alpha', salt: 'c'.repeat(24), check: 'd'.repeat(40) }, made = (await h.call('POST', '/v1/sync/companies', { ...biz, schema: 6 }, a.session)).data, phone = await h.login(a, 'phone-device-1234567');
  const path = (x) => `/v1/sync/companies/${made.id}/${x}`, stamp = (m) => String(h.state.time).padStart(15, '0') + '-' + m, key = (n) => String(n).padStart(4, '0').padEnd(43, 'a'), body = Buffer.from('x'.repeat(60)).toString('base64');
  const other = (await h.call('POST', path('join'), null, phone)).data; assert.equal(other.tag, 'B', 'an older app may join while the data is old');
  const push = (session, member, k, schema) => h.call('POST', path('push'), { member, schema, records: [{ k: key(k), s: stamp(member), b: body }] }, session);
  assert.equal((await push(phone, other.member, 1)).status, 200);
  assert.equal((await push(a.session, made.member, 2, 6)).status, 200);
  const late = await push(phone, other.member, 3); assert.equal(late.status, 409); assert.match(late.data.error, /newer version/);
  assert.equal((await h.call('GET', path('pull') + `?member=${other.member}&after=0`, null, phone)).status, 409);
  const pulled = (await h.call('GET', path('pull') + `?member=${other.member}&after=0&schema=6`, null, phone, { 'x-app-version': '1.6.0' })).data; assert.equal(pulled.records.length, 2);
  // Both ask for the same place at the same moment.
  const claim = (session, member, extra = {}) => h.call('POST', path('claim'), { member, schema: 6, key: key(9), ...extra }, session);
  const both = await Promise.all([claim(a.session, made.member), claim(phone, other.member)]);
  assert.deepEqual(both.map((r) => r.data.ok).sort(), [false, true]);
  const winner = both[0].data.ok ? [a.session, made.member, ''] : [phone, other.member, 'B'], loser = both[0].data.ok ? [phone, other.member, 'B'] : [a.session, made.member, ''];
  assert.equal(both.find((r) => !r.data.ok).data.tag, winner[2]);
  const claims = async () => (await h.call('GET', path('pull') + `?member=${other.member}&after=99&schema=6`, null, phone)).data.claims;
  assert.deepEqual(await claims(), [{ k: key(9), t: winner[2] }]);
  assert.equal((await claim(loser[0], loser[1], { take: true })).data.ok, true, 'the owner may move it on purpose');
  assert.deepEqual(await claims(), [{ k: key(9), t: loser[2] }]);
  await claim(winner[0], winner[1], { release: true }); assert.equal((await claims()).length, 1, 'only the holder can give it back');
  const members = (await h.call('GET', path('members'), null, a.session)).data.members;
  assert.deepEqual(members.map((m) => [m.tag, m.mine, m.version, m.platform, m.schema, 'device_id' in m]), [['', true, '', 'windows', 6, false], ['B', false, '', 'android', 6, false]]);
  assert.equal(members[1].pushed > 0 && members[0].behind === 2, true);
}));

// What the browser does, with the same standard functions.
async function browser(link) {
  const [, id, key] = /\/p\/([^#]+)#(.+)$/.exec(link), k = await webcrypto.subtle.importKey('raw', Buffer.from(key, 'base64url'), 'AES-GCM', false, ['encrypt', 'decrypt']), pipe = async (b, s) => Buffer.from(await new Response(new Blob([b]).stream().pipeThrough(s)).arrayBuffer()), aad = (t) => new TextEncoder().encode(t);
  return { id,
    lock: async (v, context) => { const iv = randomBytes(12); return Buffer.concat([iv, Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(context) }, k, await pipe(Buffer.from(JSON.stringify(v)), new CompressionStream('deflate'))))]).toString('base64'); },
    unlock: async (v, context) => { const b = Buffer.from(v, 'base64'); return JSON.parse(await pipe(Buffer.from(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: aad(context) }, k, b.subarray(12))), new DecompressionStream('deflate'))); } };
}

test('an order page: the buyer reads it, orders once, and follows the order; the server reads nothing', on({}, async (h) => {
  const a = await h.register('alpha'), b = await h.register('bravo'), id = randomBytes(16).toString('base64url'), page = await browser('https://x/p/' + id + '#' + randomBytes(32).toString('base64url')), ref = randomBytes(18).toString('base64url');
  const body = await page.lock({ shop: 'Alpha Traders', items: [{ c: '1', n: 'Secret tea', p: 11000 }] }, 'page|' + id), put = (session, extra = {}) => h.call('PUT', '/v1/pages/' + id, { shop: 'shop-one', kind: 'shop', days: 30, body, ...extra }, session);
  assert.equal((await put(a.session)).data.rev, 1); assert.equal((await put(b.session)).status, 409, 'nobody else can change it'); assert.equal((await put(a.session)).data.rev, 2);
  const html = await h.raw('GET', '/p/' + id); assert.equal(html.status, 200); assert.match(html.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/); assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
  for (const f of ['page.js', 'page.css']) assert.equal((await h.raw('GET', '/p/' + f)).status, 200);
  const got = (await h.call('GET', `/p/${id}/data`)).data; assert.equal((await page.unlock(got.body, 'page|' + id)).items[0].n, 'Secret tea');
  const order = await page.lock({ kind: 'order', who: 'Ravi', lines: [{ c: '1', q: 2 }] }, `answer|${id}|${ref}`), post = () => h.call('POST', `/p/${id}/answers`, { ref, body: order });
  assert.deepEqual([(await post()).data.state, (await post()).data.state], ['sent', 'sent']);
  const take = (session, shop = 'shop-one') => h.call('POST', '/v1/inbox/take', { shop }, session), phone = await h.login(a, 'phone-device-1234567');
  assert.equal((await take(b.session)).data.items.length, 0); assert.equal((await take(a.session, 'shop-two')).data.items.length, 0);
  const first = (await take(a.session)).data.items; assert.equal(first.length, 1, 'pressed twice is one order'); assert.equal((await page.unlock(first[0].body, `answer|${id}|${ref}`)).who, 'Ravi');
  assert.equal((await take(phone)).data.items.length, 0, 'the other device does not get it as well'); h.state.time += 11 * 60000; assert.equal((await take(phone)).data.items.length, 1, 'but takes over when the first one went silent');
  assert.equal((await h.call('POST', '/v1/inbox/' + first[0].id, { state: 'accepted', reply: await page.lock({ text: 'Comes on Friday' }, `reply|${id}|${ref}`) }, phone)).status, 200);
  const state = (await h.call('GET', `/p/${id}/answers?refs=${ref}`)).data.answers[0]; assert.equal(state.state, 'accepted'); assert.equal((await page.unlock(state.reply, `reply|${id}|${ref}`)).text, 'Comes on Friday');
  await h.call('POST', '/v1/inbox/' + first[0].id, { state: 'delivered' }, a.session); assert.equal((await h.call('GET', `/p/${id}/answers?refs=${ref}`)).data.answers[0].state, 'delivered');
  const stored = JSON.stringify([h.db.prepare('SELECT * FROM portal_pages').all(), h.db.prepare('SELECT * FROM portal_inbox').all()].flat().map((r) => Object.values(r).map((v) => v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)));
  for (const word of ['Secret', 'Alpha Traders', 'Ravi', 'Friday']) assert.equal(stored.includes(word), false, word);
  h.db.prepare('UPDATE portal_pages SET stopped=1').run(); assert.equal((await h.call('GET', `/p/${id}/data`)).status, 410); assert.equal((await put(a.session)).status, 403);
  assert.equal((await h.call('GET', '/p/' + 'z'.repeat(22) + '/data')).status, 410); assert.equal((await h.raw('GET', '/p/..%2fserver.mjs')).status, 404);
  await h.call('DELETE', '/v1/pages/' + id, null, a.session); assert.equal(h.db.prepare('SELECT COUNT(*) n FROM portal_pages').get().n, 0);
}));

test('online pages respect the plan, the size and the number', on({}, async (h) => {
  const a = await h.register('alpha'), body = randomBytes(100).toString('base64'), put = (id, b = body) => h.call('PUT', '/v1/pages/' + id, { shop: 'shop-one', kind: 'bill', days: 30, body: b }, a.session), id = () => randomBytes(16).toString('base64url');
  for (let i = 0; i < 20; i++) assert.equal((await put(id())).status, 200);
  assert.equal((await put(id())).status, 409); h.grant(a.id, 'pro_monthly'); assert.equal((await put(id())).status, 200);
  assert.equal((await put(id(), randomBytes(1700 * 1024).toString('base64'))).status, 413);
  saveToolPlans(h.db, { orderForm: 'business' }, { keep: true, by: 'o', now: h.state.time }); h.state.time += 61000; assert.equal((await put(id())).status, 402); h.grant(a.id, 'business_monthly'); assert.equal((await put(id())).status, 200);
}));

test('a web shop sends its orders signed; they are sealed at once and taken once', on({}, async (h) => {
  const a = await h.register('alpha'), mine = generateKeyPairSync('x25519'), secret = 'a-long-shared-secret';
  const made = await h.call('POST', '/v1/webshops', { shop: 'shop-one', name: 'My web shop', kind: 'shopify', secret, key: mine.publicKey.export({ format: 'jwk' }).x }, a.session); assert.equal(made.status, 201);
  const raw = JSON.stringify({ id: 4501, name: '#1001', email: 'someone@example.com', line_items: [{ sku: 'SOCK', quantity: 2, price: '99.00' }] });
  const hook = (body, key = secret, header = 'x-shopify-hmac-sha256') => h.call('POST', '/in/' + made.data.id, body, null, { [header]: createHmac('sha256', key).update(body).digest('base64') });
  assert.equal((await hook(raw, 'wrong')).status, 401); assert.equal((await hook(raw)).status, 200); assert.equal((await hook(raw, secret, 'x-wc-webhook-signature')).status, 200);
  assert.equal((await hook('webhook_id=5')).data.ignored, true, 'WooCommerce tries a new address with a form');
  const items = (await h.call('POST', '/v1/inbox/take', { shop: 'shop-one' }, a.session)).data.items; assert.equal(items.length, 1);
  assert.equal(Buffer.from(h.db.prepare('SELECT body FROM portal_inbox').get().body).toString('latin1').includes('someone@'), false);
  const b = Buffer.from(items[0].body, 'base64'), shared = diffieHellman({ privateKey: mine.privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b.subarray(0, 32).toString('base64url') }, format: 'jwk' }) });
  const box = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', shared, b.subarray(0, 32), 'shop-billing/web-order', 32)), b.subarray(32, 44)); box.setAAD(Buffer.from(items[0].ref)); box.setAuthTag(b.subarray(-16));
  assert.equal(Buffer.concat([box.update(b.subarray(44, -16)), box.final()]).toString(), raw);
  const list = (await h.call('GET', '/v1/webshops?shop=shop-one', null, a.session)).data.shops[0]; assert.deepEqual([list.orders, list.refused, 'secret' in list], [1, 1, false]);
  assert.equal((await h.call('POST', '/v1/webshops/' + made.data.id, { secret: 'the-one-shopify-shows' }, a.session)).status, 200); assert.equal((await hook(raw)).status, 401); assert.equal((await hook(raw, 'the-one-shopify-shows')).status, 200);
  await h.call('DELETE', '/v1/webshops/' + made.data.id, null, a.session); assert.equal((await hook(raw)).status, 410);
}));

test('the figures of the day go to a confirmed address only', async () => {
  const mail = [], h = await harness({ mail });
  try {
    const a = await h.register('alpha'), figures = () => h.call('POST', '/v1/mail/figures', { day: '2026-12-23', business: 'Alpha', text: 'Sales 12,000' }, a.session);
    assert.equal((await figures()).status, 403);
    assert.equal((await h.call('POST', '/v1/email/code', {}, a.session)).status, 200); assert.equal((await h.call('POST', '/v1/email/code', {}, a.session)).status, 429);
    const code = /is (\d{6})/.exec(mail[0].text)[1], confirm = (c) => h.call('POST', '/v1/email/confirm', { code: c }, a.session);
    assert.equal((await confirm(code === '000000' ? '000001' : '000000')).status, 400); assert.equal((await confirm(code)).data.account.emailVerified, true);
    assert.equal((await figures()).status, 200); assert.equal(mail[1].to, 'alpha@example.com'); assert.match(mail[1].text, /Sales 12,000[\s\S]*switch it off/);
    h.db.prepare("UPDATE accounts SET email='new@example.com'").run(); assert.equal((await figures()).status, 403, 'a changed address is confirmed again');
  } finally { await h.close(); }
  const off = await harness({ mail: null }); try { const b = await off.register('bravo'); assert.equal((await off.call('POST', '/v1/email/code', {}, b.session)).status, 503); assert.equal((await off.call('GET', '/v1/app-config?platform=windows')).data.mail, false); } finally { await off.close(); }
});

test('problem codes are counted, free text is refused, and everything goes with the account', on({}, async (h) => {
  const a = await h.register('alpha'), send = (items) => h.call('POST', '/v1/problems', { items }, a.session, { 'x-app-version': '1.6.0' });
  assert.equal((await send([{ code: 'sync.failed', count: 2 }])).status, 200); await send([{ code: 'sync.failed', count: 1 }]);
  assert.equal((await send([{ code: 'Ravi owes 500', count: 1 }])).status, 400); assert.deepEqual({ ...h.db.prepare('SELECT code,version,platform,count FROM app_problems').get() }, { code: 'sync.failed', version: '1.6.0', platform: 'windows', count: 3 });
  await h.call('POST', '/v1/shops', { schema: 6, shops: [{ id: 'shop-one', trade: 'shoes', mode: '', tools: [] }] }, a.session); await h.call('PUT', '/v1/pages/' + randomBytes(16).toString('base64url'), { shop: 'shop-one', kind: 'bill', days: 3, body: randomBytes(40).toString('base64') }, a.session);
  h.state.time += 61000; h.db.prepare('PRAGMA foreign_keys').get(); assert.equal((await h.call('POST', '/v1/account/delete', { password: a.password, confirm: 'DELETE' }, a.session)).status, 200);
  for (const table of ['shop_profiles', 'portal_pages', 'app_problems']) assert.equal(h.db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0, table);
}));

test('a backup is tried the way a restore would use it', on({}, async (h) => {
  const dir = mkdtempSync(join(tmpdir(), 'drill-'));
  try { assert.throws(() => drill(h.db, dir), /no backup/); await h.register('alpha'); backupDatabase(h.db, dir, Date.now()); assert.equal(drill(h.db, dir).accounts, 1); for (let i = 0; i < 30; i++) h.db.prepare("INSERT INTO accounts VALUES(?,?,'x','IN','x',0)").run('id' + i, i + '@x'); assert.throws(() => drill(h.db, dir), /only 1 of 31 accounts/); } finally { rmSync(dir, { recursive: true, force: true }); }
}));

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash, randomBytes } from 'node:crypto';
import { createBillingServer } from './server.mjs';

const device = 'device-aaaaaaaaaaaaaaaa';
function deviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ format: 'jwk' }).x, privateKey };
}
function proof(key, method, path, body = '', at = Date.now()) {
  const nonce = randomBytes(16).toString('base64url'), hash = createHash('sha256').update(body).digest('hex');
  return { 'x-signed-at': String(at), 'x-nonce': nonce, 'x-body-sha256': hash,
    'x-signature': sign(null, Buffer.from([method, path, at, nonce, hash].join('\n')), key.privateKey).toString('base64url') };
}
async function start(t, env = {}) {
  const billing = createBillingServer({ privateKey: generateKeyPairSync('ed25519').privateKey, env });
  await new Promise((r) => billing.server.listen(0, '127.0.0.1', r));
  t.after(() => billing.close());
  const base = `http://127.0.0.1:${billing.server.address().port}`;
  const call = async (method, path, { session, headers = {}, body } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(session ? { authorization: `Bearer ${session}` } : {}), ...headers }, body });
    const text = await res.text();
    return { status: res.status, etag: res.headers.get('etag'), body: text ? JSON.parse(text) : null };
  };
  const register = (extra) => call('POST', '/v1/register', { body: JSON.stringify({ email: 'a@b.example', password: 'long-password', business: 'Shop', country: 'IN', deviceId: device, platform: 'android', ...extra }) });
  return { call, register };
}

test('a stolen token is useless without the device key', async (t) => {
  const { call, register } = await start(t), key = deviceKey();
  const session = (await register({ deviceKey: key.publicKey })).body.session;
  const me = (headers) => call('GET', '/v1/me', { session, headers });
  assert.equal((await me()).status, 401);
  assert.equal((await me(proof(deviceKey(), 'GET', '/v1/me'))).status, 401);
  assert.equal((await me(proof(key, 'GET', '/v1/tickets'))).status, 401);
  const good = proof(key, 'GET', '/v1/me');
  assert.equal((await me(good)).status, 200);
  assert.equal((await me(good)).status, 401, 'a captured request cannot be replayed');
});

test('a changed body is refused and a wrong clock gets the server time', async (t) => {
  const { call, register } = await start(t), key = deviceKey();
  const session = (await register({ deviceKey: key.publicKey })).body.session;
  const signed = JSON.stringify({ business: 'Mine' }), sent = JSON.stringify({ business: 'Theirs' });
  const changed = await call('POST', '/v1/account/profile', { session, body: sent, headers: proof(key, 'POST', '/v1/account/profile', signed) });
  assert.equal(changed.status, 401);
  const late = await call('GET', '/v1/me', { session, headers: proof(key, 'GET', '/v1/me', '', Date.now() - 3600000) });
  assert.equal(late.status, 401);
  assert.ok(late.body.serverTime > 0);
});

test('an older sign-in can be tied to a key, and the old token stops working', async (t) => {
  const { call, register } = await start(t), key = deviceKey();
  const old = (await register()).body.session;
  assert.equal((await call('GET', '/v1/me', { session: old })).status, 200);
  const rotated = await call('POST', '/v1/session/rotate', { session: old, body: JSON.stringify({ deviceKey: key.publicKey }) });
  assert.equal(rotated.status, 200);
  assert.equal((await call('GET', '/v1/me', { session: old })).status, 401);
  assert.equal((await call('GET', '/v1/me', { session: rotated.body.session })).status, 401);
  assert.equal((await call('GET', '/v1/me', { session: rotated.body.session, headers: proof(key, 'GET', '/v1/me') })).status, 200);
});

test('REQUIRE_DEVICE_KEY turns older apps away', async (t) => {
  const { register } = await start(t, { REQUIRE_DEVICE_KEY: '1' });
  assert.equal((await register()).status, 426);
});

test('an unchanged answer is not sent again', async (t) => {
  const { call, register } = await start(t);
  const session = (await register()).body.session;
  const first = await call('GET', '/v1/tickets', { session });
  const again = await call('GET', '/v1/tickets', { session, headers: { 'if-none-match': first.etag } });
  assert.equal(again.status, 304);
  await call('POST', '/v1/tickets', { session, body: JSON.stringify({ subject: 'Printer', category: 'how_to', body: 'It prints too small.' }) });
  assert.equal((await call('GET', '/v1/tickets', { session, headers: { 'if-none-match': first.etag } })).status, 200);
});

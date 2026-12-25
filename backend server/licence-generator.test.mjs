import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateOfflineLicence, createGeneratorServer } from './licence-generator.mjs';

test('generateOfflineLicence produces valid v2 Ed25519 key and records hash only', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'sb-licgen-'));
  const dbPath = join(dir, 'entitlements.sqlite');
  try {
    const out = generateOfflineLicence({
      privateKey,
      deviceId: 'windows-pc-device-1234',
      business: 'Demo Store',
      days: 30,
      reason: '30-day demo',
      dbPath,
      record: true,
    });
    assert.equal(out.recorded, true);
    const [p, s] = out.code.split('.');
    assert.equal(verify(null, Buffer.from(p, 'base64url'), publicKey, Buffer.from(s, 'base64url')), true);
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    assert.equal(payload.v, 2);
    assert.equal(payload.d, 'windows-pc-device-1234');
    assert.equal(payload.b, 'Demo Store');
    assert.equal(payload.product, 'offline_pc');
    assert.equal(payload.p, 'pro');

    // Second active key for same PC refused unless replaceExisting is true.
    assert.throws(() => generateOfflineLicence({
      privateKey, deviceId: 'windows-pc-device-1234', business: 'Demo Store', days: 365, dbPath, record: true,
    }), /already exists/);

    const next = generateOfflineLicence({
      privateKey, deviceId: 'windows-pc-device-1234', business: 'Demo Store', days: 365, dbPath, record: true, replaceExisting: true,
    });
    assert.equal(next.recorded, true);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT retired,code_hash FROM admin_offline_licences ORDER BY created').all();
    db.close();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].retired, 1);
    assert.equal(rows[1].retired, 0);
    assert.equal(rows[1].code_hash, next.codeHash);
    assert.notEqual(rows[1].code_hash, next.code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('licence generator HTTP server serves UI, enforces CSRF, and signs keys', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const server = createGeneratorServer({ privateKey, dbPath: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const html = await (await fetch(base + '/')).text();
    const csrf = /const CSRF = "([^"]+)"/.exec(html)?.[1];
    assert.ok(csrf);

    // Without CSRF token -> 403.
    const bad = await fetch(base + '/api/generate', {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'windows-pc-device-5678', business: 'Shop', days: 14 }),
    });
    assert.equal(bad.status, 403);

    // With CSRF token -> 200 and verifiable key.
    const good = await fetch(base + '/api/generate', {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ deviceId: 'windows-pc-device-5678', business: 'Shop', days: 14, record: false }),
    });
    assert.equal(good.status, 200);
    const data = await good.json();
    const [p, s] = data.code.split('.');
    assert.equal(verify(null, Buffer.from(p, 'base64url'), createPublicKey(privateKey), Buffer.from(s, 'base64url')), true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

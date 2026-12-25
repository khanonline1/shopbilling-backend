// Pages a shop puts on the internet with a link: its order page for one buyer,
// a purchase order for a supplier, a bill for a customer. And the orders its web
// shop sends in. Pages and answers arrive encrypted; the key is the part of the
// link after "#", which a browser never sends. Orders of a web shop are sealed
// with the shop's own key the moment they arrive. This service can read none of it.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { toolsFor } from './shops.mjs';

const DAY = 86400000;
export const PAGE_KINDS = Object.freeze({ shop: 'Order page', purchase: 'Purchase order', bill: 'Bill' });
export const PORTAL_LIMITS = Object.freeze({ pages: { free: 20, pro: 300, business: 2000 }, pageBytes: 1536 * 1024, accountBytes: 60 * 1024 * 1024, answerBytes: 48 * 1024, orderBytes: 256 * 1024, waiting: 2000, perPageDay: 300, webShops: 10, leaseMs: 10 * 60000 });
/** Steps of an order as the buyer sees them. */
export const STATES = Object.freeze(['sent', 'received', 'accepted', 'packed', 'on_the_way', 'delivered', 'declined']);
const pageId = /^[A-Za-z0-9_-]{22}$/, refPattern = /^[A-Za-z0-9_-]{16,40}$/, shopPattern = /^[A-Za-z0-9_-]{4,64}$/, keyPattern = /^[A-Za-z0-9_-]{43}$/;

export function initPortalSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_pages(id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), shop TEXT NOT NULL, kind TEXT NOT NULL, body BLOB NOT NULL, rev INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL, expires INTEGER NOT NULL, opens INTEGER NOT NULL DEFAULT 0, last_open INTEGER, stopped INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS portal_pages_account ON portal_pages(account_id, updated);
    CREATE TABLE IF NOT EXISTS web_shops(id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), shop TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, secret TEXT NOT NULL, public_key TEXT NOT NULL, created INTEGER NOT NULL, last_order INTEGER, orders INTEGER NOT NULL DEFAULT 0, refused INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS web_shops_account ON web_shops(account_id);
    CREATE TABLE IF NOT EXISTS portal_inbox(id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), shop TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL, body BLOB NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'sent', reply BLOB, lease_until INTEGER NOT NULL DEFAULT 0, lease_by TEXT NOT NULL DEFAULT '', done INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, UNIQUE(source, ref));
    CREATE INDEX IF NOT EXISTS portal_inbox_waiting ON portal_inbox(account_id, shop, done, created);
  `);
}

export function erasePortal(db, accountId) {
  for (const table of ['portal_inbox', 'portal_pages', 'web_shops']) db.prepare(`DELETE FROM ${table} WHERE account_id=?`).run(accountId);
}

export const pagesOf = (db, accountId, shop) => db.prepare(`SELECT p.id,p.shop,p.kind,p.rev,p.created,p.updated,p.expires,p.opens,p.last_open,p.stopped,length(p.body) size,(SELECT COUNT(*) FROM portal_inbox i WHERE i.source='page:'||p.id AND i.done=0) waiting FROM portal_pages p WHERE p.account_id=?${shop ? ' AND p.shop=?' : ''} ORDER BY p.updated DESC`)
  .all(...[accountId, shop].filter(Boolean));
export const webShopsOf = (db, accountId, shop) => db.prepare(`SELECT id,shop,name,kind,created,last_order,orders,refused,stopped FROM web_shops WHERE account_id=?${shop ? ' AND shop=?' : ''} ORDER BY created`).all(...[accountId, shop].filter(Boolean));

export function encryptSecret(plain, key) {
  if (!key) return plain;
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `enc1:${iv.toString('base64url')}:${ct.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}`;
}
export function decryptSecret(stored, key) {
  if (typeof stored !== 'string' || !stored.startsWith('enc1:')) return stored;
  if (!key) throw new Error('WEBSHOP_SECRET_KEY is required to decrypt stored web shop secrets.');
  const [, iv, ct, tag] = stored.split(':');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

// ------------------------------------------------------------ the shop's side

/** Handles /v1/pages, /v1/inbox and /v1/webshops for the signed-in device `a`. */
export async function handlePortal({ db, tx, a, method, path, uri, readJson, tier, fail, now, secretKey = null }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  const shopOf = (v) => shopPattern.test(v || '') ? v : fail(400, 'Invalid request.');
  const bytes = (v, max, message) => { const b = typeof v === 'string' ? Buffer.from(v, 'base64') : Buffer.alloc(0); if (b.length < 28 || b.length > max) fail(b.length > max ? 413 : 400, message); return b; };
  const needPlan = async (tool) => {
    const plan = toolsFor(db, a.id)[tool], rank = { free: 0, pro: 1, business: 2 };
    const have = await tier();
    if (plan && rank[have] < rank[plan]) fail(402, `Online pages and orders need the ${plan === 'pro' ? 'Pro' : 'Business'} plan.`);
    return have;
  };

  if (path === '/v1/pages' && method === 'GET') return [200, { pages: pagesOf(db, a.id, shopOf(uri.searchParams.get('shop'))), now: now() }];
  const page = /^\/v1\/pages\/([A-Za-z0-9_-]{22})$/.exec(path)?.[1];
  if (page && method === 'PUT') {
    const have = await needPlan('orderForm'), b = await readJson(PORTAL_LIMITS.pageBytes * 1.5), shop = shopOf(b.shop);
    if (!Object.hasOwn(PAGE_KINDS, b.kind || '') || !Number.isInteger(b.days) || b.days < 1 || b.days > 400) fail(400, 'Invalid request.');
    const body = bytes(b.body, PORTAL_LIMITS.pageBytes, 'This page is too large. Leave some items out.');
    return [200, tx(() => {
      const old = get('SELECT account_id,rev,length(body) size,stopped FROM portal_pages WHERE id=?', page);
      if (old && old.account_id !== a.id) fail(409, 'This page belongs to another business.');
      if (old?.stopped) fail(403, 'This page was stopped by the service. Contact support.');
      const used = get('SELECT COUNT(*) n,COALESCE(SUM(length(body)),0) size FROM portal_pages WHERE account_id=?', a.id);
      if (!old && used.n >= PORTAL_LIMITS.pages[have]) fail(409, `You have ${used.n} online pages. Take some away first.`);
      if (used.size - (old?.size || 0) + body.length > PORTAL_LIMITS.accountBytes) fail(413, 'Your online pages are full. Take some away first.');
      const t = now(), expires = t + b.days * DAY, rev = (old?.rev || 0) + 1;
      run('INSERT INTO portal_pages(id,account_id,shop,kind,body,rev,created,updated,expires) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET shop=excluded.shop,kind=excluded.kind,body=excluded.body,rev=excluded.rev,updated=excluded.updated,expires=excluded.expires', page, a.id, shop, b.kind, body, rev, t, t, expires);
      return { rev, expires };
    })];
  }
  if (page && method === 'DELETE') {
    tx(() => { run("DELETE FROM portal_inbox WHERE source=? AND account_id=? AND done=1", 'page:' + page, a.id); run('DELETE FROM portal_pages WHERE id=? AND account_id=?', page, a.id); });
    return [200, { ok: true }];
  }

  // Every answer is given to one device. If it does not say "done" in time,
  // another one may take it, so an order is neither lost nor entered twice.
  if (path === '/v1/inbox/take' && method === 'POST') {
    const shop = shopOf((await readJson(4096)).shop), t = now();
    return [200, tx(() => {
      const rows = db.prepare('SELECT id,source,ref,kind,created,body FROM portal_inbox WHERE account_id=? AND shop=? AND done=0 AND (lease_until<? OR lease_by=?) ORDER BY created LIMIT 20').all(a.id, shop, t, a.device_id);
      for (const r of rows) run('UPDATE portal_inbox SET lease_until=?,lease_by=? WHERE id=?', t + PORTAL_LIMITS.leaseMs, a.device_id, r.id);
      return { items: rows.map((r) => ({ ...r, body: Buffer.from(r.body).toString('base64') })), now: t };
    })];
  }
  const item = /^\/v1\/inbox\/([0-9a-f-]{36})$/.exec(path)?.[1];
  if (item && method === 'POST') {
    const b = await readJson(PORTAL_LIMITS.answerBytes * 1.5), state = b.state ?? 'received';
    if (!STATES.includes(state)) fail(400, 'Invalid request.');
    const reply = b.reply == null ? null : bytes(b.reply, PORTAL_LIMITS.answerBytes, 'This message is too long.');
    if (!run('UPDATE portal_inbox SET done=1,state=?,reply=COALESCE(?,reply),lease_until=0,updated=? WHERE id=? AND account_id=?', state, reply, now(), item, a.id).changes) fail(404, 'This order is no longer online.');
    return [200, { ok: true }];
  }

  if (path === '/v1/webshops' && method === 'GET') return [200, { shops: webShopsOf(db, a.id, shopOf(uri.searchParams.get('shop'))), now: now() }];
  if (path === '/v1/webshops' && method === 'POST') {
    await needPlan('online');
    const b = await readJson(4096), shop = shopOf(b.shop), text = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
    if (!text(b.name, 1, 60) || !['shopify', 'woocommerce', 'other'].includes(b.kind) || !text(b.secret, 16, 200) || !keyPattern.test(b.key || '')) fail(400, 'Enter a name and a secret of at least 16 characters.');
    try { createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b.key }, format: 'jwk' }); } catch { fail(400, 'Invalid encryption key.'); }
    return [201, tx(() => {
      if (get('SELECT COUNT(*) n FROM web_shops WHERE account_id=?', a.id).n >= PORTAL_LIMITS.webShops) fail(409, 'You have reached the number of connected web shops.');
      const id = randomBytes(18).toString('base64url');
      run('INSERT INTO web_shops(id,account_id,shop,name,kind,secret,public_key,created) VALUES(?,?,?,?,?,?,?,?)', id, a.id, shop, b.name.trim(), b.kind, encryptSecret(b.secret.trim(), secretKey), b.key, now());
      return { id };
    })];
  }
  const web = /^\/v1\/webshops\/([A-Za-z0-9_-]{24})$/.exec(path)?.[1];
  if (web && method === 'POST') { const secret = (await readJson(4096)).secret; if (typeof secret !== 'string' || secret.trim().length < 16 || secret.length > 200) fail(400, 'The secret needs at least 16 characters.'); if (!run('UPDATE web_shops SET secret=?,refused=0 WHERE id=? AND account_id=?', encryptSecret(secret.trim(), secretKey), web, a.id).changes) fail(404, 'This web shop is no longer connected.'); return [200, { ok: true }]; }
  if (web && method === 'DELETE') { run('DELETE FROM web_shops WHERE id=? AND account_id=?', web, a.id); return [200, { ok: true }]; }
  fail(404, 'Not found.');
}

// --------------------------------------------------------------- the public

const FILES = { 'page.js': 'text/javascript', 'page.css': 'text/css' };
const STATIC_CACHE = new Map();
const file = (name) => {
  if (!STATIC_CACHE.has(name)) STATIC_CACHE.set(name, readFileSync(new URL('./portal/' + name, import.meta.url)));
  return STATIC_CACHE.get(name);
};
const SAFE = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Handles /p/... and /in/... for anyone who has the link. */
export async function handlePublic({ db, tx, req, res, method, path, uri, read, respond, throttle, fail, now, secretKey = null }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  const send = (body, type, cache) => { res.writeHead(200, { ...SAFE, 'content-type': type + '; charset=utf-8', 'cache-control': cache, 'content-length': body.length }); res.end(body); };

  if (path.startsWith('/in/') && method === 'POST') return webOrder();
  const [, name, action] = /^\/p\/([A-Za-z0-9_.-]{1,40})(?:\/(data|answers))?$/.exec(path) || fail(404, 'Not found.');
  if (!action && method === 'GET' && Object.hasOwn(FILES, name)) {
    throttle(req, 'page_static', 120);
    return send(file(name), FILES[name], 'public, max-age=300');
  }
  if (!pageId.test(name)) fail(404, 'Not found.');
  // The same empty page for every link. What it shows is fetched and decrypted
  // in the browser.
  if (!action && method === 'GET') {
    throttle(req, 'page_static', 120);
    return send(file('page.html'), 'text/html', 'no-store');
  }
  throttle(req, 'page', 60);
  const page = get('SELECT * FROM portal_pages WHERE id=?', name);
  if (!page || page.stopped || page.expires <= now()) fail(410, 'This page is no longer available. Ask the shop for a new link.');

  if (action === 'data' && method === 'GET') {
    run('UPDATE portal_pages SET opens=opens+1,last_open=? WHERE id=?', now(), page.id);
    return respond(res, 200, { kind: page.kind, rev: page.rev, updated: page.updated, body: Buffer.from(page.body).toString('base64') });
  }
  const source = 'page:' + page.id;
  if (action === 'answers' && method === 'GET') {
    const refs = String(uri.searchParams.get('refs') || '').split(',').filter((r) => refPattern.test(r)).slice(0, 20);
    if (!refs.length) fail(400, 'Invalid request.');
    return respond(res, 200, { answers: db.prepare(`SELECT ref,state,created,updated,reply FROM portal_inbox WHERE source=? AND ref IN (${refs.map(() => '?').join(',')})`).all(source, ...refs).map((r) => ({ ...r, reply: r.reply ? Buffer.from(r.reply).toString('base64') : null })) });
  }
  if (action === 'answers' && method === 'POST') {
    throttle(req, 'answer', 10);
    let b; try { b = JSON.parse((await read(req, PORTAL_LIMITS.answerBytes * 1.5)).toString('utf8')); } catch (e) { if (e.status) throw e; fail(400, 'Invalid request.'); }
    const body = typeof b?.body === 'string' ? Buffer.from(b.body, 'base64') : Buffer.alloc(0);
    if (!refPattern.test(b?.ref || '') || body.length < 28 || body.length > PORTAL_LIMITS.answerBytes) fail(400, 'Invalid request.');
    return respond(res, 201, tx(() => {
      // Sent twice, for example after a lost answer: it is still one order.
      const known = get('SELECT id,state,done,lease_until FROM portal_inbox WHERE source=? AND ref=?', source, b.ref);
      if (known) { if (!known.done && known.lease_until <= now()) run('UPDATE portal_inbox SET body=?,updated=? WHERE id=?', body, now(), known.id); return { state: known.state }; }
      if (get('SELECT COUNT(*) n FROM portal_inbox WHERE source=? AND created>?', source, now() - DAY).n >= PORTAL_LIMITS.perPageDay || get('SELECT COUNT(*) n FROM portal_inbox WHERE account_id=? AND done=0', page.account_id).n >= PORTAL_LIMITS.waiting) fail(429, 'The shop has too many open requests. Call the shop instead.');
      run('INSERT INTO portal_inbox(id,account_id,shop,source,ref,kind,body,created,updated) VALUES(?,?,?,?,?,?,?,?,?)', randomUUID(), page.account_id, page.shop, source, b.ref, page.kind, body, now(), now());
      return { state: 'sent' };
    }));
  }
  fail(404, 'Not found.');

  async function webOrder() {
    throttle(req, 'webhook', 240);
    const w = get('SELECT * FROM web_shops WHERE id=?', path.slice(4));
    if (!w || w.stopped) fail(410, 'This connection was taken away.');
    const raw = await read(req, PORTAL_LIMITS.orderBytes);
    if (!signedBy(decryptSecret(w.secret, secretKey), raw, req.headers['x-shopify-hmac-sha256'] || req.headers['x-wc-webhook-signature'] || req.headers['x-signature'])) {
      run('UPDATE web_shops SET refused=refused+1 WHERE id=?', w.id);
      fail(401, 'The signature is wrong. Compare the secret in the web shop with the one in the app.');
    }
    let order; try { order = JSON.parse(raw.toString('utf8')); } catch { return respond(res, 200, { ok: true, ignored: true }); } // WooCommerce tests a new address with a form
    const number = order?.id ?? order?.number ?? order?.order_number;
    if (number == null) return respond(res, 200, { ok: true, ignored: true });
    const ref = createHash('sha256').update(w.id + '|' + String(number)).digest('base64url').slice(0, 32), source = 'web:' + w.id;
    tx(() => {
      const known = get('SELECT id,done FROM portal_inbox WHERE source=? AND ref=?', source, ref);
      // A change before the shop has taken the order replaces it.
      if (known) { if (!known.done) run('UPDATE portal_inbox SET body=?,updated=? WHERE id=?', sealFor(w.public_key, raw, ref), now(), known.id); return; }
      if (get('SELECT COUNT(*) n FROM portal_inbox WHERE account_id=? AND done=0', w.account_id).n >= PORTAL_LIMITS.waiting) fail(429, 'Too many orders are waiting. Open the app to bring them in.');
      run('INSERT INTO portal_inbox(id,account_id,shop,source,ref,kind,body,created,updated) VALUES(?,?,?,?,?,?,?,?,?)', randomUUID(), w.account_id, w.shop, source, ref, 'web', sealFor(w.public_key, raw, ref), now(), now());
      run('UPDATE web_shops SET orders=orders+1,last_order=? WHERE id=?', now(), w.id);
    });
    return respond(res, 200, { ok: true });
  }
}

/** Shopify, WooCommerce and the plain form all sign the raw body the same way. */
export function signedBy(secret, raw, given) {
  const want = createHmac('sha256', secret).update(raw).digest(), have = Buffer.from(String(given || ''), /^[0-9a-f]{64}$/i.test(given || '') ? 'hex' : 'base64');
  return have.length === want.length && timingSafeEqual(have, want);
}

/**
 * Seals bytes for the holder of an X25519 key: a fresh key for every message,
 * HKDF-SHA256, AES-256-GCM. Result: fresh public key, nonce, text, tag.
 */
export function sealFor(publicKey, data, context) {
  const fresh = generateKeyPairSync('x25519'), theirs = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: publicKey }, format: 'jwk' });
  const shared = diffieHellman({ privateKey: fresh.privateKey, publicKey: theirs }), mine = Buffer.from(fresh.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const key = Buffer.from(hkdfSync('sha256', shared, mine, 'shop-billing/web-order', 32)), nonce = randomBytes(12), box = createCipheriv('aes-256-gcm', key, nonce);
  box.setAAD(Buffer.from(context));
  const text = Buffer.concat([box.update(data), box.final()]);
  return Buffer.concat([mine, nonce, text, box.getAuthTag()]);
}

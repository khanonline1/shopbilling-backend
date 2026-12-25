// Device sync. Every record arrives already encrypted with the owner's sync
// password, so this server stores and orders records but cannot read them.
// Two things are decided here and nowhere else: the oldest data format that may
// still write to a business, and which device a stock place belongs to.
import { randomUUID } from 'node:crypto';

export const SYNC_LIMITS = Object.freeze({
  companies: 10,
  recordBytes: 1536 * 1024,
  pushBytes: 6 * 1024 * 1024,
  pushRecords: 400,
  pageBytes: 1536 * 1024,
  pageRecords: 500,
  companyBytes: 300 * 1024 * 1024,
  clockSkewMs: 10 * 60000,
});
const keyPattern = /^[A-Za-z0-9_-]{43}$/, stampPattern = /^(\d{15})-[a-z0-9]{8}$/;

export function initSyncSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_companies(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, check_text TEXT NOT NULL, created INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, records INTEGER NOT NULL DEFAULT 0, joined INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sync_companies_account ON sync_companies(account_id);
    CREATE TABLE IF NOT EXISTS sync_members(id TEXT PRIMARY KEY, company_id TEXT NOT NULL, device_id TEXT NOT NULL, tag TEXT NOT NULL, joined INTEGER NOT NULL, last_seen INTEGER NOT NULL, UNIQUE(company_id, tag));
    CREATE TABLE IF NOT EXISTS sync_records(company_id TEXT NOT NULL, key TEXT NOT NULL, stamp TEXT NOT NULL, seq INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(company_id, key)) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS sync_records_seq ON sync_records(company_id, seq);
    CREATE TABLE IF NOT EXISTS sync_claims(company_id TEXT NOT NULL, key TEXT NOT NULL, member_id TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(company_id, key));
  `);
  addColumns(db, 'sync_companies', { schema: 'INTEGER NOT NULL DEFAULT 0' });
  addColumns(db, 'sync_members', { schema: 'INTEGER NOT NULL DEFAULT 0', version: "TEXT NOT NULL DEFAULT ''", pulled: 'INTEGER NOT NULL DEFAULT 0', pushed: 'INTEGER NOT NULL DEFAULT 0', rejected: 'INTEGER NOT NULL DEFAULT 0' });
}

/** Adds what an older database lacks. Two processes may do it at the same moment. */
export function addColumns(db, table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, type] of Object.entries(columns)) {
    if (have.has(name)) continue;
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
}

/** '' for the first device, then B, C ... Z, AA. A letter is never reused. */
export function tagFor(n) {
  if (n === 0) return '';
  let s = '';
  for (let v = n + 1; v > 0; v = Math.floor((v - 1) / 26)) s = String.fromCharCode(65 + ((v - 1) % 26)) + s;
  return s;
}

export function eraseSync(db, accountId) {
  for (const { id } of db.prepare('SELECT id FROM sync_companies WHERE account_id=?').all(accountId)) eraseCompany(db, id);
}
function eraseCompany(db, id) {
  db.prepare('DELETE FROM sync_records WHERE company_id=?').run(id);
  db.prepare('DELETE FROM sync_members WHERE company_id=?').run(id);
  db.prepare('DELETE FROM sync_claims WHERE company_id=?').run(id);
  db.prepare('DELETE FROM sync_companies WHERE id=?').run(id);
}

export const syncSummary = (db, accountId) =>
  db.prepare('SELECT c.id,c.name,c.created,c.updated,c.records,c.bytes,c.schema,(SELECT COUNT(DISTINCT device_id) FROM sync_members m WHERE m.company_id=c.id) devices FROM sync_companies c WHERE c.account_id=? ORDER BY c.created').all(accountId);

/** The devices of a synced business, with how many changes each still has to fetch. */
export const syncMembers = (db, companyId) => db.prepare(`SELECT m.id,m.device_id,m.tag,m.joined,m.last_seen,m.pushed,m.rejected,m.schema,m.version,d.platform,MAX(0,c.seq-m.pulled) behind,m.schema<c.schema outdated,(SELECT COUNT(*) FROM sync_claims k WHERE k.member_id=m.id) places
  FROM sync_members m JOIN sync_companies c ON c.id=m.company_id LEFT JOIN devices d ON d.account_id=c.account_id AND d.device_id=m.device_id WHERE m.company_id=? ORDER BY m.joined`).all(companyId);

/**
 * Handles /v1/sync/... for the signed-in device `a`. `canWrite` says whether
 * the plan allows uploads: a lapsed plan can still download everything.
 */
export async function handleSync({ db, tx, a, method, path, uri, readJson, canWrite, fail, now, version = '' }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  const needPlan = async () => { if (!await canWrite()) fail(402, 'Device sync needs an active recurring Pro or Business plan. Your data stays on this device.'); };
  // Older apps join without sending anything along.
  const maybe = async () => { try { return await readJson(4096); } catch (e) { if (e.status !== 400) throw e; return {}; } };
  const text = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;

  if (path === '/v1/sync/companies' && method === 'GET') {
    return [200, { companies: db.prepare('SELECT id,name,salt,check_text AS "check",created,updated,records,bytes FROM sync_companies WHERE account_id=? ORDER BY created').all(a.id), now: now() }];
  }
  // An app that does not name its data format is one from before formats 6.
  const format = (v) => { const n = Number(v ?? 5); return Number.isSafeInteger(n) && n >= 0 && n < 10000 ? n : fail(400, 'Invalid request.'); };
  const upToDate = (company, schema) => { if (schema < company.schema) fail(409, 'Another device has a newer version of the app. Update the app here to keep syncing.'); };
  const join = (companyId, schema) => {
    const existing = get('SELECT id,tag FROM sync_members WHERE company_id=? AND device_id=? ORDER BY joined DESC LIMIT 1', companyId, a.device_id);
    if (existing) {
      run('UPDATE sync_members SET last_seen=?,schema=?,version=? WHERE id=?', now(), schema, version, existing.id);
      return { id: companyId, member: existing.id, tag: existing.tag, now: now() };
    }
    const n = get('SELECT joined FROM sync_companies WHERE id=?', companyId).joined, member = randomUUID().replaceAll('-', '').slice(0, 8), tag = tagFor(n);
    run('INSERT INTO sync_members(id,company_id,device_id,tag,joined,last_seen,schema,version) VALUES(?,?,?,?,?,?,?,?)', member, companyId, a.device_id, tag, now(), now(), schema, version);
    run('UPDATE sync_companies SET joined=joined+1 WHERE id=?', companyId);
    return { id: companyId, member, tag, now: now() };
  };
  if (path === '/v1/sync/companies' && method === 'POST') {
    await needPlan();
    const b = await readJson(16 * 1024);
    if (!text(b.name, 1, 120) || !text(b.salt, 16, 64) || !text(b.check, 20, 400)) fail(400, 'Invalid request.');
    return [201, tx(() => {
      if (get('SELECT COUNT(*) n FROM sync_companies WHERE account_id=?', a.id).n >= SYNC_LIMITS.companies) fail(409, 'You have reached the number of synced businesses. Delete one first.');
      const id = randomUUID();
      run('INSERT INTO sync_companies(id,account_id,name,salt,check_text,created,updated) VALUES(?,?,?,?,?,?,?)', id, a.id, b.name.trim(), b.salt, b.check, now(), now());
      return join(id, format(b.schema));
    })];
  }
  const m = /^\/v1\/sync\/companies\/([0-9a-f-]{36})(?:\/(join|push|pull|claim|members))?$/.exec(path);
  if (!m) fail(404, 'Not found.');
  const [, id, action] = m;
  const own = () => get('SELECT * FROM sync_companies WHERE id=? AND account_id=?', id, a.id) || fail(404, 'This business is no longer synced.');
  own();
  if (!action && method === 'DELETE') { tx(() => eraseCompany(db, id)); return [200, { ok: true }]; }
  if (action === 'join' && method === 'POST') { await needPlan(); const schema = format((await maybe()).schema); return [200, tx(() => { upToDate(own(), schema); return join(id, schema); })]; }
  const seen = (member, schema) => { if (!run('UPDATE sync_members SET last_seen=?,schema=?,version=? WHERE id=? AND company_id=? AND device_id=?', now(), schema, version, String(member || ''), id, a.device_id).changes) fail(404, 'This device is no longer part of the synced business.'); };
  if (action === 'members' && method === 'GET') return [200, { members: syncMembers(db, id).map(({ id: _, device_id, ...x }) => ({ ...x, mine: device_id === a.device_id })), now: now() }];

  // Who may take goods from a place is never settled by "the last change wins":
  // the first device that asks gets it, and the others are told by which device.
  if (action === 'claim' && method === 'POST') {
    const b = await readJson(4096);
    if (!keyPattern.test(b.key || '')) fail(400, 'Invalid request.');
    return [200, tx(() => {
      const company = own(), schema = format(b.schema); upToDate(company, schema); seen(b.member, schema);
      const held = get('SELECT k.member_id,m.tag,m.last_seen FROM sync_claims k LEFT JOIN sync_members m ON m.id=k.member_id WHERE k.company_id=? AND k.key=?', id, b.key);
      if (b.release) { run('DELETE FROM sync_claims WHERE company_id=? AND key=? AND member_id=?', id, b.key, b.member); return { ok: true, now: now() }; }
      if (held && held.member_id !== b.member && held.tag != null && !b.take) return { ok: false, tag: held.tag, lastSeen: held.last_seen, now: now() };
      run('INSERT INTO sync_claims VALUES(?,?,?,?) ON CONFLICT(company_id,key) DO UPDATE SET member_id=excluded.member_id,updated=excluded.updated', id, b.key, b.member, now());
      return { ok: true, now: now() };
    })];
  }

  if (action === 'pull' && method === 'GET') {
    const schema = format(uri.searchParams.get('schema') ?? undefined); upToDate(own(), schema);
    seen(uri.searchParams.get('member'), schema);
    const after = Number(uri.searchParams.get('after') || 0);
    if (!Number.isSafeInteger(after) || after < 0) fail(400, 'Invalid request.');
    const records = []; let size = 0, next = after, more = false;
    for (const r of db.prepare('SELECT key,stamp,seq,body FROM sync_records WHERE company_id=? AND seq>? ORDER BY seq LIMIT ?').iterate(id, after, SYNC_LIMITS.pageRecords + 1)) {
      if (records.length >= SYNC_LIMITS.pageRecords || (records.length && size + r.body.length > SYNC_LIMITS.pageBytes)) { more = true; break; }
      size += r.body.length; next = r.seq;
      records.push({ k: r.key, s: r.stamp, b: Buffer.from(r.body).toString('base64') });
    }
    run('UPDATE sync_members SET pulled=? WHERE id=?', next, uri.searchParams.get('member'));
    return [200, { records, next, more, now: now(), ...(more ? {} : { claims: db.prepare('SELECT k.key k,m.tag t FROM sync_claims k JOIN sync_members m ON m.id=k.member_id WHERE k.company_id=?').all(id) }) }];
  }
  if (action === 'push' && method === 'POST') {
    await needPlan();
    const b = await readJson(SYNC_LIMITS.pushBytes * 1.5);
    if (!Array.isArray(b.records) || !b.records.length || b.records.length > SYNC_LIMITS.pushRecords) fail(400, 'Invalid request.');
    const rows = b.records.map((r) => {
      const time = stampPattern.exec(r?.s || '');
      if (!keyPattern.test(r?.k || '') || !time || typeof r.b !== 'string') fail(400, 'Invalid record.');
      if (Number(time[1]) > now() + SYNC_LIMITS.clockSkewMs) fail(409, 'The clock of this device is wrong. Correct the date and time, then sync again.');
      const body = Buffer.from(r.b, 'base64');
      if (body.length < 28 || body.length > SYNC_LIMITS.recordBytes) fail(413, 'One of the records is too large to sync.');
      return { k: r.k, s: r.s, body };
    });
    return [200, tx(() => {
      const company = own(), schema = format(b.schema); upToDate(company, schema); seen(b.member, schema);
      let { seq, bytes, records } = company; const rejected = [];
      for (const r of rows) {
        const old = get('SELECT stamp,length(body) size FROM sync_records WHERE company_id=? AND key=?', id, r.k);
        // The newest change wins. An equal stamp is a repeat of a lost answer.
        if (old && old.stamp >= r.s) { if (old.stamp > r.s) rejected.push(r.k); continue; }
        bytes += r.body.length - (old?.size || 0); if (!old) records++;
        if (bytes > SYNC_LIMITS.companyBytes) fail(413, 'The sync storage of this business is full. Contact support.');
        run('INSERT INTO sync_records VALUES(?,?,?,?,?) ON CONFLICT(company_id,key) DO UPDATE SET stamp=excluded.stamp,seq=excluded.seq,body=excluded.body', id, r.k, r.s, ++seq, r.body);
      }
      run('UPDATE sync_companies SET seq=?,bytes=?,records=?,updated=?,schema=MAX(schema,?) WHERE id=?', seq, bytes, records, now(), schema, id);
      run('UPDATE sync_members SET pushed=?,rejected=rejected+? WHERE id=?', now(), rejected.length, b.member);
      return { rejected, now: now() };
    })];
  }
  fail(404, 'Not found.');
}

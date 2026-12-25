// Operational tables shared by the customer API and the admin panel: support
// tickets, announcements, promo codes, the payment ledger, account notes and
// remotely managed app settings. Everything here is additive, so an existing
// entitlements database upgrades in place the first time either server starts.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { addColumns, eraseSync } from './sync.mjs';
import { eraseShops } from './shops.mjs';
import { erasePortal } from './portal.mjs';

const DAY = 86400000;
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export const APP_SETTINGS = Object.freeze({
  supportEmail: '', supportPhone: '', privacyUrl: '', termsUrl: '',
  minAndroidVersion: '', latestAndroidVersion: '', androidDownloadUrl: '',
  minWindowsVersion: '', latestWindowsVersion: '', windowsDownloadUrl: '',
  maintenance: 'off', maintenanceMessage: '', registrations: 'on',
  trialPlan: 'off', trialDays: '0',
});
export const TICKET_CATEGORIES = Object.freeze(['billing', 'subscription', 'bug', 'how_to', 'feature', 'other']);
export const TICKET_STATUSES = Object.freeze(['open', 'waiting', 'resolved']);
export const TICKET_PRIORITIES = Object.freeze(['low', 'normal', 'high', 'urgent']);

export function initPlatformSchema(db) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS announcements(id TEXT PRIMARY KEY,title TEXT NOT NULL,body TEXT NOT NULL,level TEXT NOT NULL CHECK(level IN ('info','warning','critical')),platform TEXT NOT NULL CHECK(platform IN ('all','android','windows')),audience TEXT NOT NULL CHECK(audience IN ('all','free','paid')),url TEXT NOT NULL DEFAULT '',starts INTEGER NOT NULL,ends INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1,created INTEGER NOT NULL,created_by TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS support_tickets(id TEXT PRIMARY KEY,number INTEGER UNIQUE NOT NULL,account_id TEXT NOT NULL REFERENCES accounts(id),subject TEXT NOT NULL,category TEXT NOT NULL,status TEXT NOT NULL,priority TEXT NOT NULL DEFAULT 'normal',assigned_to TEXT,platform TEXT NOT NULL,app_version TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,updated INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS support_tickets_status ON support_tickets(status,updated);
 CREATE INDEX IF NOT EXISTS support_tickets_account ON support_tickets(account_id,updated);
 CREATE TABLE IF NOT EXISTS support_messages(id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES support_tickets(id),author TEXT NOT NULL CHECK(author IN ('customer','staff')),author_name TEXT NOT NULL,body TEXT NOT NULL,internal INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS support_messages_ticket ON support_messages(ticket_id,created);
 CREATE TABLE IF NOT EXISTS promo_codes(id TEXT PRIMARY KEY,code TEXT UNIQUE NOT NULL,product TEXT NOT NULL,days INTEGER NOT NULL,max_uses INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0,expires INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1,note TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,created_by TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS promo_redemptions(code_id TEXT NOT NULL REFERENCES promo_codes(id),account_id TEXT NOT NULL REFERENCES accounts(id),grant_id TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(code_id,account_id));
 CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,provider TEXT NOT NULL,account_id TEXT NOT NULL,checkout_id TEXT NOT NULL,product TEXT NOT NULL,amount INTEGER NOT NULL,refunded INTEGER NOT NULL DEFAULT 0,currency TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,recorded INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS payments_created ON payments(created);
 CREATE INDEX IF NOT EXISTS payments_account ON payments(account_id,created);
 CREATE TABLE IF NOT EXISTS account_notes(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),author TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS account_notes_account ON account_notes(account_id,created);
 CREATE TABLE IF NOT EXISTS account_tags(account_id TEXT NOT NULL REFERENCES accounts(id),tag TEXT NOT NULL,PRIMARY KEY(account_id,tag));
 CREATE TABLE IF NOT EXISTS password_resets(hash TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),created INTEGER NOT NULL,expiry INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0,issued_by TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS device_versions(account_id TEXT NOT NULL,device_id TEXT NOT NULL,version TEXT NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(account_id,device_id));
 CREATE TABLE IF NOT EXISTS job_runs(name TEXT PRIMARY KEY,started INTEGER NOT NULL,finished INTEGER,ok INTEGER NOT NULL DEFAULT 0,details TEXT NOT NULL DEFAULT '');
 CREATE TRIGGER IF NOT EXISTS admin_audit_no_update BEFORE UPDATE ON admin_audit BEGIN SELECT RAISE(ABORT,'audit log is append-only'); END;
 CREATE TRIGGER IF NOT EXISTS admin_audit_no_delete BEFORE DELETE ON admin_audit BEGIN SELECT RAISE(ABORT,'audit log is append-only'); END;
 `);
  addColumns(db, 'purchases', { canceled: 'INTEGER NOT NULL DEFAULT 0', last_attempt: 'INTEGER NOT NULL DEFAULT 0' });
  // Empty means every trade and every way of selling.
  addColumns(db, 'announcements', { trades: "TEXT NOT NULL DEFAULT ''", modes: "TEXT NOT NULL DEFAULT ''" });
}

export function appSettings(db) {
  const out = { ...APP_SETTINGS };
  for (const row of db.prepare('SELECT key,value FROM app_settings').all()) if (Object.hasOwn(out, row.key)) out[row.key] = row.value;
  return out;
}

export const versionPattern = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** Negative when a is older than b. Unknown versions compare as equal. */
export function compareVersions(a, b) {
  if (!versionPattern.test(a || '') || !versionPattern.test(b || '')) return 0;
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function activeAnnouncements(db, { platform, paid, now, trade = '', mode = '' }) {
  // A shop that sells both ways gets what is meant for either.
  const fits = (list, mine) => !list || mine.some((x) => list.split(',').includes(x)), ways = mode === 'both' ? ['retail', 'wholesale'] : [mode];
  return db.prepare(`SELECT id,title,body,level,url,starts,trades,modes FROM announcements WHERE active=1 AND starts<=? AND ends>? AND platform IN ('all',?) AND audience IN ('all',?)
    ORDER BY CASE level WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,starts DESC LIMIT 100`).all(now, now, platform, paid === null ? 'all' : paid ? 'paid' : 'free')
    .filter((x) => fits(x.trades, [trade]) && fits(x.modes, ways)).slice(0, 5).map(({ trades, modes, ...x }) => x);
}

// ------------------------------------------------------------ reset codes

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
export function readableCode(length) {
  return Array.from(randomBytes(length), (b) => CODE_ALPHABET[b & 31]).join('');
}
export const normalizeCode = (value) => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Creates a one-time code for one account. Only its hash is stored. */
export function issuePasswordReset(db, accountId, issuedBy, now, hours = 24) {
  const code = readableCode(12);
  db.prepare('DELETE FROM password_resets WHERE account_id=?').run(accountId);
  db.prepare('INSERT INTO password_resets(hash,account_id,created,expiry,issued_by) VALUES(?,?,?,?,?)').run(sha256(code), accountId, now, now + hours * 3600000, issuedBy);
  return { code: code.match(/.{4}/g).join('-'), expiry: now + hours * 3600000 };
}

// ---------------------------------------------------------- payment ledger

/**
 * Records a payment taken from a signature-verified provider webhook. Refund
 * totals only ever go up, so late or repeated events cannot undo a refund.
 */
export function recordPayment(db, row, entity, now) {
  if (!entity || typeof entity.id !== 'string' || !Number.isSafeInteger(entity.amount) || entity.amount < 0) return false;
  const refunded = Number.isSafeInteger(entity.amount_refunded) ? Math.min(entity.amount, Math.max(0, entity.amount_refunded)) : 0;
  const created = Number.isFinite(entity.created_at) ? entity.created_at * 1000 : now;
  db.prepare(`INSERT INTO payments(id,provider,account_id,checkout_id,product,amount,refunded,currency,status,created,recorded) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET refunded=MAX(refunded,excluded.refunded),status=CASE WHEN MAX(refunded,excluded.refunded)>0 THEN 'refunded' ELSE excluded.status END,recorded=excluded.recorded`)
    .run(entity.id, row.provider, row.account_id, row.checkout_id, row.product, entity.amount, refunded, String(entity.currency || 'INR').slice(0, 3), refunded > 0 ? 'refunded' : String(entity.status || 'captured').slice(0, 20), created, now);
  return true;
}

// ------------------------------------------------------------ promo codes

export const PROMO_PRODUCTS = Object.freeze({ pro: 'pro_monthly', business: 'business_monthly' });

/** Gives a newly registered account the configured free trial grant, if enabled.
 *  When [deviceId] is provided, each device can receive an automatic trial at most once. */
export function grantSignupTrial(db, accountId, now, deviceId = '') {
  const s = appSettings(db);
  if (!Object.hasOwn(PROMO_PRODUCTS, s.trialPlan)) return false;
  const days = Number(s.trialDays);
  if (!Number.isInteger(days) || days < 1 || days > 365) return false;
  if (deviceId) {
    const devHash = sha256('trial:' + deviceId);
    if (db.prepare('SELECT 1 FROM trial_devices WHERE device_hash=?').get(devHash)) return false;
    db.prepare('INSERT INTO trial_devices(device_hash,first_account_id,created) VALUES(?,?,?)').run(devHash, accountId, now);
  }
  if (db.prepare('SELECT 1 FROM admin_grants WHERE account_id=? AND revoked=0 AND expiry>?').get(accountId, now)) return false;
  db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,?,?)')
    .run(randomUUID(), accountId, PROMO_PRODUCTS[s.trialPlan], now, now + days * DAY, `Auto trial (${days} days)`, 'trial');
  return true;
}

/** Redeems inside the caller's transaction. Returns an error string or null. */
export function redeemPromo(db, accountId, rawCode, now) {
  const promo = db.prepare('SELECT * FROM promo_codes WHERE code=?').get(normalizeCode(rawCode));
  if (!promo || !promo.active || promo.expires <= now) return 'This code is not valid or has expired.';
  if (db.prepare('SELECT 1 FROM promo_redemptions WHERE code_id=? AND account_id=?').get(promo.id, accountId)) return 'This code was already used on your account.';
  if (promo.used >= promo.max_uses) return 'This code has reached its usage limit.';
  const current = db.prepare('SELECT MAX(expiry) AS expiry FROM admin_grants WHERE account_id=? AND product=? AND revoked=0 AND expiry>?').get(accountId, promo.product, now).expiry;
  const grantId = randomUUID();
  db.prepare('INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,?,?)')
    .run(grantId, accountId, promo.product, now, (current ?? now) + promo.days * DAY, 'Promo code ' + promo.code, 'promo');
  db.prepare('INSERT INTO promo_redemptions VALUES(?,?,?,?)').run(promo.id, accountId, grantId, now);
  db.prepare('UPDATE promo_codes SET used=used+1 WHERE id=?').run(promo.id);
  return null;
}

// --------------------------------------------------------------- tickets

export function createTicket(db, account, { subject, category, body, platform, appVersion }, now) {
  const id = randomUUID();
  const number = (db.prepare('SELECT MAX(number) AS n FROM support_tickets').get().n ?? 1000) + 1;
  db.prepare('INSERT INTO support_tickets(id,number,account_id,subject,category,status,platform,app_version,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id, number, account.id, subject, category, 'open', platform, appVersion, now, now);
  addTicketMessage(db, id, { author: 'customer', name: account.business, body }, now);
  return { id, number };
}
export function addTicketMessage(db, ticketId, { author, name, body, internal = false }, now) {
  db.prepare('INSERT INTO support_messages VALUES(?,?,?,?,?,?,?)').run(randomUUID(), ticketId, author, name, body, internal ? 1 : 0, now);
}

// ------------------------------------------------------- account deletion

/**
 * Removes a customer's personal data. Purchase and payment rows are kept
 * without identifying details because tax law requires sales records.
 */
export function eraseAccount(db, accountId) {
  const run = (sql) => db.prepare(sql).run(accountId);
  eraseSync(db, accountId);
  eraseShops(db, accountId);
  erasePortal(db, accountId);
  for (const table of ['sessions', 'cloud_backups', 'password_resets', 'account_notes', 'account_tags', 'device_versions', 'device_checkins', 'admin_device_blocks', 'admin_account_controls']) run(`DELETE FROM ${table} WHERE account_id=?`);
  run('DELETE FROM support_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE account_id=?)');
  run('DELETE FROM support_tickets WHERE account_id=?');
  run('UPDATE admin_grants SET revoked=1 WHERE account_id=?');
  run("UPDATE admin_offline_licences SET business='Deleted account' WHERE account_id=?");
  run('DELETE FROM devices WHERE account_id=?');
  // "!" can never match a scrypt hash, so nobody can sign in to this row.
  db.prepare("UPDATE accounts SET email=?,business='Deleted account',password='!' WHERE id=?").run('deleted-' + accountId + '@deleted.invalid', accountId);
}
/**
 * Stops every future Razorpay charge before an account is erased. Throws when
 * the provider refuses, so the caller keeps the account. Returns whether a
 * Google Play plan is still running: only the customer can cancel that.
 */
export async function cancelRenewals(db, payments, accountId, now) {
  const rows = db.prepare("SELECT * FROM purchases WHERE account_id=? AND provider='razorpay' AND canceled=0 AND provider_id IS NOT NULL AND ((status='active' AND product<>'lifetime_pc') OR status='pending')").all(accountId);
  for (const row of rows) {
    try {
      await payments.cancelCheckout(row);
    } catch (e) {
      // If the subscription is already cancelled or missing externally, mark it cancelled locally.
      if (e?.status !== 404 && !/already cancel/i.test(String(e?.message || ''))) throw e;
    }
    db.prepare('UPDATE purchases SET canceled=1 WHERE checkout_id=?').run(row.checkout_id);
  }
  return !!db.prepare("SELECT 1 FROM purchases WHERE account_id=? AND provider='play' AND status='active' AND expiry>?").get(accountId, now);
}
export const isErased = (account) => account?.password === '!';

// Shared licensing schema and policy helpers. Metadata only; bill databases
// remain on customer devices. Admin policy tables are independent of payment rows.
import { initPlatformSchema } from './platform.mjs';
import { initSyncSchema } from './sync.mjs';
import { initShopSchema } from './shops.mjs';
import { initPortalSchema } from './portal.mjs';
export const DAY = 86400000;
export const DEFAULT_POLICY = Object.freeze({freeDevices:2,proDevices:2,businessDevices:5,leaseDays:7});
export const isoDay = (ms) => new Date(ms).toISOString().slice(0,10);
export function initBillingSchema(db) {
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,business TEXT NOT NULL,country TEXT NOT NULL,password TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS devices(account_id TEXT NOT NULL REFERENCES accounts(id),device_id TEXT NOT NULL,platform TEXT NOT NULL,created INTEGER NOT NULL,last_seen INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,device_id));
 CREATE TABLE IF NOT EXISTS session_keys(hash TEXT PRIMARY KEY,public_key TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,account_id TEXT NOT NULL,device_id TEXT NOT NULL,expiry INTEGER NOT NULL, FOREIGN KEY(account_id,device_id) REFERENCES devices(account_id,device_id));
 CREATE TABLE IF NOT EXISTS purchases(checkout_id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),device_id TEXT NOT NULL,product TEXT NOT NULL,provider TEXT NOT NULL,provider_id TEXT UNIQUE,url TEXT,status TEXT NOT NULL,expiry INTEGER NOT NULL DEFAULT 0,verified INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS webhooks(id TEXT PRIMARY KEY,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS cloud_backups(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),device_id TEXT NOT NULL,created INTEGER NOT NULL,bytes BLOB NOT NULL);
 CREATE INDEX IF NOT EXISTS purchases_account ON purchases(account_id); CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id,device_id);
 CREATE TABLE IF NOT EXISTS admin_policy(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_account_controls(account_id TEXT PRIMARY KEY REFERENCES accounts(id),paused INTEGER NOT NULL DEFAULT 0,device_limit INTEGER,reason TEXT NOT NULL DEFAULT '',updated INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_device_blocks(account_id TEXT NOT NULL,device_id TEXT NOT NULL,blocked INTEGER NOT NULL DEFAULT 1,reason TEXT NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(account_id,device_id),FOREIGN KEY(account_id,device_id) REFERENCES devices(account_id,device_id));
 CREATE TABLE IF NOT EXISTS admin_grants(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),product TEXT NOT NULL,created INTEGER NOT NULL,expiry INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL,issued_by TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_grants_account ON admin_grants(account_id,expiry);
 CREATE TABLE IF NOT EXISTS admin_offline_licences(id TEXT PRIMARY KEY,device_id TEXT NOT NULL,business TEXT NOT NULL,account_id TEXT REFERENCES accounts(id),created INTEGER NOT NULL,expiry INTEGER NOT NULL,retired INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL,issued_by TEXT NOT NULL,code_hash TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_offline_device ON admin_offline_licences(device_id,expiry);
 CREATE TABLE IF NOT EXISTS trial_devices(device_hash TEXT PRIMARY KEY,first_account_id TEXT,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS licence_events(id INTEGER PRIMARY KEY AUTOINCREMENT,device_hash TEXT NOT NULL,device_id TEXT NOT NULL,platform TEXT NOT NULL,app_version TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,code_hash TEXT NOT NULL DEFAULT '',server_time INTEGER NOT NULL,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS licence_events_created ON licence_events(created);
 CREATE INDEX IF NOT EXISTS licence_events_device ON licence_events(device_id,created);
 CREATE TABLE IF NOT EXISTS device_checkins(account_id TEXT NOT NULL,device_id TEXT NOT NULL,day TEXT NOT NULL,platform TEXT NOT NULL,PRIMARY KEY(account_id,device_id,day));
 CREATE INDEX IF NOT EXISTS device_checkins_day ON device_checkins(day);
 CREATE INDEX IF NOT EXISTS devices_last_seen ON devices(last_seen);
 CREATE INDEX IF NOT EXISTS purchases_status ON purchases(status,expiry,verified);
 CREATE TABLE IF NOT EXISTS admin_users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('owner','support','analyst')),password TEXT NOT NULL,totp TEXT,totp_counter INTEGER NOT NULL DEFAULT -1,active INTEGER NOT NULL DEFAULT 1,created INTEGER NOT NULL,last_login INTEGER);
 CREATE TABLE IF NOT EXISTS admin_sessions(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES admin_users(id),csrf_hash TEXT NOT NULL,created INTEGER NOT NULL,expiry INTEGER NOT NULL,last_seen INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_sessions_user ON admin_sessions(user_id);
 CREATE TABLE IF NOT EXISTS admin_email_codes(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES admin_users(id),code_hash TEXT NOT NULL,password_hash TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,sent_at INTEGER NOT NULL,sends INTEGER NOT NULL DEFAULT 1,attempts INTEGER NOT NULL DEFAULT 0,used INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS admin_email_codes_user ON admin_email_codes(user_id,created);
 CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT,actor_email TEXT NOT NULL,action TEXT NOT NULL,target_type TEXT NOT NULL,target_id TEXT NOT NULL,reason TEXT NOT NULL,details TEXT NOT NULL,at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_audit_at ON admin_audit(at);
 `);
  const insert=db.prepare('INSERT OR IGNORE INTO admin_policy(key,value) VALUES(?,?)');
  for(const [key,value] of Object.entries(DEFAULT_POLICY))insert.run(key,value);
  initPlatformSchema(db);initSyncSchema(db);initShopSchema(db);initPortalSchema(db);
}
export function policy(db){const out={...DEFAULT_POLICY};for(const r of db.prepare('SELECT key,value FROM admin_policy').all())if(Object.hasOwn(out,r.key))out[r.key]=r.value;return out;}
export const control=(db,accountId)=>db.prepare('SELECT paused,device_limit,reason FROM admin_account_controls WHERE account_id=?').get(accountId);
export const paused=(db,accountId)=>control(db,accountId)?.paused===1;
export const blocked=(db,accountId,deviceId)=>db.prepare('SELECT blocked FROM admin_device_blocks WHERE account_id=? AND device_id=?').get(accountId,deviceId)?.blocked===1;
export const deviceLimit=(db,accountId,tier)=>control(db,accountId)?.device_limit??policy(db)[tier==='business'?'businessDevices':tier==='pro'?'proDevices':'freeDevices'];
export function noteCheckin(db,accountId,deviceId,platform,now){db.prepare('INSERT OR IGNORE INTO device_checkins(account_id,device_id,day,platform) VALUES(?,?,?,?)').run(accountId,deviceId,isoDay(now),platform);}
export function adminGrant(db,accountId,now){return db.prepare("SELECT id AS checkout_id,product,expiry,? AS verified,'admin_grant' AS provider FROM admin_grants WHERE account_id=? AND revoked=0 AND expiry>? ORDER BY CASE WHEN product LIKE 'business_%' THEN 1 ELSE 0 END DESC,expiry DESC LIMIT 1").get(now,accountId,now);}

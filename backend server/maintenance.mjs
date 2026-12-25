// Background upkeep: re-checks subscriptions with the payment provider, takes
// verified database backups and removes expired rows. The billing server runs
// it on a timer; the admin panel can start the same jobs by hand.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

const DAY = 86400000, HOUR = 3600000;
export const BACKUP_PATTERN = /^entitlements-\d{8}-\d{6}\.sqlite$/;

/** Applies a provider answer to one purchase. Throws only on provider outage. */
export async function refreshPurchase(db, payments, row, now) {
  if (!row.provider_id) return 'skipped';
  const save = (status, expiry, canceled = false) => db.prepare('UPDATE purchases SET status=?,expiry=?,verified=?,last_attempt=?,canceled=CASE WHEN ? THEN 1 ELSE canceled END WHERE checkout_id=?').run(status, expiry, now(), now(), canceled ? 1 : 0, row.checkout_id);
  try {
    const result = row.provider === 'play'
      ? await payments.verifyPlay(row.provider_id, row.account_id, row.product)
      : await payments.verifyCheckout(row);
    let status = result.active ? 'active' : (result.pending ?? row.status === 'pending') ? 'pending' : 'inactive';
    // If a verified webhook already recorded a full refund for this subscription's latest payment,
    // do not re-grant active access from a stale subscription object.
    if (status === 'active' && row.provider === 'razorpay' && row.product !== 'lifetime_pc') {
      const lastPay = db.prepare('SELECT amount,refunded,status FROM payments WHERE checkout_id=? ORDER BY created DESC,rowid DESC LIMIT 1').get(row.checkout_id);
      if (lastPay && (lastPay.status === 'refunded' || (lastPay.amount > 0 && lastPay.refunded >= lastPay.amount))) status = 'inactive';
    }
    save(status, result.expiry || 0, Boolean(result.canceled));
    return status;
  } catch (e) {
    if (e.status !== 404 && e.status !== 403) {
      // Mark attempt time without touching `verified`, so persistently failing rows cannot starve others
      // and offline lease deadlines are never extended by errors.
      db.prepare('UPDATE purchases SET last_attempt=? WHERE checkout_id=?').run(now(), row.checkout_id);
      throw e;
    }
    save('inactive', 0);
    return 'inactive';
  }
}

export function listBackups(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => BACKUP_PATTERN.test(f)).sort().reverse().map((name) => {
    const info = statSync(join(dir, name));
    return { name, size: info.size, created: info.mtimeMs };
  });
}

/** A consistent copy taken while the servers keep running, checked before it counts. */
export function backupDatabase(db, dir, now = Date.now(), keep = 14) {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const name = `entitlements-${stamp}.sqlite`, target = resolve(dir, name), partial = `${target}.${process.pid}.${randomUUID()}.partial`;
  if (existsSync(target)) throw new Error('A backup was already taken this second.');
  rmSync(partial, { force: true });
  try {
    db.prepare('VACUUM INTO ?').run(partial);
    try { chmodSync(partial, 0o600); } catch { /* Windows ACLs handle permissions */ }
    const copy = new DatabaseSync(partial, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
      if (check !== 'ok') throw new Error('Backup failed its integrity check.');
    } finally { copy.close(); }
    renameSync(partial, target);
    try { chmodSync(target, 0o600); } catch { /* Windows ACLs handle permissions */ }
  } finally { rmSync(partial, { force: true }); }
  for (const old of listBackups(dir).slice(keep)) rmSync(join(dir, old.name), { force: true });
  return { name, size: statSync(target).size };
}

/** Runs VACUUM INTO + integrity check inside a worker thread so HTTP stays responsive. */
export function backupDatabaseAsync(dbPath, dir, now = Date.now(), keep = 14) {
  const code = `
    import { workerData, parentPort } from 'node:worker_threads';
    import { DatabaseSync } from 'node:sqlite';
    import { backupDatabase } from ${JSON.stringify(new URL('./maintenance.mjs', import.meta.url).href)};
    const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
    try { parentPort.postMessage({ ok: true, result: backupDatabase(db, workerData.dir, workerData.now, workerData.keep) }); }
    catch (e) { parentPort.postMessage({ ok: false, error: String(e?.message || e) }); }
    finally { db.close(); }
  `;
  return new Promise((resolveP, rejectP) => {
    let outcome = null;
    const worker = new Worker(code, { eval: true, workerData: { dbPath: resolve(dbPath), dir, now, keep } });
    worker.once('message', (msg) => { outcome = msg; });
    worker.once('error', (err) => { outcome = { ok: false, error: String(err?.message || err) }; });
    worker.once('exit', (exitCode) => {
      if (outcome?.ok) resolveP(outcome.result);
      else rejectP(new Error(outcome?.error || ('Backup worker exited with code ' + exitCode)));
    });
  });
}

/**
 * Opens the newest backup the way a restore would and compares it with the
 * running database. A backup nobody has tried is only a hope.
 */
export function drill(db, dir, now = Date.now()) {
  const newest = listBackups(dir)[0];
  if (!newest) throw new Error('There is no backup to try.');
  const copy = new DatabaseSync(join(dir, newest.name), { readOnly: true });
  try {
    if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error(newest.name + ' is damaged.');
    if (copy.prepare('PRAGMA foreign_key_check').all().length) throw new Error(newest.name + ' has records without their owner.');
    const out = { hours: Math.round((now - newest.created) / HOUR) };
    for (const table of ['accounts', 'devices', 'purchases', 'payments', 'sync_records', 'cloud_backups']) {
      const count = (x) => x.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, saved = count(copy), live = count(db);
      if (live > 20 && saved < live / 2) throw new Error(`${newest.name} has only ${saved} of ${live} ${table}.`);
      out[table] = saved;
    }
    return out;
  } finally { copy.close(); }
}

export function cleanup(db, now) {
  const run = (sql, ...args) => Number(db.prepare(sql).run(...args).changes);
  run('DELETE FROM session_keys WHERE hash NOT IN (SELECT hash FROM sessions WHERE expiry>?)', now);
  return {
    sessions: run('DELETE FROM sessions WHERE expiry<=?', now),
    adminSessions: run('DELETE FROM admin_sessions WHERE expiry<=?', now),
    webhooks: run('DELETE FROM webhooks WHERE created<?', now - 90 * DAY),
    checkins: run('DELETE FROM device_checkins WHERE day<?', new Date(now - 400 * DAY).toISOString().slice(0, 10)),
    problems: run('DELETE FROM app_problems WHERE last<?', now - 180 * DAY),
    access: run('DELETE FROM admin_access WHERE at<?', now - 400 * DAY),
    answers: run('DELETE FROM portal_inbox WHERE (done=1 AND updated<?) OR created<?', now - 60 * DAY, now - 180 * DAY),
    pages: run('DELETE FROM portal_pages WHERE expires<?', now - 30 * DAY),
    resets: run('DELETE FROM password_resets WHERE expiry<=? OR used=1', now),
    licenceEvents: run('DELETE FROM licence_events WHERE created<?', now - 180 * DAY),
    abandoned: run("UPDATE purchases SET status='inactive' WHERE status='pending' AND created<? AND verified>?", now - 30 * DAY, now - 2 * DAY),
  };
}

/** Re-verifies live and pending purchases before their signed lease can lapse. */
export async function reconcile(db, payments, now, { limit = 200, olderThan = 12 * HOUR } = {}) {
  const rows = db.prepare(`SELECT * FROM purchases WHERE provider_id IS NOT NULL AND verified<? AND (status='pending' OR (status='active' AND expiry>?)) ORDER BY last_attempt ASC, verified ASC LIMIT ?`)
    .all(now() - olderThan, now() - 30 * DAY, limit);
  const out = { checked: 0, active: 0, pending: 0, inactive: 0, failed: 0 };
  let streak = 0;
  for (const row of rows) {
    try {
      const status = await refreshPurchase(db, payments, row, now);
      out.checked++; out[status]++; streak = 0;
    } catch (e) {
      out.failed++;
      // Only break on provider outages (5xx / network errors); 4xx row errors must not starve other subscriptions.
      if (!e?.status || e.status >= 500) {
        if (++streak >= 5) break;
      }
    }
  }
  return out;
}

export async function runJob(db, name, now, job) {
  db.prepare('INSERT INTO job_runs(name,started) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET started=excluded.started').run(name, now());
  const finish = (ok, details) => db.prepare('UPDATE job_runs SET finished=?,ok=?,details=? WHERE name=?').run(now(), ok ? 1 : 0, JSON.stringify(details).slice(0, 1000), name);
  try {
    const details = await job();
    finish(!details?.failed, details ?? {});
    return { ok: !details?.failed, details };
  } catch (e) {
    finish(false, { error: String(e?.message || e).slice(0, 300) });
    return { ok: false, error: String(e?.message || e) };
  }
}

export function startMaintenance({ db, dbPath = null, payments, backupDir, now = Date.now, keep = 14, log = () => {} }) {
  let running = false, stopped = false;
  const due = (name, every) => {
    const last = db.prepare('SELECT started FROM job_runs WHERE name=?').get(name)?.started ?? 0;
    return now() - last >= every;
  };
  const runBackup = () => dbPath && dbPath !== ':memory:' && existsSync(dbPath)
    ? backupDatabaseAsync(dbPath, backupDir, now(), keep)
    : backupDatabase(db, backupDir, now(), keep);
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const jobs = [
        ['cleanup', 24 * HOUR, () => cleanup(db, now())],
        ...(backupDir ? [['backup', 24 * HOUR, runBackup], ['drill', 7 * 24 * HOUR, () => drill(db, backupDir, now())]] : []),
        ['reconcile', 6 * HOUR, () => reconcile(db, payments, now)],
      ];
      for (const [name, every, job] of jobs) {
        if (stopped || !due(name, every)) continue;
        const result = await runJob(db, name, now, job);
        log(result.ok ? 'info' : 'error', 'job.' + name, result.details ?? { error: result.error });
      }
    } catch (e) { if (!stopped) log('error', 'job.scheduler', { error: String(e?.message || e) }); } finally { running = false; }
  }
  const timer = setInterval(tick, 10 * 60000), first = setTimeout(tick, 5000);
  timer.unref(); first.unref();
  return { tick, stop: () => { stopped = true; clearInterval(timer); clearTimeout(first); } };
}

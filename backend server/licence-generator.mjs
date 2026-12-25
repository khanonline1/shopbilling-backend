// Local-only offline PC licence key generator.
// Double-click Open-Licence-Generator.cmd or run:
//   node "backend server/licence-generator.mjs"
//
// Bound strictly to 127.0.0.1 with a random CSRF token and strict CSP.
// Records ONLY the SHA-256 hash of issued keys in entitlements.sqlite so they
// appear in the Admin panel and can be retired later.
import http from 'node:http';
import { createHash, createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { initBillingSchema } from './admin-policy.mjs';

const DAY = 86400000;
const DEVICE_RE = /^[A-Za-z0-9_-]{16,80}$/;
const hash = (s) => createHash('sha256').update(s).digest('hex');
const root = dirname(fileURLToPath(import.meta.url));

/** Generates a signed v2 offline PC licence key and optionally records its hash in SQLite. */
export function generateOfflineLicence({
  privateKey,
  deviceId,
  business,
  days,
  reason = 'Issued via local generator',
  dbPath = null,
  record = false,
  replaceExisting = false,
  now = Date.now,
}) {
  const dev = String(deviceId || '').trim();
  const biz = String(business || '').trim();
  const why = String(reason || '').trim().slice(0, 500) || 'Issued via local generator';
  const numDays = Number(days);
  if (!DEVICE_RE.test(dev)) throw new Error('Device ID must be 16–80 characters (letters, numbers, _ or -).');
  if (!biz || biz.length > 120) throw new Error('Enter a business name (1–120 characters).');
  if (!Number.isInteger(numDays) || numDays < 1 || numDays > 3650) throw new Error('Days must be a whole number from 1 to 3650.');
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 signing key is required.');

  const t = now();
  const end = t + numDays * DAY;
  const payload = Buffer.from(JSON.stringify({
    v: 2,
    b: biz,
    d: dev,
    p: 'pro',
    product: 'offline_pc',
    iat: new Date(t).toISOString(),
    e: new Date(end).toISOString(),
    paidUntil: new Date(end).toISOString(),
  }));
  const code = payload.toString('base64url') + '.' + sign(null, payload, privateKey).toString('base64url');
  const codeHash = hash(code);
  let recorded = false;
  let id = randomUUID();

  if (record && dbPath) {
    if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      initBillingSchema(db);
      if (db.prepare("SELECT 1 FROM devices WHERE device_id=? AND platform<>'windows'").get(dev)) {
        throw new Error('This Device ID belongs to a non-Windows device. Offline licences are for Windows PCs only.');
      }
      if (db.prepare('SELECT 1 FROM admin_device_blocks WHERE device_id=? AND blocked=1').get(dev)) {
        throw new Error('This Device ID is blocked in Admin.');
      }
      const existing = db.prepare('SELECT id,expiry FROM admin_offline_licences WHERE device_id=? AND retired=0 AND expiry>?').get(dev, t);
      if (existing && !replaceExisting) {
        throw new Error(`An active offline licence already exists for this PC (valid until ${new Date(existing.expiry).toISOString().slice(0, 10)}). Tick "Replace existing" to retire it first.`);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (existing && replaceExisting) {
          db.prepare('UPDATE admin_offline_licences SET retired=1 WHERE device_id=? AND retired=0').run(dev);
          db.prepare('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)')
            .run('local-cli', 'local-generator', 'offline.retire', 'offline', existing.id, 'Replaced via local generator', JSON.stringify({ deviceId: dev }), t);
        }
        db.prepare('INSERT INTO admin_offline_licences(id,device_id,business,account_id,created,expiry,reason,issued_by,code_hash) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(id, dev, biz, null, t, end, why, 'local-generator', codeHash);
        db.prepare('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)')
          .run('local-cli', 'local-generator', 'offline.issue', 'offline', id, why, JSON.stringify({ deviceId: dev, days: numDays }), t);
        db.exec('COMMIT');
        recorded = true;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } finally {
      db.close();
    }
  }

  return { id, code, codeHash, deviceId: dev, business: biz, days: numDays, issuedAt: t, expiry: end, recorded };
}

function readRecent(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_offline_licences'").get();
    if (!has) return [];
    return db.prepare('SELECT id,device_id,business,created,expiry,retired,reason,issued_by FROM admin_offline_licences ORDER BY created DESC LIMIT 15').all();
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function pageHtml(nonce, csrf, hasDb, keySource) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shop Billing — Offline Licence Generator</title>
<style nonce="${nonce}">
  :root { color-scheme: light; --bg:#f5f6f8; --card:#fff; --ink:#14181f; --muted:#5c6675; --line:#dde2e8; --accent:#0b6bcb; --accent-ink:#fff; --good:#0a6e3f; --bad:#b42318; --soft:#eef4fb; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--ink); padding:24px 16px 48px; }
  .wrap { max-width:760px; margin:0 auto; display:grid; gap:16px; }
  header h1 { margin:0 0 4px; font-size:22px; }
  header p { margin:0; color:var(--muted); font-size:13px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px; box-shadow:0 1px 2px rgba(0,0,0,.04); }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  .wide { grid-column:1 / -1; }
  label { display:grid; gap:5px; font-weight:600; font-size:13px; }
  input[type=text], input[type=number] { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:8px; font:inherit; font-weight:400; }
  input:focus { outline:2px solid var(--accent); outline-offset:0; border-color:var(--accent); }
  .hint { color:var(--muted); font-weight:400; font-size:12px; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; }
  .chip { padding:6px 12px; border:1px solid var(--line); border-radius:999px; background:#fff; cursor:pointer; font:inherit; font-size:12px; font-weight:600; }
  .chip.on { background:var(--soft); border-color:var(--accent); color:var(--accent); }
  .check { display:flex; align-items:center; gap:8px; font-weight:400; font-size:13px; cursor:pointer; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
  button.primary { background:var(--accent); color:var(--accent-ink); border:0; border-radius:8px; padding:10px 18px; font:inherit; font-weight:600; cursor:pointer; }
  button.secondary { background:#fff; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:9px 14px; font:inherit; font-weight:600; cursor:pointer; }
  button:disabled { opacity:.55; cursor:not-allowed; }
  .err { color:var(--bad); background:#fef3f2; border:1px solid #fecdca; border-radius:8px; padding:10px 12px; font-size:13px; }
  .ok { color:var(--good); font-weight:600; font-size:13px; }
  textarea.key { width:100%; min-height:92px; padding:10px 12px; font:12px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace; border:1px solid var(--line); border-radius:8px; background:#fafbfc; word-break:break-all; resize:vertical; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  .mono { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:11.5px; word-break:break-all; }
  .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; background:#e8f5ee; color:var(--good); }
  .pill.off { background:#f2f4f7; color:var(--muted); }
  @media (max-width:600px) { .grid { grid-template-columns:1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Offline PC Licence Generator</h1>
    <p>Local only (127.0.0.1) &middot; Signing key: <span class="mono">${keySource.replace(/[<>&"]/g, '')}</span></p>
  </header>

  <form class="card" id="f">
    <div class="grid">
      <label class="wide">
        Customer PC Device ID
        <input type="text" name="deviceId" placeholder="Paste the Device ID from Plans → Activate offline licence" required minlength="16" maxlength="80" autocomplete="off">
        <span class="hint">16–80 characters (letters, numbers, dash, underscore). Key works only on this PC.</span>
      </label>
      <label class="wide">
        Business name
        <input type="text" name="business" placeholder="e.g. Sharma Medical Store" required maxlength="120">
      </label>
      <div class="wide">
        <div style="font-weight:600;font-size:13px;margin-bottom:6px">Validity</div>
        <div class="chips" id="presets">
          <button type="button" class="chip" data-days="7">7 days (Demo)</button>
          <button type="button" class="chip" data-days="14">14 days</button>
          <button type="button" class="chip" data-days="30">30 days</button>
          <button type="button" class="chip" data-days="90">90 days</button>
          <button type="button" class="chip on" data-days="365">1 year</button>
          <button type="button" class="chip" data-days="730">2 years</button>
        </div>
      </div>
      <label>
        Days
        <input type="number" name="days" value="365" min="1" max="3650" required>
        <span class="hint" id="endPreview"></span>
      </label>
      <label>
        Note / Reason
        <input type="text" name="reason" value="Issued via local generator" maxlength="500">
      </label>
      <label class="check wide">
        <input type="checkbox" name="record" ${hasDb ? 'checked' : 'disabled'}>
        <span>Save hash in Admin database (lets you view &amp; retire this key from Admin)</span>
      </label>
      <label class="check wide">
        <input type="checkbox" name="replaceExisting">
        <span>Replace any existing active licence for this Device ID (marks the old one retired)</span>
      </label>
      <div class="wide err" id="err" hidden></div>
      <div class="wide actions">
        <button type="submit" class="primary" id="submit">Generate Licence Key</button>
      </div>
    </div>
  </form>

  <section class="card" id="result" hidden>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
      <strong style="font-size:15px">Licence Key Ready</strong>
      <span class="ok" id="meta"></span>
    </div>
    <textarea class="key" id="keyOut" readonly></textarea>
    <div class="actions" style="margin-top:12px">
      <button type="button" class="primary" id="copyKey">Copy Key</button>
      <button type="button" class="secondary" id="copyWa">Copy WhatsApp Message</button>
      <button type="button" class="secondary" id="dlFile">Download .lic file</button>
      <span class="hint" id="copied"></span>
    </div>
    <p class="hint" style="margin:10px 0 0">SHA-256 fingerprint: <span class="mono" id="fp"></span>. The key is shown only now and is never saved in plain text.</p>
  </section>

  <section class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <strong style="font-size:14px">Recent Offline Licences (from Admin DB)</strong>
      <button type="button" class="secondary" id="refresh">Refresh</button>
    </div>
    <div id="recent" class="hint">Loading…</div>
  </section>
</div>
<script nonce="${nonce}">
  const CSRF = ${JSON.stringify(csrf)};
  const f = document.getElementById('f');
  const err = document.getElementById('err');
  const result = document.getElementById('result');
  const keyOut = document.getElementById('keyOut');
  const copied = document.getElementById('copied');
  let last = null;

  function updatePreview() {
    const d = parseInt(f.days.value, 10);
    const el = document.getElementById('endPreview');
    if (d >= 1 && d <= 3650) {
      const end = new Date(Date.now() + d * 86400000);
      el.textContent = 'Valid until ' + end.toLocaleDateString(undefined, { day:'2-digit', month:'short', year:'numeric' });
    } else el.textContent = '';
    document.querySelectorAll('#presets .chip').forEach((c) => c.classList.toggle('on', Number(c.dataset.days) === d));
  }
  document.querySelectorAll('#presets .chip').forEach((b) => {
    b.onclick = () => { f.days.value = b.dataset.days; updatePreview(); };
  });
  f.days.oninput = updatePreview;
  updatePreview();

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  async function loadRecent() {
    try {
      const r = await fetch('/api/recent');
      const d = await r.json();
      const box = document.getElementById('recent');
      if (!d.rows.length) { box.textContent = 'No offline licences recorded yet.'; return; }
      const now = Date.now();
      box.innerHTML = '<table><thead><tr><th>Business</th><th>Device ID</th><th>Valid until</th><th>Status</th></tr></thead><tbody>' +
        d.rows.map((x) => {
          const st = x.retired ? ['Retired', 'off'] : (x.expiry <= now ? ['Expired', 'off'] : ['Valid', '']);
          return '<tr><td><b>' + esc(x.business) + '</b><br><span class="hint">' + esc(x.reason) + '</span></td>' +
            '<td class="mono">' + esc(x.device_id) + '</td>' +
            '<td>' + esc(new Date(x.expiry).toLocaleDateString(undefined, { day:'2-digit', month:'short', year:'numeric' })) + '</td>' +
            '<td><span class="pill ' + st[1] + '">' + st[0] + '</span></td></tr>';
        }).join('') + '</tbody></table>';
    } catch { document.getElementById('recent').textContent = 'Could not load list.'; }
  }
  document.getElementById('refresh').onclick = loadRecent;
  loadRecent();

  f.onsubmit = async (e) => {
    e.preventDefault();
    err.hidden = true;
    copied.textContent = '';
    const btn = document.getElementById('submit');
    btn.disabled = true;
    try {
      const r = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF },
        body: JSON.stringify({
          deviceId: f.deviceId.value.trim(),
          business: f.business.value.trim(),
          days: Number(f.days.value),
          reason: f.reason.value.trim(),
          record: f.record.checked,
          replaceExisting: f.replaceExisting.checked,
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Could not generate key.');
      last = data;
      keyOut.value = data.code;
      document.getElementById('fp').textContent = data.codeHash.slice(0, 16) + '…';
      document.getElementById('meta').textContent = data.recorded ? 'Saved to Admin DB' : 'Key only (not saved to DB)';
      result.hidden = false;
      loadRecent();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  };

  async function copy(text, msg) {
    try { await navigator.clipboard.writeText(text); copied.textContent = msg; }
    catch { keyOut.select(); copied.textContent = 'Press Ctrl+C to copy.'; }
  }
  document.getElementById('copyKey').onclick = () => last && copy(last.code, 'Key copied!');
  document.getElementById('copyWa').onclick = () => {
    if (!last) return;
    const until = new Date(last.expiry).toLocaleDateString(undefined, { day:'2-digit', month:'short', year:'numeric' });
    const msg = 'Hello ' + last.business + ',\\n\\nHere is your Shop Billing PC licence key (valid until ' + until + '):\\n\\n' + last.code + '\\n\\nHow to activate:\\n1. Open Shop Billing PC\\n2. Go to Plans & subscription\\n3. Click Activate offline licence and paste the key above\\n\\nThank you!';
    copy(msg, 'WhatsApp message copied!');
  };
  document.getElementById('dlFile').onclick = () => {
    if (!last) return;
    const safe = last.business.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'licence';
    const blob = new Blob([last.code + '\\n'], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ShopBilling-' + safe + '.lic';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
</script>
</body>
</html>`;
}

export function createGeneratorServer({ privateKey, dbPath, keySource = 'data/signing-key.pem' }) {
  const csrf = randomBytes(24).toString('base64url');
  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '';
    if (!/^127\.0\.0\.1(?::\d{1,5})?$/.test(host)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Local access only.');
    }
    const origin = `http://${host}`;
    const url = new URL(req.url || '/', origin);
    const json = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };

    if (req.method === 'GET' && url.pathname === '/') {
      const nonce = randomBytes(16).toString('base64');
      const html = pageHtml(nonce, csrf, !!dbPath, keySource);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/api/recent') {
      return json(200, { rows: readRecent(dbPath) });
    }
    if (req.method === 'POST' && url.pathname === '/api/generate') {
      if (req.headers.origin !== origin || req.headers['x-csrf-token'] !== csrf) {
        return json(403, { error: 'Invalid request origin or token. Reload the page.' });
      }
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 8192) return json(413, { error: 'Request too large.' });
        chunks.push(c);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { error: 'Invalid JSON.' }); }
      try {
        const out = generateOfflineLicence({
          privateKey,
          deviceId: body.deviceId,
          business: body.business,
          days: body.days,
          reason: body.reason,
          dbPath,
          record: body.record === true,
          replaceExisting: body.replaceExisting === true,
        });
        return json(200, out);
      } catch (e) {
        return json(400, { error: e.message || 'Could not generate licence.' });
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keyPath = resolve(root, process.env.SIGNING_KEY_PATH || 'data/signing-key.pem');
  const dbPath = resolve(root, process.env.DATABASE_PATH || 'data/entitlements.sqlite');
  if (!existsSync(keyPath)) {
    console.error('Signing key not found at: ' + keyPath);
    console.error('Start the local server once or set SIGNING_KEY_PATH to your Ed25519 signing-key.pem.');
    process.exit(1);
  }
  const privateKey = createPrivateKey(readFileSync(keyPath));
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    console.error('Signing key must be Ed25519.');
    process.exit(1);
  }
  const server = createGeneratorServer({ privateKey, dbPath, keySource: keyPath });
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    console.log('Offline Licence Generator running at ' + url);
    console.log('Close this window (or press Ctrl+C) when finished.');
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/d', '/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    }
  });
}

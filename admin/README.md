# ShopBilling — Owner Administration

Private administration for the ShopBilling Android and Windows licensing backend. This folder is a separate web application (no customer invoice database or UI code is embedded). It uses Node.js 24+ and its built-in SQLite module; no npm packages or paid analytics dependency.

## Preview without production credentials

1. Keep the admin and backend server folders next to each other.
2. Double-click **Start-Demo.cmd** (or run `node start.mjs --demo` from this folder).
3. Open http://127.0.0.1:8788 in your browser.
4. Sign in using the demo email and randomly generated password displayed in the command window. The emailed sign-in code is printed in the same window. The demo uses in-memory synthetic data, an ephemeral signing key, and a mock payment provider. Nothing is written to the real licensing database. Close the command window when finished.

## Real owner setup

Use the existing **backend server** installation and signing key; do not generate a replacement if existing customers already use that public key. The ZIP deliberately excludes signing keys, provider credentials, databases and administrator credentials.

1. Stop the existing billing licensing process. Back up the actual SQLite database, including any WAL state (use a proper SQLite backup or stop processes cleanly), signing key and private configuration. Overlay the updated backend server code from this package without overwriting the existing data directory or .env.
2. Keep this admin folder as a sibling of backend server. Ensure Node.js 24 or newer is installed.
3. If using a different machine or deployment layout, set DATABASE_PATH and SIGNING_KEY_PATH to the actual paths used by the billing server. ADMIN_DB_PATH optionally overrides the admin database path; it must point to that **same** SQLite database. The admin server loads the billing server's .env if present.
4. Set up email (below), then double-click **Initialize-Owner.cmd** and enter your own email, name and password (at least 14 characters). Use an inbox you can open: sign-in codes go there. There is no default real administrator.
5. Restart the updated billing backend normally (port 8787, or your existing configuration).
6. Double-click **Start-Admin-Panel.cmd** and open http://127.0.0.1:8788. Sign in with email and password, then enter the 6 digit code emailed to you.

The admin schema is created automatically and additively. Admin authentication uses its own random 32-byte encryption key in admin/data/auth-key.bin (or ADMIN_AUTH_KEY_PATH). Back it up privately along with the database. Do not share it. On Windows, restrict filesystem access to the service/owner account; on Linux use private file permissions. It protects stored sign-in codes. Do not delete it. There is no default master password. Recovery works only from the server console (Reset-Administrator.cmd).

## Email two-factor sign-in (required)

Every administrator, in every role, needs their password and then a code sent to their email. There is no way to switch this off. Without working email settings nobody can sign in.

1. Copy `backend server/.env.example` to `backend server/.env` and fill in SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_FROM.
2. From the admin folder run `node send-test-email.mjs you@example.com` and check the message arrives.
3. Restart the admin panel.

A code works once, lasts 10 minutes and allows 5 tries. It can be resent twice, 30 seconds apart, and one account gets at most 6 code emails in 15 minutes. A newer sign-in or a password change cancels older codes. The code is stored only as a keyed hash.

The second factor is only as safe as the mailbox: protect each administrator's email account with its own two-step verification.

## What the panel does

- **Overview**: list of things that need attention, key numbers, sign-ups, plans, platforms and app versions.
- **Businesses**: search, filters, tags, bulk actions; one page per business with devices, purchases, payments, notes, support requests, access grants, plan extension, password reset codes, access limits, pause and erase.
- **Trades and tools**: how many shops of each trade, how they sell and which tools they use.
- **Tools in plans**: which tools are free and which need Pro or Business. Shops that use a tool can keep it.
- **Tax and law**: GST rates and limits with the day they start. The apps follow without an update. Have changes confirmed by a tax adviser.
- **Recall notices**: medicine batches that every pharmacy app looks for in its stock.
- **Synced businesses**: size, devices that need an update or fell behind. **Online pages**: order pages, purchase orders, bills and web shops; stop one that was reported. The contents of both are encrypted and cannot be read here.
- **App problems**: codes the apps report when a shop allows it. **Access log**: who of the team opened which business.
- **Devices, Subscriptions, Access grants, Offline licences**: search, verify with the provider, block, revoke, issue.
- **Revenue and Payments**: money received and refunded from verified provider events. An estimate of recurring value is shown separately.
- **Support**: customer requests with assignment, priority, internal notes and replies the customer sees in the app.
- **Announcements, Promo codes, App settings**: notices in the apps (for everyone, or for some trades and ways of selling), free-access codes, support contacts, policy links, latest and minimum versions, registrations and maintenance mode.
- **System health**: database, backups, weekly restore test, background jobs, provider set-up. Run a job by hand.
- **Team and Audit**: owner, support and analyst roles, each signing in with their own email code; every change is recorded with a reason, and the database refuses to edit or delete audit rows.
- CSV export of filtered lists, dark mode, keyboard search (Ctrl K), phone layout.

The look matches the Android and PC apps: white pages, neutral grey lines, green accents and the dark green side menu. Colours are the variables at the top of `public/styles.css`. Icons are named in `public/core.js`; a new file in `public` must also be added to `staticFiles` in `server.mjs`.

Customer invoices, stock, online pages and the contents of encrypted backups are never visible here. A pause is not a payment cancellation, and an offline licence cannot be withdrawn from a PC that never connects.

If the only owner forgets the password, run **Reset-Administrator.cmd** on the server itself; the code still goes to their email. If email stops working, fix the SMTP settings in `.env` and restart.

## Deployment recommendation

Step-by-step instructions are in `DEPLOY.md` in the project root.

Run the admin and billing processes on the same machine with access to the same database. The admin server binds to 127.0.0.1 and is separate from the customer API. For example, access it through a secure SSH tunnel to your own server. Do not expose the admin server directly to the internet. If using an authorized HTTPS reverse proxy, ADMIN_PUBLIC_ORIGIN must be the exact HTTPS origin (no trailing slash); this enables Secure host-prefixed cookies. Apply network access controls, TLS, OS account isolation, backups, monitoring, provider credential permissions and a production security review before real public rollout. ADMIN_PORT changes the local port if necessary. This is a working local integration, not a deployed production service.

Payment provider analytics are meaningful only when providers are configured and customers activate online. Existing provider purchase records are shown as stored and verified state depends on recent provider verification. Estimated recurring amount is computed from current Razorpay catalogue prices, not receipts, tax, refunds, settlement or exact revenue. Lifetime licences are excluded from the recurring estimate. Google Play revenue is intentionally excluded from the estimate until financial reporting is integrated. Offline-only historical installation keys issued before this panel do not appear automatically. The activation and daily check-in history begins from available server records; the new daily history starts once the updated backend is used. Installation IDs are app-generated, not trusted physical hardware attestation. A copied device identity or a device that never connects cannot be reliably detected. A currently signed offline token may work until its expiry even if the server later blocks the device or revokes access. User billing files are not erased by these controls.

## Tests

From the project root:
```text
cd admin && npm test
cd "backend server" && npm test
```
The integration test starts the actual billing and admin HTTP services with the same temporary SQLite database. It verifies email codes, CSRF, role separation, plan caps, grants, paid pause/resume, block/unblock, provider verification, offline signature, audit, and CSV. The demo was also opened in a browser and a synthetic access control was successfully changed.

## Files

- start.mjs, config.mjs and Windows start scripts
- init-owner.mjs and interactive owner initialization scripts
- server.mjs, auth.mjs, queries.mjs
- public/ (dashboard HTML, CSS and JavaScript)
- test/ (integration test)
- sibling backend server/admin-policy.mjs and updated server.mjs (required server integration)

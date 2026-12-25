# Putting Shop Billing into production

Billing on phones and PCs works offline without any of this. The server is
needed for accounts, paid plans, cloud backups, device sync, online order pages,
web shop orders, support requests, tax changes and notices.

## 1. What only you can provide

| Needed | Used for |
|---|---|
| A Linux server and two domain names | `billing.…` (API) and `admin.…` (panel) |
| An SMTP mailbox or mail service | Administrator sign-in codes (required), address checks and daily figures for owners |
| Razorpay account: live keys, 4 plan ids, webhook secret | Windows plans |
| Google Play Console, service account JSON, Pub/Sub topic | Android plans |
| Android signing key; optional Windows code-signing certificate | App releases |
| AdMob app id and two ad unit ids (optional) | Ads on the free mobile plan |
| Privacy policy and terms on public pages | Required by Google Play and payment providers |

## 2. Server with Docker

```
cd deploy
cp .env.example .env          # fill it in; start with PAYMENT_MODE=test
mkdir -p secrets              # Google service account JSON goes here
docker compose build
```

**Signing key.** Apps trust only the public key they were built with. If
customers already have builds, copy the existing `backend server/data/signing-key.pem`
into the data volume. Only for a brand-new installation, create one:

```
docker compose run --rm billing node keys.mjs /data/signing-key.pem
```

Then start everything and create the first administrator:

```
docker compose up -d
docker compose exec -it admin sh setup-owner.sh
```

Administrator sign-in needs a code sent by email, so fill in the `SMTP_*` settings
in `.env` first and check delivery:

```
docker compose exec admin node send-test-email.mjs you@example.com
```

Without Docker, use the unit files in `deploy/systemd` with the code in
`/opt/shop-billing`, data in `/var/lib/shop-billing` (set `DATABASE_PATH`,
`SIGNING_KEY_PATH`, `ADMIN_AUTH_KEY_PATH` and `BACKUP_DIR` there), `TRUST_PROXY=1`
and a TLS proxy that replaces `X-Forwarded-For`.

## 3. Connect the providers

* Razorpay webhook: `https://<api>/webhooks/razorpay`, with your webhook secret.
  Subscribe to payment, refund, subscription and payment link events.
* Google Play real-time notifications: a Pub/Sub push subscription to
  `https://<api>/webhooks/google-play?token=<GOOGLE_RTDN_TOKEN>`.
* Buy, renew, cancel and refund every plan in sandbox mode. Check each step in
  the admin panel under Payments. Only then set `PAYMENT_MODE=live`.

## 4. Admin panel, first sign-in

App settings: support email and phone, privacy and terms links, latest and
minimum app versions, download links. Decide under **Tools in plans** which tools
need Pro or Business (everything is free until you change it), and look at **Tax and
law**: the apps use the built-in values until you publish a change. Then add your team with the smallest role
each person needs. `ADMIN_ALLOWED_IPS` keeps everyone else out.

## 5. Backups

The service checks and saves a database copy every day in `/data/backups` and
keeps the last 14. Every week it opens the newest copy the way a restore would and
compares it (Restore test). System health in the panel shows both results. **Those copies
are on the same disk.** Copy these to another place every day, encrypted:

* `/data/backups` – customer accounts and payments
* `/data/signing-key.pem` – losing it breaks every issued licence
* `/data/admin-auth-key.bin` – protects administrator sign-in codes

To restore: stop both services, replace `/data/entitlements.sqlite` with a
backup, delete `entitlements.sqlite-wal` and `-shm`, start again. Rehearse this once.

## 6. Monitoring

* `/ready` on the API returns 200 only when the database answers. Point an
  uptime monitor at it.
* Logs are one JSON object per line with a request id (`docker compose logs`).
* Lost administrator access: `node admin/reset-admin.mjs` on the server.

* Admin panel, Overview: businesses whose devices need an update, whose books and
  stock differ, or whose sync storage is almost full.

## 7. Updating an existing server

The new version adds its tables by itself; nothing has to be converted.

1. Take a backup (System health, Database backup) and copy it off the server.
2. Replace the code of **both** folders, `backend server` and `admin`, and keep the
   data folder, the keys and `.env`. The folder `backend server/portal` is new and
   needed for online pages.
3. Restart both services, then run Database backup and Restore test once.
4. Update the server **before** the apps. Older apps keep working with it. Once one
   device of a synced business has app 1.6, its other devices must be updated too:
   the server no longer lets an older app write into the newer data.

## 8. Apps

See `billing-app/RELEASE.md` (Android) and `computer/source/BUILD-PC.md` (Windows).

## 9. Before the first paying customer

- [ ] Sandbox purchase, renewal, cancellation and refund pass on both platforms
- [ ] A backup was restored on a test server
- [ ] Privacy policy covers accounts, device ids, business type and tools in use, support messages, cloud backups, online pages (encrypted), web shop orders, daily figures by e-mail and ads
- [ ] Tax values under Tax and law confirmed by a tax adviser
- [ ] Someone answers reports about online pages (Online pages, Stop)
- [ ] Ads consent message set up in AdMob if you serve the EEA, UK or Switzerland
- [ ] Promo codes are only given away, never sold, for Android customers (Google Play billing rules)
- [ ] GST invoices and tax reports checked by your accountant
- [ ] Independent security review

## Limits to know about

* One server, one SQLite database. It is not built for several servers.
* Registration does not verify the email address. It is checked with a code only
  before the daily figures are sent to it. Forgotten passwords go through support, who issue a one-time code.
* An online page can be read by everyone who has its whole link. The service cannot
  read it and cannot restore a lost link; the shop makes a new one.
* Offline licences cannot be withdrawn from a PC that never connects.

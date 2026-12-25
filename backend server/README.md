# Shop Billing monetization service

Dependency-free Node.js 24+ service backed by SQLite. It manages business accounts, registered devices, subscription status, server-signed Ed25519 offline entitlements, Google Play receipt verification, Razorpay hosted checkout and encrypted cloud snapshot transfer.

## Local evaluation on this PC

1. Run `npm run keys` in this directory **only if a key has not already been created**. Back up the existing private key securely; losing it invalidates previously issued licences. `data/signing-key.pem` and `data/*.sqlite*` must never be shipped to clients or uploaded in a source archive.
2. Copy `.env.example` to `.env` if you want to configure payment providers. Without credentials, registration, sign-in, device management and offline licence activation can be evaluated; all paid checkout actions remain disabled.
3. Double-click `Start-Local-Server.cmd` (or run `npm start`). Keep the server running. It listens on `127.0.0.1:8787` by default.
4. Open the new Windows test build, complete business setup, then More > Plans & subscription. Create a separate test business account. Use real passwords only with a trusted HTTPS deployment.
5. For the Android USB test build, connect a phone with developer USB debugging enabled, then run `adb reverse tcp:8787 tcp:8787`. Open the app and sign in with the same test account. Only the debug Android manifest permits loopback HTTP. Use HTTPS for production.

The Windows and Android test builds have the public key from this workstation and loopback server URL embedded. They will not connect to another PC's server unless you configure a public HTTPS deployment and rebuild. The old desktop package is unchanged.

### Manual offline Windows licences

Copy the device ID from Plans > Activate offline licence. To issue a licence after an authorized sale or for testing, run:

```
node issue-pc-licence.mjs <device-id> "Business name" YYYY-MM-DD
```

Paste the resulting signed code on that PC. It unlocks local Pro reports until the specified date without a server connection. For a genuinely perpetual standalone licence select an appropriately long contractual term; cloud storage is excluded. A locally issued code is not a Google Play product and cannot be redeemed on Android. The signing key remains on the server only.

### Configure and test real payment providers

- Razorpay: test mode first. Create 4 recurring plans with 1-month/1-year billing intervals: Pro INR 149 or INR 1,499; Business INR 299 or INR 2,999. Copy each provider plan ID to the matching `.env` field. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and a random webhook secret. Hosted links are created on the server, never on the client. The lifetime PC checkout uses a one-time INR 4,999 payment link. The service verifies the link amount, captured/non-refunded payments, subscription plan, paid cycle and status. Select subscription and payment link webhooks at `/webhooks/razorpay` (public HTTPS); signature is checked against raw bytes; duplicate event IDs are ignored. The client renews/reconciles provider state on account refresh. A recurring mandate is not automatically upgraded or replaced: cancel/expire first. The current plan durations are 60 monthly or 5 yearly charges, after which a new agreement is needed. Review provider requirements and limits before enabling live mode.
- Google Play: create `pro_monthly`, `pro_yearly`, `business_monthly`, `business_yearly` subscriptions with active auto-renewing base plans. Set the corresponding regional prices in Play Console; the app uses actual store prices once available. Use internal testing with Google Play licence testers. Enable the Google Play Developer API and authorize a service account for the correct Android application `com.qarehub.shopbilling`. Put the JSON credentials on the server, not the client, and set `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH`. Google Play purchase tokens, account binding, product, state and paid-through expiry are checked via subscriptions v2; client acknowledges only once verification succeeds. Test receipts are rejected when `PAYMENT_MODE=live`.
- AdMob: Android still uses Google test ads. Supply your real AdMob app ID and ad unit IDs before publishing, comply with consent and privacy requirements. PC never displays advertisements.
- No payment gateway credentials or Play Console access were supplied. No live payments have been enabled. Merchant invoice UPI QR payments are a separate flow and do not purchase app subscriptions.

### Build production clients

Use `node tool/release.mjs android` in `billing-app` and `node tool/release.mjs windows` in `computer/source`. They refuse placeholder, test and HTTP settings. See `billing-app/RELEASE.md` and `computer/source/BUILD-PC.md`.

### Current entitlements

Free: everyday sales, GST, stock, invoices, QR collection, essential reports, CSV export, local backup/restore. Pro: advanced bill/item-wise profit, sales-by-party, expense categories and ageing reports; no mobile ads; two activated devices; encrypted snapshot upload. Business: Pro plus up to five activated devices. Existing cloud snapshots remain retrievable on downgrade. Lifetime PC: one activated Windows installation, local Pro features only, periodically verified if bought online; optional offline licence manually issued. Server-signed paid leases are bounded by the paid-through time and at most seven days from last provider verification; clock floors are recorded locally. Offline limitations mean revocation cannot take effect until the client reconnects or the lease expires (manual offline codes cannot be revoked remotely). Local billing never locks after expiry.

Cloud storage accepts only password-encrypted SBK1 snapshots, maximum 20 MiB each, latest three per account. Restoring deliberately replaces the database after confirmation and a local safety backup. This is backup/restore; live sync is separate (see below). International Windows checkout and pricing require additional implementation before being sold.

### Device sync (1.2)

`sync.mjs` serves `/v1/sync/...`. Records are encrypted on the device with the owner's sync password, so the server cannot read them and a lost password cannot be reset. The server sees the business name, record sizes and times. Uploading and joining need a monthly or yearly plan (Lifetime PC does not include it); downloading keeps working after a plan ends. Limits per account: 10 businesses, 300 MB each. The data is part of the normal database backup, and account deletion erases it. The admin panel shows size and device count per business.

### Shops, plans, rules and online pages (1.6)

`shops.mjs`

- **Shop profile** (`POST /v1/shops`): after sign-in an app reports the business type, how it sells (retail, wholesale, both) and which tools are on. Nothing else. It is used for support, for notices meant for some trades and for totals in the admin panel, and it is part of the account export.
- **Tools per plan**: every tool is free until the owner moves it to Pro or Business in the admin panel. Shops that use it can keep it. The apps get the list with `/v1/app-config`. It closes the page of a tool, never saved bills or stock.
- **Tax and law** (`law_rules`): GST rates and limits with the day they start. A bill takes the rule of its own date. Until something is published the apps use their built-in values (`RULES.usual`; a test compares them with `billing-app/lib/domain/law.dart`).
- **Recall notices** for pharmacies, matched in the app with the batches in stock.
- **Problem codes** (`POST /v1/problems`): only when the owner allows it in the app. A fixed list of codes with a count; text is refused.
- **Figures of the day** (`POST /v1/mail/figures`): sent to the account's own address after it was confirmed with a code. The text passes through and is not stored.

`portal.mjs` and `portal/`

- **Online pages** (`/p/<id>#<key>`): an order page for a buyer, a purchase order for a supplier, a bill for a customer. The app encrypts them (AES-256-GCM). The key is the part after `#`, which browsers never send, so this service stores what it cannot read. Answers come back encrypted the same way.
- **Inbox** (`/v1/inbox/take`): every answer is handed to one device for ten minutes. If that device does not confirm it, another one gets it. An order is neither lost nor entered twice.
- **Web shops** (`POST /in/<id>`): Shopify, WooCommerce or an own program send orders signed with HMAC-SHA256. They are sealed at once for the shop's own key (X25519, HKDF, AES-256-GCM).
- Limits: 20, 300 or 2,000 pages by plan, 1.5 MB each, 60 MB per account, 300 answers per page and day. Pages end 90 to 180 days after their last change.
- `node demo-pages.mjs` shows the three kinds of pages with made-up data.

`sync.mjs`

- **One data format per business**: once a device with a newer format has written, older apps are refused with a clear message instead of damaging the data.
- **Stock places** (`/claim`): which device may sell from a place is decided here, one after the other, never by the later change.
- `/members` lists the devices of a business with their app version and how far behind they are.

### Operations added in 1.1

- Account: password change, one-time reset codes issued by support in the admin panel, profile change, data export and account deletion (stops Razorpay renewals first; a Google Play subscription must be cancelled by the customer).
- Promo codes, support requests, announcements, app versions and maintenance mode, all managed in the admin panel.
- `/webhooks/google-play?token=` for Play notifications; Razorpay refunds and payments are kept in a ledger.
- Background jobs: daily checked backup, weekly restore test, daily cleanup, purchase check every 6 hours.
- `/ready` for monitoring, JSON logs with request ids, per-email sign-in lockout, configuration checks at startup, clean shutdown.

### Before production launch

Follow `DEPLOY.md` in the project root. The service is for a single server. It verifies an email address only before daily figures are sent to it. Real Razorpay and Google Play accounts have not been connected: run end-to-end sandbox tests and an independent security review before charging customers.

### Tests

`npm test` exercises cryptographic verification, account/password login, checkout deduplication, unverified-payment denial, webhook signature checks, Play purchase ownership/replay protection, expiry, device management and cross-device encrypted backup access control with simulated payment providers. Flutter tests validate signed entitlement parsing/binding and the upgrade screen, alongside the existing core billing suite.

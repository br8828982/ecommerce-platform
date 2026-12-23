# E-Commerce Platform — Stage A

A real multi-vendor e-commerce platform: customer storefront, seller
dashboard, super-admin panel, inventory with atomic stock reservation,
COD orders, Razorpay adapter, returns/refunds, append-only finance ledger,
seller settlements, support tickets, coupons/banners, notifications outbox,
and SEO basics. **Stage A only** — see `docs/CHECKLIST.md` for the honest
status of every item in the master spec and `docs/ARCHITECTURE.md` for design
decisions. This is not yet the full Amazon/Flipkart-scale spec.

No demo/dummy data ships with the app. A fresh install starts empty: you
create the admin, categories, warehouses and products (or approve sellers
who do). Test fixtures exist only inside the test suite's temp database.

## Stack

Node.js 24, **zero runtime npm dependencies**, `node:sqlite` (WAL, foreign
keys on), `node:http`, scrypt password hashing, hashed session tokens in
HttpOnly SameSite cookies, CSRF tokens on cookie-authenticated mutations,
money as integer paise, parameterised SQL only, security headers, auth rate
limiting, audit log. One responsive SPA (storefront + customer + seller +
admin) styled with plain CSS (`public/styles.css`, no build step).

## Quick start

```bash
# Node 24 required. No npm install needed (zero dependencies).
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-strong-password' ADMIN_NAME='Your Name' npm run create-admin
npm start            # http://localhost:3000
npm test             # automated suite (temp DB, real HTTP)
```

Then: login as admin → Settings (store name, shipping, commission) →
Categories & brands → Inventory (create a warehouse) → Products (add your
own, set stock) — or let sellers apply at `#/sell` and approve them in
Admin → Sellers. Seller products appear publicly only after admin approval.

## Environment variables

See `.env.example`. Key ones:

| Variable | Purpose |
|---|---|
| `PORT`, `HOST` | Listen address (default 3000 / 0.0.0.0) |
| `APP_URL` | Public base URL (sitemap, password-reset links) |
| `DB_PATH` | SQLite file (default `./data/platform.db`) |
| `UPLOAD_DIR` | Product image uploads (default `./data/uploads`) |
| `COOKIE_SECURE=1` | Set behind HTTPS so session cookies are Secure |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Online payments |
| `SHIPROCKET_EMAIL`, `SHIPROCKET_PASSWORD` | Shiprocket (Stage B) |
| `SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM` | Email sending (Stage B) |
| `SMS_PROVIDER_KEY`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | SMS/WhatsApp (Stage B) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google login (Stage B) |

## Integrations — awaiting credentials

These are implemented as real adapters/boundaries but are **not operational**
until you provide credentials. The UI labels them "awaiting credentials" and
the API returns a clear `not_configured` error instead of faking success:

- **Razorpay** (UPI/cards/netbanking/wallets): create-order API, Checkout.js
  flow, signature verification, and an HMAC-verified idempotent webhook
  (`POST /api/v1/webhooks/razorpay`) are implemented and tested with a test
  secret. To go live: create a Razorpay account, set the three env vars
  above, and register the webhook URL in the Razorpay dashboard with events
  `payment.captured`, `payment.failed`, `order.paid`. COD works without it.
- **Shiprocket / Delhivery**: manual courier flow (carrier + AWB + tracking
  events) works now. Automated AWB/labels/rates need a Shiprocket account
  (Stage B wiring).
- **Email / SMS / WhatsApp**: every event writes to the notifications outbox;
  in-app notifications work now. Email/SMS/WhatsApp rows stay
  `awaiting_provider` until provider credentials + the Stage B sender are in
  place. Password-reset tokens are real (hashed, single-use, 1-hour expiry)
  but delivery needs the email provider.
- **Google login / phone OTP**: awaiting OAuth client / SMS provider.
  Email + password auth works now.

## Business rules worth knowing

- **Money** is integer paise everywhere; pricing, GST, discounts, shipping
  and commission are computed only on the server.
- **GST**: per product, `gst_bps` (1800 = 18%) and GST-inclusive flag
  (default inclusive, the Indian retail norm). Inclusive tax is shown as a
  breakup; exclusive tax is added at checkout. Invoices show the breakup.
- **Commission** resolution: seller-specific rate > category rate (inherited
  up the category tree) > global default in Settings.
- **Inventory**: stock is reserved atomically at checkout inside a
  transaction (overselling is impossible), decremented from on-hand when the
  order ships, released on cancellation, restocked on completed return.
  Every change is an append-only `inventory_movements` row.
- **Orders** store full snapshots (name, SKU, price, GST, seller, commission)
  so catalogue edits never rewrite history.
- **Ledger** is append-only (`sale`, `commission`, `seller_payable`, `tax`,
  `shipping`, `refund`, `payout`). Settlements sum unpaid seller-payable
  entries from paid orders; marking a settlement paid writes the payout entry.
- **Payments**: browser redirects never establish payment success — only
  signature verification or the HMAC webhook does. Duplicate webhooks are
  ignored by event id. Raw card data is never stored.
- **Isolation**: customers only see their own orders/addresses/tickets;
  sellers only their own products, order items, inventory and earnings.
  Covered by tests.

## API

REST JSON under `/api/v1/…`, error shape `{error:{code,message}}`,
pagination `?page&pageSize`. OpenAPI description (generated from the route
table): `GET /api/v1/openapi.json`. Health: `GET /healthz`. SEO:
`/robots.txt`, `/sitemap.xml` (from real products/categories), and
server-rendered product pages at `/product/:slug` with meta/OG/JSON-LD
linking into the SPA.

## Deployment

**Docker:** `docker compose up -d --build` (data volume persists DB +
uploads). Create the admin inside the container:
`docker compose exec platform sh -c "ADMIN_EMAIL=… ADMIN_PASSWORD=… npm run create-admin"`.

**VPS:** Node 24 + this folder + a reverse proxy for HTTPS (Caddy/Nginx).
Set `COOKIE_SECURE=1` and `APP_URL`. Run under systemd or pm2.

**Render/Railway-type hosts:** needs a persistent disk for the SQLite file
and uploads; without one, data is lost on redeploy. Build command: none.
Start command: `npm start`.

**Backups:** stop writes or use SQLite online backup, then copy the DB file
and uploads folder:
```bash
sqlite3 data/platform.db ".backup backup-$(date +%F).db"
tar czf uploads-$(date +%F).tgz data/uploads
```
Restore = put the files back and restart. Test your restore before you need it.

## Scaling path (Stage D, not done)

SQLite on one instance is correct at this scale. Before multi-instance or
high write concurrency: migrate to PostgreSQL (SQL is kept standard, ids are
UUID text), move uploads to S3-compatible storage + CDN, and split the
outbox worker out. None of that is claimed done until migrated and re-tested.

## Tests

`npm test` — 17 tests, real HTTP against a temp DB: pricing/GST/coupon/
commission units; register/login/RBAC/CSRF/session revoke; seller
apply→approve→product→admin approve→visible; guest cart merge; COD checkout
totals/snapshot/invoice; oversell prevention; cancel releases stock;
two-customer/two-seller isolation; fulfilment + COD collection; return →
refund → ledger + restock; settlement exactness + CSV; Razorpay
awaiting-credentials + webhook HMAC/idempotency; support/FAQ/banners/
newsletter/settings; password reset via outbox; upload validation; dashboard
aggregates matching API-created data.

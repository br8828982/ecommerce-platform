# E-Commerce Platform — Architecture (Stage A, 2026-12-20)

Status: living document. This platform is built in verifiable stages against
`docs/CHECKLIST.md`. Nothing is marked done there until its tests pass.
External services without credentials are implemented as real adapters and
listed as **awaiting credentials** — never presented as operational.

## 1. System architecture

Modular monolith, one deployable, strict module boundaries. Microservices
are deliberately not used at this scale: they would add network failure
modes, distributed transactions and hosting cost before there is traffic to
justify them. Modules communicate through service functions and a database
outbox, so a module (search, notifications, settlements) can be extracted
later without rewriting business logic.

```
Browser (storefront / customer account / seller / super-admin, one SPA shell,
         role-guarded routes, every control wired to the API)
   │ HTTPS, HttpOnly session cookie, CSRF token on mutations
Node 24 HTTP server (zero npm dependencies)
   ├─ auth        sessions (hashed tokens), scrypt password hashing, RBAC
   ├─ catalogue   categories (nested), brands, products, variants, images
   ├─ inventory   warehouses, stock, reservations, movements (ledger-style)
   ├─ commerce    carts, coupons, checkout, orders, order timeline
   ├─ payments    COD, Razorpay adapter, webhook verification + idempotency
   ├─ fulfilment  shipments, tracking events, returns, refunds
   ├─ sellers     applications, approval, commission, settlements
   ├─ finance     append-only ledger entries, GST/tax fields, reports (CSV)
   ├─ support     tickets, messages, FAQ
   ├─ marketing   banners/homepage sections, coupons, newsletter
   ├─ notify      outbox queue; email/SMS/WhatsApp adapters (awaiting creds)
   └─ platform    settings, audit log, health, SEO (sitemap/robots/meta)
Database: SQLite (WAL) via node:sqlite — see §2 for the Postgres path.
Worker: same codebase, drains the outbox (notifications, low-stock alerts,
abandoned-cart marking) with retry + dead-letter state in the DB.
```

Money is integer paise everywhere. Pricing, tax, discount, shipping and
commission are computed **only on the server**. Orders store full snapshots
(product name, SKU, price, GST rate, seller) so later catalogue edits never
rewrite history.

## 2. Technology decisions

| Area | Decision | Why |
|---|---|---|
| Runtime | Node.js 24, zero npm dependencies | Nothing to break in supply chain; runs on a ₹400–600/mo VPS or Render; the earlier store already proved this stack end-to-end. |
| DB (now) | SQLite WAL, foreign keys on, migrations in code | Real transactions, atomic stock reservation, single-file backup. Correct for one instance. |
| DB (scale) | PostgreSQL migration path documented in README | Needed before multi-instance / high write concurrency. SQL is kept standard; ids are text UUIDs; no SQLite-only types in business logic. Not claimed done until migrated and re-tested. |
| Frontend | Server-served SPA (vanilla JS), responsive, accessible labels | No build step to break; SEO via server-rendered meta/sitemap endpoints. A Next.js front end can consume the same API later. |
| Passwords | scrypt (Node crypto), per-user salt | Argon2id-equivalent class; no native dependency. |
| Sessions | Random token, SHA-256 hash at rest, HttpOnly SameSite cookie, device list + revoke | DB leak does not leak usable sessions. |
| Payments | Razorpay adapter (orders API + HMAC webhook, idempotent), COD built in | Cashfree adapter is a later stage; never store card data. |
| Shipping | Manual courier + Shiprocket adapter boundary | AWB/labels need a Shiprocket account. |
| Search | SQL search with filters/sort/pagination + suggestions | Postgres FTS / dedicated search only when catalogue size demands it. |

Honest limit: this is **not** Amazon-scale infrastructure. It is a real,
operable multi-vendor business platform for one instance, with the scaling
seams (outbox, module boundaries, Postgres path) in place.

## 3. Database entity design (core tables)

Identity: `users(id,email,phone,password_hash,role,status)`,
`sessions`, `password_resets`, `addresses`, `audit_log`.
Sellers: `sellers(user_id, business_name, gstin, status, commission_bps,
bank details, kyc_status)`, `seller_documents`.
Catalogue: `categories(parent_id, slug, seo…)`, `brands`, `products
(seller_id, category_id, brand_id, slug, mrp_paise, price_paise, gst_bps,
status, …)`, `product_variants(sku, barcode, attributes_json, price_paise)`,
`product_images`.
Inventory: `warehouses`, `inventory(variant_id, warehouse_id, on_hand,
reserved, reorder_level)`, `inventory_movements` (append-only),
`suppliers`, `purchase_orders` (later stage).
Commerce: `carts`, `cart_items`, `wishlists`, `wishlist_items`, `coupons`,
`orders(customer snapshot, totals, status, payment_status)`,
`order_items(snapshot fields, seller_id, commission_paise)`,
`order_events` (timeline).
Money: `payments(provider, provider_order_id, status, idempotency_key)`,
`refunds`, `ledger_entries` (append-only, typed: sale/commission/refund/
payout/shipping/tax), `settlements`, `webhook_events` (unique provider+id).
Ops: `shipments`, `shipment_events`, `returns`, `support_tickets`,
`ticket_messages`, `notifications` (outbox), `banners`, `newsletter`,
`settings` (key/value, audited), `reviews`.

All tables: primary keys, foreign keys, unique constraints on natural keys
(email, SKU, slug, webhook id), indexes on lookup/filter columns,
`created_at/updated_at`, soft-delete (`deleted_at`) where history matters.

## 4. Module dependency map

`platform` ← everything. `auth` ← sellers, commerce, support.
`catalogue` ← inventory, commerce. `inventory` ← commerce (reservation),
fulfilment. `commerce` → payments, finance (ledger), notify (outbox).
`fulfilment` → finance (refunds), notify. `sellers` → finance (settlements).
No module writes another module's tables directly except through its
service functions inside one DB transaction where atomicity matters
(checkout: reserve stock + create order + ledger + outbox, all or nothing).

## 5. API architecture

REST JSON under `/api/v1/…`, standard error shape
`{error:{code,message}}`, pagination `?page&pageSize`, filtering/sorting
whitelisted per endpoint, request validation on every mutation, CSRF token
required for cookie-authenticated mutations, rate limits on auth endpoints.
OpenAPI description served at `/api/v1/openapi.json` (generated from the
route table so it cannot drift silently). Webhooks:
`POST /api/v1/webhooks/razorpay` (HMAC verified, idempotent by event id).

## 6. Authentication & permission matrix

Roles: `customer`, `seller`, `admin` (super admin), `courier` (later stage
keeps existing courier flow), `support` (later). Ownership checks are in
addition to role checks — a seller can only ever touch rows with their own
`seller_id`; a customer only their own orders/addresses/tickets.

| Capability | Guest | Customer | Seller | Admin |
|---|---|---|---|---|
| Browse/search, guest cart | ✓ | ✓ | ✓ | ✓ |
| Checkout, own orders/returns/tickets | – | own | own | all |
| Manage products/inventory | – | – | own, approval-gated | all + approve |
| Seller application | – | apply | own profile | approve/reject/suspend |
| Orders fulfilment | – | – | own items | all |
| Coupons/banners/settings/users | – | – | – | ✓ |
| Finance/ledger/settlements | – | – | own statements | all |
| Audit log | – | – | – | ✓ |

## 7. External integrations

| Service | State |
|---|---|
| Razorpay (UPI/cards/netbanking/wallets) | Adapter implemented; **awaiting** key id/secret + webhook secret. COD works without it. |
| Cashfree | Later stage, same adapter boundary. |
| Shiprocket / Delhivery | Adapter boundary + manual courier flow works now; **awaiting** account credentials for AWB/labels/rates. |
| Email (SMTP), SMS, WhatsApp | Outbox + templates implemented; **awaiting** provider credentials. In-app notifications work now. |
| Google login, phone OTP | **Awaiting** OAuth client / SMS provider. Email+password works now. |
| S3/CDN image storage | Local upload storage now (validated, size-capped); S3 adapter later. |

## 8. Infrastructure

One container/VPS: Node process + SQLite file on persistent disk + uploads
dir. Dockerfile + docker-compose provided. HTTPS via host platform or
reverse proxy (Caddy). Backups: scheduled SQLite `.backup` copy + uploads
tarball, restore documented and tested locally. Health: `GET /healthz`.
Logs: structured JSON to stdout. CI: GitHub Actions running the test suite.

## 9. Development roadmap (stages, each test-gated)

A. Foundation + commerce core: auth/RBAC, catalogue, inventory+reservation,
   cart/checkout/COD orders, seller application+approval, seller products,
   admin dashboard (real aggregates), coupons/banners, returns/refunds,
   support tickets, ledger, notifications outbox, SEO basics, tests, Docker.
B. Razorpay live checkout (needs keys), Shiprocket (needs account),
   email/SMS/WhatsApp sending (needs providers), Google/OTP login.
C. Warehouse depth (POs, GRN, transfers, audits), bulk import/export,
   advanced marketing (flash sales, BOGO, loyalty/referral), analytics
   depth + PDF/Excel exports.
D. Postgres migration + Redis queues/cache, multi-instance, search engine,
   load/security testing, monitoring/alerting.

## 10. Security strategy

scrypt hashing; hashed session tokens; HttpOnly/SameSite cookies; CSRF
tokens; strict input validation + parameterised SQL only (no string-built
queries with user input); output escaping in UI; upload type/size validation
with random filenames; auth rate limiting + lockout counters; webhook HMAC
+ idempotency; audit log on critical admin/seller/finance actions; secrets
only via environment, never committed; no raw card data ever; seller/customer
data isolation enforced in queries and covered by tests.

## 11. Testing strategy

Node test runner, zero dependencies. Unit: pricing/GST/coupon/commission
math. Integration (real HTTP against a temp DB): register/login/RBAC
denials, seller approval flow, product approval, cart→checkout→stock
reservation, oversell prevention, order lifecycle, return→refund→ledger,
webhook idempotency (signed test payloads), data isolation between two
sellers and two customers. A stage is done only when `npm test` is green.

## 12. Deployment strategy

`npm start` on any Node 24 host with persistent disk; Docker image provided;
`.env.example` documents every variable; first admin created via
`scripts/create-admin.js` (no default credentials shipped); migrations run
automatically at boot and are recorded in `schema_migrations`; rollback =
previous image + DB backup restore (documented in README).

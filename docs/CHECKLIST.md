# Implementation checklist — honest status

Rule: `[x]` only when implemented **and** covered by a passing automated
test or a verified live check. `[~]` = adapter/boundary exists, awaiting
external credentials. `[ ]` = not built yet. Updated 2026-12-20 (Stage A
complete: `npm test` 17/17 green, live boot verified).

## Phase 1 — Architecture, DB, auth, permissions
- [x] Architecture/ERD/permission matrix/roadmap (`docs/ARCHITECTURE.md`)
- [x] Schema + migrations (core tables §3, `schema_migrations`, run at boot)
- [x] Register/login/logout, hashed sessions, device revoke, password reset token
- [x] RBAC + ownership isolation (customer/seller/admin)
- [x] Audit log, settings store, rate limiting, CSRF

## Phase 2 — Customer website, catalogue, search, cart, checkout
- [x] Dynamic homepage sections (banners, featured, best sellers, new, trending, categories, brands) admin-managed
- [x] Categories (nested)/brands/products/variants/images, product page data
- [x] Search + filters + sort + pagination + suggestions
- [x] Cart (guest + logged-in, merge on login, stock/price validation), wishlist + move-to-cart
- [x] Checkout: addresses, server-side totals/GST/shipping/coupon, COD order, guest checkout
- [x] Customer account: orders, tracking timeline, cancel, returns, addresses, tickets, invoice
- [x] Reviews (verified purchasers), newsletter signup
- [ ] Recently-viewed/personalized recommendations, product videos, bundles (later stage)

## Phase 3 — Super Admin
- [x] Dashboard from real aggregates (revenue/GMV, orders by status, customers, sellers, stock alerts, sales-by-day chart, best sellers, top categories, date range)
- [x] Product/category/brand CRUD + approval; order management + timeline
- [x] Customer management + suspend, seller approval/suspension, commission config
- [x] Coupons, banners, settings, support inbox, CSV exports (orders/ledger)
- [ ] Bulk import/export, Excel/PDF reports (Stage C)

## Phase 4 — Seller dashboard
- [x] Application + admin approval; own products/inventory/orders only
- [x] Earnings/commission/settlement statements from ledger
- [x] Store profile, KYC document submission, returns handling

## Phase 5 — Inventory & fulfilment
- [x] Warehouses, per-warehouse stock, atomic reservation, movements, low-stock
- [x] Order lifecycle states + timeline; shipments + tracking events (manual courier)
- [ ] Purchase orders/suppliers/transfers/audits (Stage C)

## Phase 6 — Payments, accounting, settlements
- [x] COD (+ collection marking); payments table; refund records; append-only ledger; settlements
- [~] Razorpay checkout + webhook — adapter implemented and HMAC/idempotency tested with a test secret, awaiting live keys
- [ ] Cashfree (Stage B/C)

## Phase 7 — Shipping, returns, support
- [x] Returns with approval + refund + restock; support tickets + FAQ
- [~] Shiprocket AWB/labels/rates — awaiting account (manual courier works)

## Phase 8 — Marketing, notifications, SEO, analytics
- [x] Coupons, banners, in-app notifications + outbox (retry/dead-letter/awaiting-provider)
- [~] Email/SMS/WhatsApp sending — awaiting providers
- [x] Sitemap/robots/meta/OG/JSON-LD (server-rendered product pages); sales reports CSV
- [ ] Flash sales/BOGO/loyalty/referral, PDF/Excel (Stage C)

## Phase 9 — Security & testing
- [x] Automated suite green (17 tests: unit + integration + isolation + webhook idempotency)
- [x] Security headers, upload validation, secrets hygiene (env-only, no default credentials)

## Phase 10 — Deployment
- [x] Dockerfile/compose, .env.example, README, backup/restore docs, CI workflow
- [ ] Public hosting + domain/HTTPS (needs user's hosting decision/spend)
- [ ] Postgres/Redis scale-out (Stage D, only when traffic demands)

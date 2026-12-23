// Stage A test suite: real HTTP against a temp DB. All data here is test
// fixture data created through the API in a throwaway database — the shipped
// app contains no demo/dummy data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { computeTotals, couponDiscount, resolveCommissionBps, commissionPaise, lineTax } from '../src/pricing.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-platform-test-'));
const dbPath = path.join(tmp, 'test.db');
let server, base;

class Client {
  constructor() { this.cookies = new Map(); this.csrf = null; }
  async req(method, p, body, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.csrf && !opts.noCsrf) headers['x-csrf-token'] = this.csrf;
    const res = await fetch(base + p, { method, headers, body: body !== undefined ? (opts.raw ? body : JSON.stringify(body)) : undefined });
    for (const sc of res.headers.getSetCookie?.() || []) {
      const [pair] = sc.split(';'); const i = pair.indexOf('=');
      const k = pair.slice(0, i), v = pair.slice(i + 1);
      if (v) this.cookies.set(k, v); else this.cookies.delete(k);
    }
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    if (data?.csrf_token) this.csrf = data.csrf_token;
    return { status: res.status, data, headers: res.headers };
  }
  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b, o) { return this.req('POST', p, b ?? {}, o); }
  patch(p, b, o) { return this.req('PATCH', p, b ?? {}, o); }
  del(p, b, o) { return this.req('DELETE', p, b, o); }
}
const admin = new Client();
let seq = 0;
async function makeUser(prefix = 'user') {
  const c = new Client();
  const email = `${prefix}${++seq}@test.example`;
  const r = await c.post('/api/v1/auth/register', { name: prefix, email, password: 'password123' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { client: c, email, id: r.data.user.id };
}
async function makeApprovedSeller(business) {
  const u = await makeUser('seller');
  const app = await u.client.post('/api/v1/seller/apply', { business_name: business, gstin: '29ABCDE1234F1Z5' });
  assert.equal(app.status, 201, JSON.stringify(app.data));
  const sellerId = app.data.seller.id;
  const ok = await admin.patch(`/api/v1/admin/sellers/${sellerId}`, { status: 'approved', kyc_status: 'verified' });
  assert.equal(ok.status, 200);
  return { ...u, sellerId };
}
const ADDRESS = { name: 'Test Buyer', phone: '9999999999', line1: '1 Main St', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' };

before(async () => {
  delete process.env.RAZORPAY_KEY_ID; delete process.env.RAZORPAY_KEY_SECRET; delete process.env.RAZORPAY_WEBHOOK_SECRET;
  const r = spawnSync('node', [path.join(ROOT, '..', 'scripts', 'create-admin.js')], {
    env: { ...process.env, DB_PATH: dbPath, ADMIN_EMAIL: 'admin@test.example', ADMIN_PASSWORD: 'adminpassword123', ADMIN_NAME: 'Admin' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  server = createApp({ dbPath, uploadDir: path.join(tmp, 'uploads') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await admin.post('/api/v1/auth/login', { email: 'admin@test.example', password: 'adminpassword123' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.equal(login.data.user.role, 'admin');
});
after(() => { server.close(); server.db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

// ---------- unit: pricing ----------
test('pricing: GST inclusive/exclusive, coupon caps, commission resolution', () => {
  assert.equal(lineTax(11800, 1, 1800, true), 1800);
  assert.equal(lineTax(10000, 1, 1800, false), 1800);
  assert.equal(couponDiscount({ type: 'percent', value: 1000, max_discount_paise: 15000 }, 200000), 15000);
  assert.equal(couponDiscount({ type: 'fixed', value: 5000 }, 3000), 3000);
  const totals = computeTotals([{ unit_price_paise: 100000, qty: 2, gst_bps: 1800, gst_inclusive: 1 }],
    { type: 'percent', value: 1000, max_discount_paise: 15000 }, { shipping_fee_paise: 4900, free_shipping_above_paise: 49900 });
  assert.equal(totals.subtotal_paise, 200000);
  assert.equal(totals.discount_paise, 15000);
  assert.equal(totals.shipping_paise, 0);
  assert.equal(totals.total_paise, 185000);
  assert.equal(totals.tax_paise, 28220);
  const excl = computeTotals([{ unit_price_paise: 10000, qty: 1, gst_bps: 1800, gst_inclusive: 0 }], null,
    { shipping_fee_paise: 4900, free_shipping_above_paise: 49900 });
  assert.equal(excl.total_paise, 10000 + 1800 + 4900);
  assert.equal(resolveCommissionBps({ sellerBps: 700, categoryBps: 500, globalBps: 1000 }), 700);
  assert.equal(resolveCommissionBps({ sellerBps: null, categoryBps: 500, globalBps: 1000 }), 500);
  assert.equal(resolveCommissionBps({ sellerBps: null, categoryBps: null, globalBps: 1000 }), 1000);
  assert.equal(commissionPaise(185000, 500), 9250);
});

test('health, SEO, openapi, integrations labelled awaiting credentials', async () => {
  const anon = new Client();
  assert.equal((await anon.get('/healthz')).data.ok, true);
  const robots = await anon.get('/robots.txt');
  assert.match(robots.data, /Sitemap:/);
  const sitemap = await anon.get('/sitemap.xml');
  assert.match(sitemap.data, /urlset/);
  const openapi = await anon.get('/api/v1/openapi.json');
  assert.ok(openapi.data.paths['/api/v1/checkout']);
  const integrations = (await anon.get('/api/v1/integrations')).data.integrations;
  assert.equal(integrations.razorpay.status, 'awaiting credentials');
  assert.equal(integrations.cod.status, 'operational');
  const home = await anon.get('/');
  assert.match(home.data, /id="app"/);
});

test('auth: register/login/RBAC/CSRF/session revoke', async () => {
  const anon = new Client();
  assert.equal((await anon.get('/api/v1/orders')).status, 401);
  const u = await makeUser('alice');
  assert.equal((await u.client.get('/api/v1/admin/dashboard')).status, 403);
  const badLogin = await new Client().post('/api/v1/auth/login', { email: u.email, password: 'wrong-password' });
  assert.equal(badLogin.status, 401);
  // CSRF: cookie-authenticated mutation without token is rejected.
  const csrf = await u.client.post('/api/v1/account/addresses', ADDRESS, { noCsrf: true });
  assert.equal(csrf.status, 403);
  assert.equal(csrf.data.error.code, 'csrf');
  const addr = await u.client.post('/api/v1/account/addresses', { ...ADDRESS, is_default: true });
  assert.equal(addr.status, 201);
  // Session list + revoke a second device.
  const second = new Client();
  await second.post('/api/v1/auth/login', { email: u.email, password: 'password123' });
  const sessions = (await u.client.get('/api/v1/auth/sessions')).data.sessions;
  const other = sessions.find((s) => !s.current && !s.revoked_at);
  assert.ok(other);
  assert.equal((await u.client.del(`/api/v1/auth/sessions/${other.id}`)).status, 200);
  assert.equal((await second.get('/api/v1/orders')).status, 401);
});

// Shared catalogue fixture built through the API.
const F = {};
test('seller apply -> approve -> product -> admin approve -> visible + search', async () => {
  const cat = await admin.post('/api/v1/admin/categories', { name: 'Electronics', commission_bps: 500 });
  assert.equal(cat.status, 201); F.categoryId = cat.data.category.id;
  const sub = await admin.post('/api/v1/admin/categories', { name: 'Phones', parent_id: F.categoryId });
  assert.equal(sub.status, 201); F.subCategoryId = sub.data.category.id;
  const brand = await admin.post('/api/v1/admin/brands', { name: 'Acme' });
  F.brandId = brand.data.brand.id;
  const wh = await admin.post('/api/v1/admin/warehouses', { name: 'Main WH', code: 'WH1', city: 'Bengaluru', pincode: '560001' });
  assert.equal(wh.status, 201); F.warehouseId = wh.data.warehouse.id;

  const pending = await makeUser('pending-seller');
  const app = await pending.client.post('/api/v1/seller/apply', { business_name: 'Pending Co' });
  assert.equal(app.data.seller.status, 'pending');
  // Pending seller cannot create products.
  const denied = await pending.client.post('/api/v1/seller/products', { name: 'X', price_paise: 1000, variants: [{ sku: 'X1' }] });
  assert.equal(denied.status, 403);
  await admin.patch(`/api/v1/admin/sellers/${app.data.seller.id}`, { status: 'approved', kyc_status: 'verified' });
  F.seller = { ...pending, sellerId: app.data.seller.id };
  const me = await F.seller.client.get('/api/v1/auth/me');
  assert.equal(me.data.user.role, 'seller');

  const created = await F.seller.client.post('/api/v1/seller/products', {
    name: 'Acme Phone X1', category_id: F.subCategoryId, brand_id: F.brandId,
    price_paise: 100000, mrp_paise: 125000, gst_bps: 1800, gst_inclusive: true,
    description: 'A test phone', variants: [{ sku: 'PHONE-X1', barcode: '890123', attributes: { Storage: '128GB' } }],
    images: [{ url: 'https://example.com/phone.png' }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  F.product = created.data.product;
  F.variantId = F.product.variants[0].id;
  assert.equal(F.product.status, 'pending');
  // Not publicly visible until approved.
  assert.equal((await new Client().get('/api/v1/products?q=Acme+Phone')).data.total, 0);
  const approved = await admin.post(`/api/v1/admin/products/${F.product.id}/approve`, {});
  assert.equal(approved.data.product.status, 'active');
  const found = await new Client().get('/api/v1/products?q=phone&category=electronics&brand=acme&sort=price_asc');
  assert.equal(found.data.total, 1);
  const suggestions = await new Client().get('/api/v1/search/suggestions?q=acm');
  assert.ok(suggestions.data.suggestions.some((s) => s.label.includes('Acme')));
  const detail = await new Client().get(`/api/v1/products/${F.product.slug}`);
  assert.equal(detail.data.product.seller.business_name, 'Pending Co');
  // Server-rendered SEO page carries JSON-LD.
  const seo = await new Client().get(`/product/${F.product.slug}`);
  assert.match(seo.data, /application\/ld\+json/);
  assert.match(seo.data, /og:title/);
  // Stock.
  const stock = await F.seller.client.post('/api/v1/seller/inventory', { variant_id: F.variantId, warehouse_id: F.warehouseId, on_hand: 10, reorder_level: 2 });
  assert.equal(stock.status, 200);
  assert.equal(stock.data.stock.available, 10);
});

test('guest cart merges on login; wishlist move-to-cart', async () => {
  const guest = new Client();
  const added = await guest.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 1 });
  assert.equal(added.status, 200);
  assert.equal(added.data.items.length, 1);
  const email = `merge${++seq}@test.example`;
  const reg = await guest.post('/api/v1/auth/register', { name: 'Merge', email, password: 'password123' });
  assert.equal(reg.status, 201);
  const cart = await guest.get('/api/v1/cart');
  assert.equal(cart.data.items.length, 1);
  // Wishlist.
  await guest.post('/api/v1/wishlist/items', { variant_id: F.variantId });
  const wl = await guest.get('/api/v1/wishlist');
  assert.equal(wl.data.items.length, 1);
  await guest.post(`/api/v1/wishlist/items/${F.variantId}/move-to-cart`, {});
  assert.equal((await guest.get('/api/v1/wishlist')).data.items.length, 0);
  assert.equal((await guest.get('/api/v1/cart')).data.items[0].qty, 2);
});

test('checkout COD: server totals, coupon, GST, stock reserved, snapshot, invoice', async () => {
  const coupon = await admin.post('/api/v1/admin/coupons', { code: 'TEST10', type: 'percent', value: 1000, min_order_paise: 50000, max_discount_paise: 15000 });
  assert.equal(coupon.status, 201);
  const buyer = await makeUser('buyer');
  F.buyer = buyer;
  await buyer.client.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 2 });
  const summary = await buyer.client.post('/api/v1/cart/coupon', { code: 'TEST10' });
  assert.equal(summary.data.total_paise, 185000);
  const badCoupon = await buyer.client.post('/api/v1/cart/coupon', { code: 'NOPE' });
  assert.equal(badCoupon.status, 400);
  const addr = await buyer.client.post('/api/v1/account/addresses', ADDRESS);
  const placed = await buyer.client.post('/api/v1/checkout', { payment_method: 'cod', coupon_code: 'TEST10', address_id: addr.data.address.id });
  assert.equal(placed.status, 201, JSON.stringify(placed.data));
  F.order = placed.data.order;
  assert.equal(F.order.total_paise, 185000);
  assert.equal(F.order.tax_paise, 28220);
  assert.equal(F.order.shipping_paise, 0);
  assert.equal(F.order.items[0].commission_paise, 9250); // category 5%
  assert.equal(F.order.events[0].status, 'confirmed');
  // Stock reserved: 10 on hand, 2 reserved, 8 available.
  const inv = await F.seller.client.get('/api/v1/seller/inventory');
  const row = inv.data.inventory.find((r) => r.variant_id === F.variantId);
  assert.deepEqual([row.on_hand, row.reserved, row.available], [10, 2, 8]);
  // Snapshot: admin price edit must not change the historical order.
  await admin.patch(`/api/v1/admin/products/${F.product.id}`, { price_paise: 200000, mrp_paise: 250000 });
  const reread = await buyer.client.get(`/api/v1/orders/${F.order.id}`);
  assert.equal(reread.data.order.items[0].unit_price_paise, 100000);
  assert.equal(reread.data.order.total_paise, 185000);
  await admin.patch(`/api/v1/admin/products/${F.product.id}`, { price_paise: 100000, mrp_paise: 125000 });
  // Invoice carries GST breakup.
  const invoice = await buyer.client.get(`/api/v1/orders/${F.order.id}/invoice`);
  assert.match(invoice.data, /Tax Invoice/);
  assert.match(invoice.data, /GST/);
  // Review before delivery is refused.
  const review = await buyer.client.post(`/api/v1/products/${F.product.id}/reviews`, { rating: 5, body: 'great' });
  assert.equal(review.status, 403);
});

test('oversell prevention: second checkout fails when stock is reserved', async () => {
  // Separate scarce product with stock 2.
  const created = await admin.post('/api/v1/admin/products', { name: 'Scarce Widget', price_paise: 50000, mrp_paise: 50000, variants: [{ sku: 'SCARCE-1' }] });
  const variantId = created.data.product.variants[0].id;
  await admin.post('/api/v1/admin/inventory', { variant_id: variantId, warehouse_id: F.warehouseId, on_hand: 2 });
  const a = await makeUser('racer-a'); const b = await makeUser('racer-b');
  await a.client.post('/api/v1/cart/items', { variant_id: variantId, qty: 2 });
  await b.client.post('/api/v1/cart/items', { variant_id: variantId, qty: 2 });
  const first = await a.client.post('/api/v1/checkout', { payment_method: 'cod', address: ADDRESS });
  assert.equal(first.status, 201);
  const second = await b.client.post('/api/v1/checkout', { payment_method: 'cod', address: ADDRESS });
  assert.equal(second.status, 400);
  assert.match(second.data.error.message, /left|stock/i);
  F.scarce = { variantId, order: first.data.order, buyer: a };
});

test('cancel releases reserved stock', async () => {
  const before = (await new Client().get(`/api/v1/products/scarce-widget`)).data.product;
  assert.equal(before.available_stock, 0);
  const cancelled = await F.scarce.buyer.client.post(`/api/v1/orders/${F.scarce.order.id}/cancel`, { reason: 'changed mind' });
  assert.equal(cancelled.data.order.status, 'cancelled');
  const afterP = (await new Client().get(`/api/v1/products/scarce-widget`)).data.product;
  assert.equal(afterP.available_stock, 2);
});

test('data isolation: other customer and other seller are locked out', async () => {
  const stranger = await makeUser('stranger');
  assert.equal((await stranger.client.get(`/api/v1/orders/${F.order.id}`)).status, 403);
  const seller2 = await makeApprovedSeller('Other Co');
  F.seller2 = seller2;
  const edit = await seller2.client.patch(`/api/v1/seller/products/${F.product.id}`, { name: 'Hijacked' });
  assert.equal(edit.status, 404);
  const stockEdit = await seller2.client.post('/api/v1/seller/inventory', { variant_id: F.variantId, warehouse_id: F.warehouseId, on_hand: 999 });
  assert.equal(stockEdit.status, 403);
  const seller2Orders = await seller2.client.get('/api/v1/seller/orders');
  assert.equal(seller2Orders.data.orders.length, 0);
  const sellerOrders = await F.seller.client.get('/api/v1/seller/orders');
  assert.ok(sellerOrders.data.orders.some((o) => o.id === F.order.id));
  assert.ok(sellerOrders.data.orders.every((o) => o.items.every((i) => i.seller_id === F.seller.sellerId)));
});

test('fulfilment: seller ships/delivers, stock decrements, COD collected, review allowed', async () => {
  const item = F.order.items[0];
  for (const status of ['packed', 'shipped', 'delivered']) {
    const r = await F.seller.client.patch(`/api/v1/seller/order-items/${item.id}/fulfilment`, { fulfilment_status: status });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  const order = (await F.buyer.client.get(`/api/v1/orders/${F.order.id}`)).data.order;
  assert.equal(order.status, 'delivered');
  assert.ok(order.delivered_at);
  const inv = await F.seller.client.get('/api/v1/seller/inventory');
  const row = inv.data.inventory.find((r) => r.variant_id === F.variantId);
  assert.deepEqual([row.on_hand, row.reserved], [8, 0]);
  // Shipment tracking record (manual courier).
  const shipment = await admin.post('/api/v1/admin/shipments', { order_id: F.order.id, carrier: 'Manual Courier', awb: 'AWB123', status: 'delivered' });
  assert.equal(shipment.status, 201);
  const collected = await admin.post(`/api/v1/admin/orders/${F.order.id}/collect-cod`, {});
  assert.equal(collected.data.order.payment_status, 'paid');
  const review = await F.buyer.client.post(`/api/v1/products/${F.product.id}/reviews`, { rating: 5, title: 'Good', body: 'Works well' });
  assert.equal(review.status, 201, JSON.stringify(review.data));
  const detail = await new Client().get(`/api/v1/products/${F.product.slug}`);
  assert.equal(detail.data.product.rating, 5);
});

test('return -> approval -> completion creates refund, restocks, reverses payable', async () => {
  const item = F.order.items[0];
  const ret = await F.buyer.client.post(`/api/v1/orders/${F.order.id}/returns`, { order_item_id: item.id, reason: 'Defective' });
  assert.equal(ret.status, 201, JSON.stringify(ret.data));
  const returnId = ret.data.return.id;
  assert.equal((await admin.patch(`/api/v1/returns/${returnId}`, { status: 'approved' })).status, 200);
  const completed = await admin.patch(`/api/v1/returns/${returnId}`, { status: 'completed' });
  assert.equal(completed.status, 200);
  assert.ok(completed.data.refund, 'refund created on completion');
  assert.equal(completed.data.refund.amount_paise, 185000);
  const inv = await F.seller.client.get('/api/v1/seller/inventory');
  assert.equal(inv.data.inventory.find((r) => r.variant_id === F.variantId).on_hand, 10); // 8 + 2 restocked
  const processed = await admin.patch(`/api/v1/admin/refunds/${completed.data.refund.id}`, { status: 'processed' });
  assert.equal(processed.data.refund.status, 'processed');
  const order = (await F.buyer.client.get(`/api/v1/orders/${F.order.id}`)).data.order;
  assert.equal(order.payment_status, 'refunded');
  const ledger = await admin.get('/api/v1/admin/finance/ledger?type=refund');
  assert.ok(ledger.data.entries.some((e) => e.order_id === F.order.id && e.amount_paise === -185000));
});

test('finance: settlement from paid payable, payout ledger, CSV exports', async () => {
  // Fresh seller with a clean, exact payable: price ₹1000, global commission 10%.
  const seller = await makeApprovedSeller('Settle Co');
  const created = await seller.client.post('/api/v1/seller/products', { name: 'Settle Item', price_paise: 100000, mrp_paise: 100000, variants: [{ sku: 'SETTLE-1' }] });
  await admin.post(`/api/v1/admin/products/${created.data.product.id}/approve`, {});
  const variantId = created.data.product.variants[0].id;
  await seller.client.post('/api/v1/seller/inventory', { variant_id: variantId, warehouse_id: F.warehouseId, on_hand: 5 });
  const buyer = await makeUser('settle-buyer');
  await buyer.client.post('/api/v1/cart/items', { variant_id: variantId, qty: 1 });
  const placed = await buyer.client.post('/api/v1/checkout', { payment_method: 'cod', address: ADDRESS });
  assert.equal(placed.status, 201);
  assert.equal(placed.data.order.items[0].commission_paise, 10000);
  // Not settleable until paid.
  const early = await admin.post('/api/v1/admin/settlements', { seller_id: seller.sellerId });
  assert.equal(early.status, 400);
  await admin.patch(`/api/v1/admin/orders/${placed.data.order.id}/status`, { status: 'packed' });
  await admin.patch(`/api/v1/admin/orders/${placed.data.order.id}/status`, { status: 'shipped' });
  await admin.patch(`/api/v1/admin/orders/${placed.data.order.id}/status`, { status: 'delivered' });
  await admin.post(`/api/v1/admin/orders/${placed.data.order.id}/collect-cod`, {});
  const settlement = await admin.post('/api/v1/admin/settlements', { seller_id: seller.sellerId });
  assert.equal(settlement.status, 201, JSON.stringify(settlement.data));
  assert.equal(settlement.data.settlement.amount_paise, 90000);
  const paid = await admin.patch(`/api/v1/admin/settlements/${settlement.data.settlement.id}`, { status: 'paid', reference: 'UTR123' });
  assert.equal(paid.data.settlement.status, 'paid');
  const earnings = await seller.client.get('/api/v1/seller/earnings');
  assert.ok(earnings.data.entries.some((e) => e.type === 'payout' && e.amount_paise === -90000));
  const csv = await admin.get('/api/v1/admin/finance/export/ledger.csv');
  assert.match(csv.data, /seller_payable/);
  const ordersCsv = await admin.get('/api/v1/admin/finance/export/orders.csv');
  assert.match(ordersCsv.data, /order_number/);
});

test('razorpay: awaiting credentials, then webhook HMAC + idempotency', async () => {
  const buyer = await makeUser('rz-buyer');
  await buyer.client.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 1 });
  const denied = await buyer.client.post('/api/v1/checkout', { payment_method: 'razorpay', address: ADDRESS });
  assert.equal(denied.status, 503);
  assert.match(denied.data.error.message, /awaiting credentials/);
  // Configure test credentials (adapter boundary; no live gateway call here).
  process.env.RAZORPAY_KEY_ID = 'rzp_test_x';
  process.env.RAZORPAY_KEY_SECRET = 'test_key_secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret';
  const placed = await buyer.client.post('/api/v1/checkout', { payment_method: 'razorpay', address: ADDRESS });
  assert.equal(placed.status, 201, JSON.stringify(placed.data));
  assert.equal(placed.data.order.status, 'payment_pending');
  const payload = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: {
    id: 'pay_test1', order_id: 'order_test1', amount: placed.data.order.total_paise, status: 'captured',
    notes: { order_id: placed.data.order.id } } } } });
  const sign = (body) => crypto.createHmac('sha256', 'test_webhook_secret').update(body).digest('hex');
  const anon = new Client();
  const badSig = await anon.post('/api/v1/webhooks/razorpay', payload, { raw: true, headers: { 'x-razorpay-signature': 'deadbeef', 'x-razorpay-event-id': 'evt_1' } });
  assert.equal(badSig.status, 400);
  const good = await anon.post('/api/v1/webhooks/razorpay', payload, { raw: true, headers: { 'x-razorpay-signature': sign(payload), 'x-razorpay-event-id': 'evt_1' } });
  assert.equal(good.status, 200, JSON.stringify(good.data));
  const order = (await buyer.client.get(`/api/v1/orders/${placed.data.order.id}`)).data.order;
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.status, 'confirmed');
  const dup = await anon.post('/api/v1/webhooks/razorpay', payload, { raw: true, headers: { 'x-razorpay-signature': sign(payload), 'x-razorpay-event-id': 'evt_1' } });
  assert.equal(dup.data.duplicate, true);
  const order2 = (await buyer.client.get(`/api/v1/orders/${placed.data.order.id}`)).data.order;
  assert.equal(order2.events.filter((e) => e.status === 'payment_confirmed').length, 1);
  delete process.env.RAZORPAY_KEY_ID; delete process.env.RAZORPAY_KEY_SECRET; delete process.env.RAZORPAY_WEBHOOK_SECRET;
});

test('support tickets, FAQ, banners, newsletter, settings, homepage', async () => {
  const u = await makeUser('support-user');
  const ticket = await u.client.post('/api/v1/support/tickets', { subject: 'Where is my order?', message: 'Please help', category: 'order' });
  assert.equal(ticket.status, 201);
  const tid = ticket.data.ticket.id;
  await admin.post(`/api/v1/support/tickets/${tid}/messages`, { body: 'Internal: checking warehouse', is_internal: true });
  await admin.post(`/api/v1/support/tickets/${tid}/messages`, { body: 'It ships today.' });
  const view = await u.client.get(`/api/v1/support/tickets/${tid}`);
  assert.equal(view.data.messages.length, 2); // internal note hidden from customer
  const faq = await admin.post('/api/v1/admin/faqs', { question: 'Delivery time?', answer: '2-5 days.' });
  assert.equal(faq.status, 201);
  assert.equal((await new Client().get('/api/v1/faqs')).data.faqs.length, 1);
  const banner = await admin.post('/api/v1/admin/banners', { title: 'Big Sale', subtitle: 'Up to 50% off', section: 'hero', link_url: '#/shop' });
  assert.equal(banner.status, 201);
  const home = await new Client().get('/api/v1/home');
  assert.equal(home.data.banners[0].title, 'Big Sale');
  assert.ok(home.data.best_sellers.length >= 1);
  const sub1 = await new Client().post('/api/v1/newsletter', { email: 'news@test.example' });
  const sub2 = await new Client().post('/api/v1/newsletter', { email: 'news@test.example' });
  assert.equal(sub1.data.already_subscribed, false);
  assert.equal(sub2.data.already_subscribed, true);
  const settings = await admin.patch('/api/v1/admin/settings', { store_name: 'Test Store' });
  assert.equal(settings.data.settings.store_name, 'Test Store');
  assert.equal((await new Client().get('/api/v1/settings')).data.settings.store_name, 'Test Store');
  const audit = await admin.get('/api/v1/admin/audit');
  assert.ok(audit.data.audit.some((a) => a.action === 'settings.update'));
});

test('password reset via outbox; email rows awaiting provider, never faked sent', async () => {
  const u = await makeUser('reset-user');
  const forgot = await new Client().post('/api/v1/auth/forgot-password', { email: u.email });
  assert.equal(forgot.status, 200);
  assert.equal(forgot.data.email_delivery, 'awaiting credentials');
  await admin.post('/api/v1/admin/outbox/process', {});
  const outbox = await admin.get('/api/v1/admin/outbox');
  const emailRows = outbox.data.notifications.filter((n) => n.channel === 'email');
  assert.ok(emailRows.length > 0);
  assert.ok(emailRows.every((n) => n.status !== 'sent'));
  assert.ok(emailRows.some((n) => n.status === 'awaiting_provider'));
  // Test-only: read the token from the outbox row to complete the flow.
  const row = emailRows.find((n) => n.event_type === 'password_reset');
  const token = row.body.match(/token=([a-f0-9]+)/)[1];
  const reset = await new Client().post('/api/v1/auth/reset-password', { token, new_password: 'newpassword456' });
  assert.equal(reset.status, 200);
  const login = await new Client().post('/api/v1/auth/login', { email: u.email, password: 'newpassword456' });
  assert.equal(login.status, 200);
  // Token is single-use.
  const reuse = await new Client().post('/api/v1/auth/reset-password', { token, new_password: 'anotherpass789' });
  assert.equal(reuse.status, 400);
});

test('image upload validation and serving', async () => {
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const ok = await admin.post('/api/v1/uploads', { filename: 'pixel.png', data_base64: png1x1 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const served = await fetch(base + ok.data.url);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type'), /image\/png/);
  const badType = await admin.post('/api/v1/uploads', { filename: 'evil.exe', data_base64: png1x1 });
  assert.equal(badType.status, 400);
  const badMagic = await admin.post('/api/v1/uploads', { filename: 'fake.png', data_base64: Buffer.from('not a png').toString('base64') });
  assert.equal(badMagic.status, 400);
});

test('admin dashboard aggregates match API-created data', async () => {
  const orders = (await admin.get('/api/v1/admin/orders?pageSize=100')).data.orders;
  const expectedRevenue = orders.filter((o) => o.status !== 'cancelled').reduce((s, o) => s + o.total_paise, 0);
  const dash = (await admin.get('/api/v1/admin/dashboard')).data;
  assert.equal(dash.revenue_paise, expectedRevenue);
  assert.equal(dash.orders_total, orders.length);
  assert.ok(dash.customers >= 5);
  assert.ok(dash.best_sellers.length >= 1);
  assert.ok(dash.sales_by_day.length >= 1);
  const low = await admin.get('/api/v1/admin/inventory/low-stock');
  assert.ok(Array.isArray(low.data.low_stock));
});

test('checkout auto-saves inline address for logged-in customer, deduped', async () => {
  await F.seller.client.post('/api/v1/seller/inventory', { variant_id: F.variantId, warehouse_id: F.warehouseId, on_hand: 20, reorder_level: 2 });
  const u = await makeUser('addr-buyer');
  assert.equal((await u.client.get('/api/v1/account/addresses')).data.addresses.length, 0);
  await u.client.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 1 });
  const first = await u.client.post('/api/v1/checkout', { payment_method: 'cod', address: ADDRESS });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.address_saved, true);
  const saved = (await u.client.get('/api/v1/account/addresses')).data.addresses;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, first.data.saved_address_id);
  assert.equal(saved[0].is_default, 1);
  assert.equal(saved[0].line1, ADDRESS.line1);
  await u.client.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 1 });
  const second = await u.client.post('/api/v1/checkout', { payment_method: 'cod', address: { ...ADDRESS, line1: ' 1 main st ' } });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.address_saved, false);
  assert.equal((await u.client.get('/api/v1/account/addresses')).data.addresses.length, 1);
  await u.client.post('/api/v1/cart/items', { variant_id: F.variantId, qty: 1 });
  const third = await u.client.post('/api/v1/checkout', { payment_method: 'cod', address_id: saved[0].id });
  assert.equal(third.status, 201, JSON.stringify(third.data));
});

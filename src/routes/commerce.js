import crypto from 'node:crypto';
import { id, now, bad, notFound, forbidden, requireFields, sha256, randomToken, int, esc, ApiError } from '../util.js';
import { audit, notify, cartSummary, cartLines, validateCoupon, orderShape, orderEvent, ledger, createRefund,
  reserveStock, releaseReservation, shipReservation, variantStock, requireApprovedSeller, integrations } from '../core.js';
import { getSettings, tx } from '../db.js';
import { computeTotals, resolveCommissionBps, commissionPaise } from '../pricing.js';

function getCart(db, ctx, create = true) {
  if (ctx.user) {
    let cart = db.prepare('SELECT * FROM carts WHERE user_id=? ORDER BY created_at DESC').get(ctx.user.id);
    if (!cart && create) { const cid = id(); db.prepare('INSERT INTO carts(id,user_id,created_at,updated_at) VALUES(?,?,?,?)').run(cid, ctx.user.id, now(), now()); cart = db.prepare('SELECT * FROM carts WHERE id=?').get(cid); }
    return { cart, setCookie: null };
  }
  const token = ctx.cookies.cart;
  if (token) {
    const cart = db.prepare('SELECT * FROM carts WHERE guest_token_hash=?').get(sha256(token));
    if (cart) return { cart, setCookie: null };
  }
  if (!create) return { cart: null, setCookie: null };
  const newToken = randomToken(24), cid = id();
  db.prepare('INSERT INTO carts(id,guest_token_hash,created_at,updated_at) VALUES(?,?,?,?)').run(cid, sha256(newToken), now(), now());
  return { cart: db.prepare('SELECT * FROM carts WHERE id=?').get(cid), setCookie: `cart=${newToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}` };
}
const cookieHeader = (c) => (c ? { 'Set-Cookie': c } : {});

export function transitionOrder(db, order, status, actorId, message) {
  const allowed = {
    payment_pending: ['confirmed', 'cancelled'], confirmed: ['processing', 'packed', 'shipped', 'cancelled'],
    processing: ['packed', 'shipped', 'cancelled'], packed: ['shipped', 'cancelled'],
    shipped: ['out_for_delivery', 'delivered', 'delivery_failed'], out_for_delivery: ['delivered', 'delivery_failed'],
    delivery_failed: ['out_for_delivery', 'returned_to_origin'], delivered: [], cancelled: [], returned_to_origin: [],
  };
  if (order.status === status) return order;
  if (!(allowed[order.status] || []).includes(status)) throw bad(`Cannot move order from ${order.status} to ${status}`);
  tx(db, () => {
    if (status === 'cancelled') releaseReservation(db, order.id, actorId);
    if (status === 'shipped' || status === 'delivered') shipReservation(db, order.id, actorId);
    db.prepare('UPDATE orders SET status=?,delivered_at=?,updated_at=? WHERE id=?')
      .run(status, status === 'delivered' ? now() : order.delivered_at, now(), order.id);
    if (status === 'delivered' && order.payment_method === 'cod' && order.payment_status !== 'paid') {
      // COD cash is collected on delivery only when admin marks it; delivery
      // alone does not fake collection. See /admin/orders/:id/collect-cod.
    }
    orderEvent(db, order.id, status, message || `Order ${status.replace(/_/g, ' ')}`, actorId);
    const itemStatus = { processing: 'processing', packed: 'packed', shipped: 'shipped', out_for_delivery: 'out_for_delivery', delivered: 'delivered', cancelled: 'cancelled' }[status];
    if (itemStatus) db.prepare('UPDATE order_items SET fulfilment_status=? WHERE order_id=?').run(itemStatus, order.id);
  });
  const updated = db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  if (updated.customer_id) notify(db, updated.customer_id, 'order_status', `Order ${updated.order_number} ${status.replace(/_/g, ' ')}`, message || '');
  return updated;
}

export function registerCommerce(register, { db }) {
  // ---- cart (guest + user) ----
  register('GET', '/api/v1/cart', (ctx) => {
    const { cart, setCookie } = getCart(db, ctx);
    ctx.json(200, cartSummary(db, cart.id, ctx.query.coupon, ctx.user?.id), cookieHeader(setCookie));
  });
  register('POST', '/api/v1/cart/items', (ctx) => {
    requireFields(ctx.body, ['variant_id']);
    const qty = int(ctx.body.qty, 1);
    if (qty < 1 || qty > 100) throw bad('qty must be 1-100');
    const variant = db.prepare(`SELECT v.*,p.status,p.deleted_at FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=? AND v.is_active=1`).get(ctx.body.variant_id);
    if (!variant || variant.status !== 'active' || variant.deleted_at) throw notFound('Product variant not available');
    const { cart, setCookie } = getCart(db, ctx);
    const existing = db.prepare('SELECT * FROM cart_items WHERE cart_id=? AND variant_id=?').get(cart.id, ctx.body.variant_id);
    const newQty = (existing?.qty || 0) + qty;
    if (variantStock(db, ctx.body.variant_id).available < newQty) throw bad('Not enough stock available');
    if (existing) db.prepare('UPDATE cart_items SET qty=?,updated_at=? WHERE id=?').run(newQty, now(), existing.id);
    else db.prepare('INSERT INTO cart_items(id,cart_id,variant_id,qty,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id(), cart.id, ctx.body.variant_id, qty, now(), now());
    db.prepare('UPDATE carts SET updated_at=?,abandoned_at=NULL WHERE id=?').run(now(), cart.id);
    ctx.json(200, cartSummary(db, cart.id, null, ctx.user?.id), cookieHeader(setCookie));
  });
  register('PATCH', '/api/v1/cart/items/:variantId', (ctx) => {
    const qty = int(ctx.body.qty);
    if (qty < 0 || qty > 100) throw bad('qty must be 0-100');
    const { cart, setCookie } = getCart(db, ctx);
    if (qty === 0) db.prepare('DELETE FROM cart_items WHERE cart_id=? AND variant_id=?').run(cart.id, ctx.params.variantId);
    else {
      if (variantStock(db, ctx.params.variantId).available < qty) throw bad('Not enough stock available');
      const r = db.prepare('UPDATE cart_items SET qty=?,updated_at=? WHERE cart_id=? AND variant_id=?').run(qty, now(), cart.id, ctx.params.variantId);
      if (!r.changes) throw notFound('Cart item not found');
    }
    db.prepare('UPDATE carts SET updated_at=? WHERE id=?').run(now(), cart.id);
    ctx.json(200, cartSummary(db, cart.id, ctx.body.coupon_code || null, ctx.user?.id), cookieHeader(setCookie));
  });
  register('DELETE', '/api/v1/cart/items/:variantId', (ctx) => {
    const { cart, setCookie } = getCart(db, ctx);
    db.prepare('DELETE FROM cart_items WHERE cart_id=? AND variant_id=?').run(cart.id, ctx.params.variantId);
    ctx.json(200, cartSummary(db, cart.id, null, ctx.user?.id), cookieHeader(setCookie));
  });
  register('POST', '/api/v1/cart/coupon', (ctx) => {
    requireFields(ctx.body, ['code']);
    const { cart, setCookie } = getCart(db, ctx);
    ctx.json(200, cartSummary(db, cart.id, ctx.body.code, ctx.user?.id), cookieHeader(setCookie));
  });

  // ---- wishlist ----
  const wishlistFor = (userId) => {
    let w = db.prepare('SELECT * FROM wishlists WHERE user_id=? ORDER BY created_at').get(userId);
    if (!w) { const wid = id(); db.prepare('INSERT INTO wishlists(id,user_id,created_at) VALUES(?,?,?)').run(wid, userId, now()); w = db.prepare('SELECT * FROM wishlists WHERE id=?').get(wid); }
    return w;
  };
  register('GET', '/api/v1/wishlist', (ctx) => {
    const w = wishlistFor(ctx.user.id);
    const items = db.prepare(`SELECT wi.id,wi.variant_id,v.sku,v.attributes_json,p.id product_id,p.name,p.slug,p.price_paise,p.mrp_paise
      FROM wishlist_items wi JOIN product_variants v ON v.id=wi.variant_id JOIN products p ON p.id=v.product_id WHERE wi.wishlist_id=?`).all(w.id)
      .map((r) => ({ ...r, available: variantStock(db, r.variant_id).available,
        image: db.prepare('SELECT url FROM product_images WHERE product_id=? ORDER BY sort_order LIMIT 1').get(r.product_id)?.url || null }));
    ctx.json(200, { wishlist: w, items });
  }, { auth: true });
  register('POST', '/api/v1/wishlist/items', (ctx) => {
    requireFields(ctx.body, ['variant_id']);
    if (!db.prepare('SELECT id FROM product_variants WHERE id=?').get(ctx.body.variant_id)) throw notFound('Variant not found');
    const w = wishlistFor(ctx.user.id);
    db.prepare('INSERT OR IGNORE INTO wishlist_items(id,wishlist_id,variant_id,created_at) VALUES(?,?,?,?)').run(id(), w.id, ctx.body.variant_id, now());
    ctx.json(201, { ok: true });
  }, { auth: true });
  register('DELETE', '/api/v1/wishlist/items/:variantId', (ctx) => {
    const w = wishlistFor(ctx.user.id);
    db.prepare('DELETE FROM wishlist_items WHERE wishlist_id=? AND variant_id=?').run(w.id, ctx.params.variantId);
    ctx.json(200, { ok: true });
  }, { auth: true });
  register('POST', '/api/v1/wishlist/items/:variantId/move-to-cart', (ctx) => {
    const w = wishlistFor(ctx.user.id);
    if (!db.prepare('SELECT id FROM wishlist_items WHERE wishlist_id=? AND variant_id=?').get(w.id, ctx.params.variantId)) throw notFound('Wishlist item not found');
    if (variantStock(db, ctx.params.variantId).available < 1) throw bad('Out of stock');
    const { cart } = getCart(db, ctx);
    const existing = db.prepare('SELECT * FROM cart_items WHERE cart_id=? AND variant_id=?').get(cart.id, ctx.params.variantId);
    if (existing) db.prepare('UPDATE cart_items SET qty=qty+1,updated_at=? WHERE id=?').run(now(), existing.id);
    else db.prepare('INSERT INTO cart_items(id,cart_id,variant_id,qty,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id(), cart.id, ctx.params.variantId, 1, now(), now());
    db.prepare('DELETE FROM wishlist_items WHERE wishlist_id=? AND variant_id=?').run(w.id, ctx.params.variantId);
    ctx.json(200, cartSummary(db, cart.id, null, ctx.user.id));
  }, { auth: true });

  // ---- checkout ----
  register('POST', '/api/v1/checkout', (ctx) => {
    const settings = getSettings(db);
    const method = ctx.body.payment_method || 'cod';
    if (!['cod', 'razorpay'].includes(method)) throw bad('payment_method must be cod or razorpay');
    if (method === 'cod' && !settings.cod_enabled) throw bad('Cash on Delivery is disabled');
    if (method === 'razorpay' && !integrations().razorpay.configured)
      throw new ApiError(503, 'not_configured', 'Razorpay is awaiting credentials; online payment is not operational yet. Use COD.');
    // Address: saved address id (own) or inline address. For a logged-in
    // customer an inline address is auto-saved to their address book (like
    // Amazon/Flipkart) so next checkout is one tap; guests have no account
    // to save to. Explicit opt-out: save_address:false.
    let address, inlineAddress = false;
    if (ctx.body.address_id) {
      if (!ctx.user) throw bad('Login required to use a saved address');
      address = db.prepare('SELECT * FROM addresses WHERE id=? AND user_id=?').get(ctx.body.address_id, ctx.user.id);
      if (!address) throw notFound('Address not found');
    } else if (ctx.body.address) {
      address = ctx.body.address;
      inlineAddress = true;
      for (const f of ['name', 'phone', 'line1', 'city', 'state', 'pincode']) if (!address[f]) throw bad(`address.${f} is required`);
    } else throw bad('address_id or address is required');
    const email = ctx.user?.email || ctx.body.email;
    if (!ctx.user && !email) throw bad('email is required for guest checkout');

    const { cart } = getCart(db, ctx);
    const result = tx(db, () => {
      const lines = cartLines(db, cart.id);
      if (!lines.length) throw bad('Cart is empty');
      for (const l of lines) {
        if (l.status !== 'active') throw bad(`"${l.product_name}" is no longer available`);
        if (l.available < l.qty) throw bad(`Only ${Math.max(0, l.available)} left of "${l.product_name}"`);
      }
      const subtotal = lines.reduce((s, l) => s + l.unit_price_paise * l.qty, 0);
      const coupon = ctx.body.coupon_code ? validateCoupon(db, ctx.body.coupon_code, subtotal, ctx.user?.id) : null;
      const totals = computeTotals(lines, coupon, settings);
      const orderId = id();
      const orderNumber = `ORD-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomToken(3).toUpperCase()}`;
      const status = method === 'razorpay' ? 'payment_pending' : 'confirmed';
      db.prepare(`INSERT INTO orders(id,order_number,customer_id,status,payment_status,payment_method,subtotal_paise,discount_paise,tax_paise,shipping_paise,total_paise,coupon_code,address_json,customer_name,email,phone,notes,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(orderId, orderNumber, ctx.user?.id || null, status, 'pending', method, totals.subtotal_paise, totals.discount_paise, totals.tax_paise,
          totals.shipping_paise, totals.total_paise, coupon?.code || null, JSON.stringify(address), address.name, email, address.phone,
          ctx.body.notes || null, now(), now());
      // Atomic reservation inside this transaction: oversell is impossible
      // because BEGIN IMMEDIATE serialises writers and reserveStock checks.
      for (const l of totals.lines) {
        reserveStock(db, l.variant_id, l.qty, orderId, ctx.user?.id);
        const seller = l.seller_id ? db.prepare('SELECT commission_bps FROM sellers WHERE id=?').get(l.seller_id) : null;
        // Category commission inherits up the category tree.
        let category = null, catId = l.category_id;
        while (catId && !category) {
          const row = db.prepare('SELECT commission_bps,parent_id FROM categories WHERE id=?').get(catId);
          if (!row) break;
          if (row.commission_bps !== null) category = row;
          catId = row.parent_id;
        }
        const bps = resolveCommissionBps({ sellerBps: seller?.commission_bps, categoryBps: category?.commission_bps, globalBps: settings.commission_bps });
        const commission = l.seller_id ? commissionPaise(l.line_total_paise, bps) : 0;
        db.prepare(`INSERT INTO order_items(id,order_id,seller_id,variant_id,product_id,product_name,sku,variant_attributes_json,qty,unit_price_paise,mrp_paise,gst_bps,gst_inclusive,line_subtotal_paise,line_discount_paise,line_tax_paise,line_total_paise,commission_bps,commission_paise,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id(), orderId, l.seller_id, l.variant_id, l.product_id, l.product_name, l.sku, l.attributes_json, l.qty, l.unit_price_paise, l.mrp_paise,
            l.gst_bps, l.gst_inclusive, l.line_subtotal_paise, l.line_discount_paise, l.line_tax_paise, l.line_total_paise, bps, commission, now());
        if (l.seller_id) {
          ledger(db, 'commission', commission, { sellerId: l.seller_id, orderId, description: `Commission ${bps / 100}% on ${l.sku}` });
          ledger(db, 'seller_payable', l.line_total_paise - commission, { sellerId: l.seller_id, orderId, description: `Payable for ${l.sku}` });
        }
      }
      ledger(db, 'sale', totals.total_paise, { orderId, description: `Order ${orderNumber}` });
      if (totals.tax_paise) ledger(db, 'tax', totals.tax_paise, { orderId, description: 'GST collected (in breakup)' });
      if (totals.shipping_paise) ledger(db, 'shipping', totals.shipping_paise, { orderId, description: 'Shipping charged' });
      if (coupon) {
        db.prepare('UPDATE coupons SET used_count=used_count+1 WHERE id=?').run(coupon.id);
        db.prepare('INSERT INTO coupon_redemptions(id,coupon_id,user_id,order_id,created_at) VALUES(?,?,?,?,?)').run(id(), coupon.id, ctx.user?.id || null, orderId, now());
      }
      db.prepare('INSERT INTO payments(id,order_id,provider,amount_paise,status,idempotency_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(id(), orderId, method, totals.total_paise, 'pending', `order:${orderId}`, now(), now());
      orderEvent(db, orderId, status, method === 'cod' ? 'Order confirmed (Cash on Delivery)' : 'Order placed, payment pending', ctx.user?.id);
      db.prepare('DELETE FROM cart_items WHERE cart_id=?').run(cart.id);
      // Auto-save a new inline address for logged-in customers (deduped on
      // phone+line1+city+pincode, case/space-insensitive; first saved
      // address becomes the default). Same transaction as the order.
      let savedAddressId = ctx.body.address_id || null, addressSaved = false;
      if (ctx.user && inlineAddress && ctx.body.save_address !== false) {
        const norm = (v) => String(v || '').trim().toLowerCase();
        const dup = db.prepare('SELECT * FROM addresses WHERE user_id=?').all(ctx.user.id)
          .find((a) => norm(a.phone) === norm(address.phone) && norm(a.line1) === norm(address.line1)
            && norm(a.city) === norm(address.city) && norm(a.pincode) === norm(address.pincode));
        if (dup) savedAddressId = dup.id;
        else {
          savedAddressId = id();
          const isFirst = !db.prepare('SELECT id FROM addresses WHERE user_id=? LIMIT 1').get(ctx.user.id);
          db.prepare('INSERT INTO addresses(id,user_id,label,name,phone,line1,line2,city,state,pincode,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(savedAddressId, ctx.user.id, address.label || 'Home', address.name, address.phone, address.line1,
              address.line2 || null, address.city, address.state, address.pincode, isFirst ? 1 : 0, now(), now());
          addressSaved = true;
        }
      }
      return { order: db.prepare('SELECT * FROM orders WHERE id=?').get(orderId), savedAddressId, addressSaved };
    });
    const { order, savedAddressId, addressSaved } = result;
    if (order.customer_id) notify(db, order.customer_id, 'order_confirmation', `Order ${order.order_number} confirmed`, `Total ₹${(order.total_paise / 100).toFixed(2)}`);
    audit(db, ctx.user?.id, 'order.create', 'order', order.id, { total_paise: order.total_paise, method });
    ctx.json(201, { order: orderShape(db, order), saved_address_id: savedAddressId, address_saved: addressSaved });
  });

  // ---- customer orders ----
  register('GET', '/api/v1/orders', (ctx) => {
    const rows = db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 100').all(ctx.user.id);
    ctx.json(200, { orders: rows.map((o) => orderShape(db, o)) });
  }, { auth: true });
  const ownOrder = (ctx) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=? OR order_number=?').get(ctx.params.id, ctx.params.id);
    if (!o) throw notFound('Order not found');
    if (ctx.user.role !== 'admin' && o.customer_id !== ctx.user.id) throw forbidden('Not your order');
    return o;
  };
  register('GET', '/api/v1/orders/:id', (ctx) => ctx.json(200, { order: orderShape(db, ownOrder(ctx)) }), { auth: true });
  register('POST', '/api/v1/orders/:id/cancel', (ctx) => {
    const o = ownOrder(ctx);
    if (['shipped', 'out_for_delivery', 'delivered', 'cancelled'].includes(o.status)) throw bad(`Order in ${o.status} cannot be cancelled`);
    const wasPaid = o.payment_status === 'paid';
    const updated = transitionOrder(db, o, 'cancelled', ctx.user.id, ctx.body.reason || 'Cancelled by customer');
    let refund = null;
    if (wasPaid) {
      refund = createRefund(db, updated, updated.total_paise, 'Order cancelled after payment', null, ctx.user.id);
      db.prepare("UPDATE orders SET payment_status='refund_pending',updated_at=? WHERE id=?").run(now(), o.id);
      for (const item of db.prepare('SELECT * FROM order_items WHERE order_id=? AND seller_id IS NOT NULL').all(o.id))
        ledger(db, 'seller_payable', -(item.line_total_paise - item.commission_paise), { sellerId: item.seller_id, orderId: o.id, description: 'Payable reversed (cancel)' });
    }
    ctx.json(200, { order: orderShape(db, db.prepare('SELECT * FROM orders WHERE id=?').get(o.id)), refund });
  }, { auth: true });

  register('GET', '/api/v1/orders/:id/invoice', (ctx) => {
    const o = ownOrder(ctx);
    const s = getSettings(db);
    const shaped = orderShape(db, o);
    const rupees = (p) => `₹${(p / 100).toFixed(2)}`;
    const rows = shaped.items.map((i) => `<tr><td>${esc(i.product_name)}<br><small>SKU ${esc(i.sku)} · GST ${i.gst_bps / 100}%${i.gst_inclusive ? ' incl.' : ' excl.'}</small></td><td>${i.qty}</td><td>${rupees(i.unit_price_paise)}</td><td>${rupees(i.line_tax_paise)}</td><td>${rupees(i.line_total_paise)}</td></tr>`).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${esc(o.order_number)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:800px;margin:40px auto;padding:0 20px;color:#111}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:left}.r{text-align:right}@media print{button{display:none}}</style></head>
<body><h1>${esc(s.store_name)}</h1><p>${esc(s.store_address || '')}${s.gstin ? `<br>GSTIN: ${esc(s.gstin)}` : ''}</p>
<h2>Tax Invoice — ${esc(o.order_number)}</h2><p>Date: ${esc(o.created_at.slice(0, 10))}<br>Billed to: ${esc(shaped.address.name || '')}, ${esc(shaped.address.line1 || '')}, ${esc(shaped.address.city || '')} ${esc(shaped.address.pincode || '')}<br>Payment: ${esc(o.payment_method)} (${esc(o.payment_status)})</p>
<table><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>GST amount</th><th>Line total</th></tr>${rows}</table>
<p class="r">Subtotal: ${rupees(o.subtotal_paise)}<br>Discount: −${rupees(o.discount_paise)}<br>GST (total breakup): ${rupees(o.tax_paise)}<br>Shipping: ${rupees(o.shipping_paise)}<br><strong>Total: ${rupees(o.total_paise)}</strong></p>
<p class="muted">Use your browser's Print (Ctrl/Cmd+P) to save as PDF.</p></body></html>`;
    ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    ctx.res.end(html);
  }, { auth: true });

  // ---- returns (customer) ----
  register('POST', '/api/v1/orders/:id/returns', (ctx) => {
    const o = ownOrder(ctx);
    requireFields(ctx.body, ['order_item_id', 'reason']);
    if (o.status !== 'delivered') throw bad('Returns are only possible after delivery');
    const windowDays = getSettings(db).return_window_days ?? 7;
    const deliveredAt = o.delivered_at || o.updated_at;
    if (Date.now() - new Date(deliveredAt).getTime() > windowDays * 864e5) throw bad(`Return window of ${windowDays} days has passed`);
    const item = db.prepare('SELECT * FROM order_items WHERE id=? AND order_id=?').get(ctx.body.order_item_id, o.id);
    if (!item) throw notFound('Order item not found');
    if (db.prepare("SELECT id FROM returns WHERE order_item_id=? AND status NOT IN ('rejected','cancelled')").get(item.id)) throw bad('A return already exists for this item');
    const rid = id();
    db.prepare('INSERT INTO returns(id,order_id,order_item_id,customer_id,seller_id,reason,details,status,refund_amount_paise,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(rid, o.id, item.id, ctx.user.id, item.seller_id, ctx.body.reason, ctx.body.details || null, 'requested', item.line_total_paise, now(), now());
    orderEvent(db, o.id, 'return_requested', `Return requested: ${ctx.body.reason}`, ctx.user.id);
    ctx.json(201, { return: db.prepare('SELECT * FROM returns WHERE id=?').get(rid) });
  }, { auth: true });
  register('GET', '/api/v1/account/returns', (ctx) => {
    ctx.json(200, { returns: db.prepare('SELECT r.*,o.order_number FROM returns r JOIN orders o ON o.id=r.order_id WHERE r.customer_id=? ORDER BY r.created_at DESC').all(ctx.user.id) });
  }, { auth: true });

  // ---- seller orders / fulfilment (own items only) ----
  register('GET', '/api/v1/seller/orders', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const orderIds = db.prepare('SELECT DISTINCT order_id FROM order_items WHERE seller_id=?').all(seller.id).map((r) => r.order_id);
    const orders = orderIds.map((oid) => {
      const o = db.prepare('SELECT * FROM orders WHERE id=?').get(oid);
      const shaped = orderShape(db, o);
      shaped.items = shaped.items.filter((i) => i.seller_id === seller.id);
      delete shaped.payments;
      return shaped;
    }).sort((a, b) => b.created_at.localeCompare(a.created_at));
    ctx.json(200, { orders });
  }, { auth: true });
  register('PATCH', '/api/v1/seller/order-items/:id/fulfilment', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const item = db.prepare('SELECT * FROM order_items WHERE id=? AND seller_id=?').get(ctx.params.id, seller.id);
    if (!item) throw notFound('Order item not found');
    const status = ctx.body.fulfilment_status;
    if (!['processing', 'packed', 'shipped', 'out_for_delivery', 'delivered'].includes(status)) throw bad('Invalid fulfilment status');
    db.prepare('UPDATE order_items SET fulfilment_status=? WHERE id=?').run(status, item.id);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(item.order_id);
    const all = db.prepare('SELECT fulfilment_status FROM order_items WHERE order_id=?').all(order.id);
    // Advance the whole order only when every item reached that stage.
    const rank = { pending: 0, processing: 1, packed: 2, shipped: 3, out_for_delivery: 4, delivered: 5, cancelled: -1 };
    const minRank = Math.min(...all.map((a) => rank[a.fulfilment_status] ?? 0));
    const target = Object.keys(rank).find((k) => rank[k] === minRank);
    let updated = order;
    if (target && rank[target] > (rank[order.status] ?? 0) && ['processing', 'packed', 'shipped', 'out_for_delivery', 'delivered'].includes(target)) {
      try { updated = transitionOrder(db, order, target, ctx.user.id, `Seller updated fulfilment to ${target}`); } catch { /* partial states stay */ }
    }
    audit(db, ctx.user.id, 'order_item.fulfilment', 'order_item', item.id, { status });
    ctx.json(200, { item: db.prepare('SELECT * FROM order_items WHERE id=?').get(item.id), order_status: updated.status });
  }, { auth: true });

  // ---- shipments (manual courier; Shiprocket awaiting credentials) ----
  const createShipment = (ctx, sellerId) => {
    requireFields(ctx.body, ['order_id', 'carrier']);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(ctx.body.order_id);
    if (!order) throw notFound('Order not found');
    if (sellerId && !db.prepare('SELECT 1 FROM order_items WHERE order_id=? AND seller_id=?').get(order.id, sellerId)) throw forbidden('Not your order');
    const sid = id();
    tx(db, () => {
      db.prepare('INSERT INTO shipments(id,order_id,seller_id,carrier,awb,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(sid, order.id, sellerId, ctx.body.carrier, ctx.body.awb || null, ctx.body.status || 'created', now(), now());
      db.prepare('INSERT INTO shipment_events(id,shipment_id,status,location,message,created_at) VALUES(?,?,?,?,?,?)')
        .run(id(), sid, ctx.body.status || 'created', ctx.body.location || null, ctx.body.message || 'Shipment created', now());
    });
    audit(db, ctx.user.id, 'shipment.create', 'shipment', sid);
    ctx.json(201, { shipment: db.prepare('SELECT * FROM shipments WHERE id=?').get(sid) });
  };
  register('POST', '/api/v1/seller/shipments', (ctx) => createShipment(ctx, requireApprovedSeller(db, ctx.user).id), { auth: true });
  register('POST', '/api/v1/admin/shipments', (ctx) => createShipment(ctx, null), { auth: ['admin'] });
  register('POST', '/api/v1/shipments/:id/events', (ctx) => {
    const shipment = db.prepare('SELECT * FROM shipments WHERE id=?').get(ctx.params.id);
    if (!shipment) throw notFound('Shipment not found');
    if (ctx.user.role !== 'admin') {
      const seller = requireApprovedSeller(db, ctx.user);
      if (shipment.seller_id !== seller.id) throw forbidden('Not your shipment');
    }
    requireFields(ctx.body, ['status']);
    tx(db, () => {
      db.prepare('UPDATE shipments SET status=?,updated_at=? WHERE id=?').run(ctx.body.status, now(), shipment.id);
      db.prepare('INSERT INTO shipment_events(id,shipment_id,status,location,message,created_at) VALUES(?,?,?,?,?,?)')
        .run(id(), shipment.id, ctx.body.status, ctx.body.location || null, ctx.body.message || ctx.body.status, now());
    });
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(shipment.order_id);
    const map = { dispatched: 'shipped', in_transit: 'shipped', out_for_delivery: 'out_for_delivery', delivered: 'delivered', delivery_failed: 'delivery_failed' };
    if (map[ctx.body.status] && order.status !== map[ctx.body.status]) {
      try { transitionOrder(db, order, map[ctx.body.status], ctx.user.id, `Shipment ${ctx.body.status.replace(/_/g, ' ')}`); } catch { /* keep shipment event */ }
    }
    ctx.json(201, { shipment: db.prepare('SELECT * FROM shipments WHERE id=?').get(shipment.id) });
  }, { auth: true });

  // ---- Razorpay adapter (awaiting credentials until keys are set) ----
  register('POST', '/api/v1/orders/:id/razorpay/create', async (ctx) => {
    const o = ownOrder(ctx);
    if (!integrations().razorpay.configured)
      throw new ApiError(503, 'not_configured', 'Razorpay is awaiting credentials (RAZORPAY_KEY_ID/SECRET). Online payment is not operational.');
    const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    const resp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: o.total_paise, currency: 'INR', receipt: o.order_number, notes: { order_id: o.id } }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new ApiError(502, 'gateway_error', data?.error?.description || 'Razorpay order creation failed');
    db.prepare("UPDATE payments SET provider_order_id=?,updated_at=? WHERE order_id=? AND provider='razorpay'").run(data.id, now(), o.id);
    ctx.json(200, { razorpay_order_id: data.id, key_id: process.env.RAZORPAY_KEY_ID, amount_paise: o.total_paise, currency: 'INR' });
  }, { auth: true });

  register('POST', '/api/v1/payments/razorpay/verify', (ctx) => {
    if (!process.env.RAZORPAY_KEY_SECRET) throw new ApiError(503, 'not_configured', 'Razorpay is awaiting credentials.');
    requireFields(ctx.body, ['razorpay_order_id', 'razorpay_payment_id', 'razorpay_signature']);
    const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${ctx.body.razorpay_order_id}|${ctx.body.razorpay_payment_id}`).digest('hex');
    const ok = expected.length === String(ctx.body.razorpay_signature).length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(ctx.body.razorpay_signature)));
    if (!ok) throw bad('Payment signature verification failed');
    const payment = db.prepare('SELECT * FROM payments WHERE provider_order_id=?').get(ctx.body.razorpay_order_id);
    if (!payment) throw notFound('Payment not found');
    markPaid(db, payment, ctx.body.razorpay_payment_id);
    ctx.json(200, { ok: true, order_id: payment.order_id });
  }, { auth: true });

  // Webhook: HMAC over the raw body + idempotency by event id. Browser
  // redirects never establish payment success; only this (or verify) does.
  register('POST', '/api/v1/webhooks/razorpay', (ctx) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) throw new ApiError(503, 'not_configured', 'Razorpay webhook secret not configured (awaiting credentials).');
    const signature = String(ctx.req.headers['x-razorpay-signature'] || '');
    const expected = crypto.createHmac('sha256', secret).update(ctx.raw).digest('hex');
    const ok = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    if (!ok) throw new ApiError(400, 'bad_signature', 'Webhook signature verification failed');
    const payload = JSON.parse(ctx.raw.toString('utf8') || '{}');
    const eventId = String(ctx.req.headers['x-razorpay-event-id'] || payload.id || sha256(ctx.raw.toString('utf8')));
    const existing = db.prepare("SELECT id FROM webhook_events WHERE provider='razorpay' AND event_id=?").get(eventId);
    if (existing) return ctx.json(200, { ok: true, duplicate: true });
    tx(db, () => {
      db.prepare('INSERT INTO webhook_events(id,provider,event_id,event_type,payload_json,processed_at,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(id(), 'razorpay', eventId, payload.event || null, JSON.stringify(payload), now(), now());
      const entity = payload?.payload?.payment?.entity;
      if (entity && ['payment.captured', 'order.paid'].includes(payload.event)) {
        let payment = db.prepare('SELECT * FROM payments WHERE provider_order_id=?').get(entity.order_id);
        if (!payment && entity.notes?.order_id) payment = db.prepare("SELECT * FROM payments WHERE order_id=? AND provider='razorpay'").get(entity.notes.order_id);
        if (payment) markPaid(db, payment, entity.id);
      }
      if (entity && payload.event === 'payment.failed') {
        const payment = db.prepare('SELECT * FROM payments WHERE provider_order_id=?').get(entity.order_id);
        if (payment) {
          db.prepare("UPDATE payments SET status='failed',updated_at=? WHERE id=?").run(now(), payment.id);
          db.prepare("UPDATE orders SET payment_status='failed',updated_at=? WHERE id=?").run(now(), payment.order_id);
        }
      }
    });
    ctx.json(200, { ok: true });
  }, { csrfExempt: true });
}
export function markPaid(db, payment, providerPaymentId) {
  if (payment.status === 'paid') return;
  tx(db, () => {
    db.prepare("UPDATE payments SET status='paid',provider_payment_id=?,updated_at=? WHERE id=?").run(providerPaymentId || null, now(), payment.id);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(payment.order_id);
    db.prepare("UPDATE orders SET payment_status='paid',status=?,updated_at=? WHERE id=?")
      .run(order.status === 'payment_pending' ? 'confirmed' : order.status, now(), order.id);
    orderEvent(db, order.id, 'payment_confirmed', 'Payment confirmed by gateway', null);
  });
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(payment.order_id);
  if (order.customer_id) notify(db, order.customer_id, 'payment_confirmation', `Payment received for ${order.order_number}`, '');
}

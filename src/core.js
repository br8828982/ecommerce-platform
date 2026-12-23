import { id, now, parseJson, bad, notFound } from './util.js';
import { getSettings } from './db.js';
import { computeTotals } from './pricing.js';

export function audit(db, actorId, action, entity, entityId, details) {
  db.prepare('INSERT INTO audit_log(id,actor_id,action,entity,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(id(), actorId || null, action, entity || null, entityId || null, details ? JSON.stringify(details) : null, now());
}
export function integrations() {
  const rz = !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  return {
    razorpay: { configured: rz, status: rz ? 'configured' : 'awaiting credentials', needs: 'RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET' },
    shiprocket: { configured: !!process.env.SHIPROCKET_EMAIL, status: process.env.SHIPROCKET_EMAIL ? 'configured' : 'awaiting credentials', needs: 'SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD (manual courier works now)' },
    email: { configured: !!process.env.SMTP_HOST, status: process.env.SMTP_HOST ? 'configured' : 'awaiting credentials', needs: 'SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM' },
    sms: { configured: !!process.env.SMS_PROVIDER_KEY, status: process.env.SMS_PROVIDER_KEY ? 'configured' : 'awaiting credentials', needs: 'SMS provider API key (e.g. MSG91/Twilio)' },
    whatsapp: { configured: !!process.env.WHATSAPP_TOKEN, status: process.env.WHATSAPP_TOKEN ? 'configured' : 'awaiting credentials', needs: 'WhatsApp Business API token + phone number id' },
    google_oauth: { configured: !!process.env.GOOGLE_CLIENT_ID, status: process.env.GOOGLE_CLIENT_ID ? 'configured' : 'awaiting credentials', needs: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET' },
    cod: { configured: true, status: 'operational' },
    manual_courier: { configured: true, status: 'operational' },
    in_app_notifications: { configured: true, status: 'operational' },
  };
}
// Notification outbox: in-app rows are deliverable now; email/SMS/WhatsApp
// rows are queued and the worker marks them awaiting_provider until a
// provider is configured. Nothing is ever faked as sent.
export function notify(db, userId, eventType, title, body) {
  if (!userId) return;
  const t = now();
  const ins = db.prepare('INSERT INTO notifications(id,user_id,channel,event_type,title,body,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)');
  ins.run(id(), userId, 'in_app', eventType, title, body || '', 'sent', t, t);
  ins.run(id(), userId, 'email', eventType, title, body || '', 'queued', t, t);
}
export function processOutbox(db) {
  const cfg = integrations();
  const rows = db.prepare("SELECT * FROM notifications WHERE channel!='in_app' AND status IN ('queued','failed') AND attempts<5 LIMIT 100").all();
  let processed = 0;
  for (const r of rows) {
    const provider = r.channel === 'email' ? cfg.email : r.channel === 'sms' ? cfg.sms : cfg.whatsapp;
    if (!provider.configured) {
      db.prepare("UPDATE notifications SET status='awaiting_provider',last_error=?,attempts=attempts+1,updated_at=? WHERE id=?")
        .run(`${r.channel} provider awaiting credentials`, now(), r.id);
    } else {
      // Provider credentials exist but the Stage B sender is not wired yet;
      // keep queued honestly rather than claiming delivery.
      db.prepare("UPDATE notifications SET status='awaiting_provider',last_error='provider sender not yet enabled (Stage B)',attempts=attempts+1,updated_at=? WHERE id=?").run(now(), r.id);
    }
    processed++;
  }
  db.prepare("UPDATE notifications SET status='dead' WHERE status IN ('queued','failed') AND attempts>=5").run();
  // Abandoned-cart marking.
  const hours = getSettings(db).abandoned_cart_hours ?? 24;
  const cutoff = new Date(Date.now() - hours * 36e5).toISOString();
  const carts = db.prepare('SELECT c.id FROM carts c WHERE c.abandoned_at IS NULL AND c.updated_at<? AND EXISTS(SELECT 1 FROM cart_items WHERE cart_id=c.id)').all(cutoff);
  for (const c of carts) db.prepare('UPDATE carts SET abandoned_at=? WHERE id=?').run(now(), c.id);
  return { processed, abandonedCarts: carts.length };
}

// ---- inventory ----
// Rule: stock is reserved at checkout (reserved += qty), decremented from
// on_hand when the order ships (or is delivered, whichever comes first),
// released back on cancellation, restocked on completed return.
export function variantStock(db, variantId) {
  const r = db.prepare('SELECT COALESCE(SUM(on_hand),0) oh, COALESCE(SUM(reserved),0) res FROM inventory WHERE variant_id=?').get(variantId);
  return { on_hand: r.oh, reserved: r.res, available: r.oh - r.res };
}
export function reserveStock(db, variantId, qty, orderId, actorId) {
  const rows = db.prepare('SELECT * FROM inventory WHERE variant_id=? AND on_hand-reserved>0 ORDER BY on_hand-reserved DESC').all(variantId);
  let remaining = qty;
  for (const row of rows) {
    if (!remaining) break;
    const take = Math.min(remaining, row.on_hand - row.reserved);
    const res = db.prepare('UPDATE inventory SET reserved=reserved+?,updated_at=? WHERE id=? AND on_hand-reserved>=?').run(take, now(), row.id, take);
    if (!res.changes) throw bad('Insufficient stock');
    db.prepare('INSERT INTO inventory_movements(id,variant_id,warehouse_id,type,qty_delta,reserved_delta,reason,ref_type,ref_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id(), variantId, row.warehouse_id, 'reserve', 0, take, 'checkout reservation', 'order', orderId, actorId || null, now());
    remaining -= take;
  }
  if (remaining > 0) throw bad('Insufficient stock for one or more items');
}
function applyMovements(db, orderId, fromType, apply, newType) {
  const moves = db.prepare('SELECT * FROM inventory_movements WHERE ref_type=? AND ref_id=? AND type=?').all('order', orderId, fromType);
  for (const m of moves) apply(m);
  return moves.length;
}
export function releaseReservation(db, orderId, actorId) {
  if (db.prepare("SELECT 1 FROM inventory_movements WHERE ref_type='order' AND ref_id=? AND type IN ('release','ship')").get(orderId)) return;
  applyMovements(db, orderId, 'reserve', (m) => {
    db.prepare('UPDATE inventory SET reserved=MAX(0,reserved-?),updated_at=? WHERE variant_id=? AND warehouse_id=?').run(m.reserved_delta, now(), m.variant_id, m.warehouse_id);
    db.prepare('INSERT INTO inventory_movements(id,variant_id,warehouse_id,type,qty_delta,reserved_delta,reason,ref_type,ref_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id(), m.variant_id, m.warehouse_id, 'release', 0, -m.reserved_delta, 'order cancelled', 'order', orderId, actorId || null, now());
  });
}
export function shipReservation(db, orderId, actorId) {
  if (db.prepare("SELECT 1 FROM inventory_movements WHERE ref_type='order' AND ref_id=? AND type IN ('release','ship')").get(orderId)) return;
  applyMovements(db, orderId, 'reserve', (m) => {
    db.prepare('UPDATE inventory SET on_hand=MAX(0,on_hand-?),reserved=MAX(0,reserved-?),updated_at=? WHERE variant_id=? AND warehouse_id=?')
      .run(m.reserved_delta, m.reserved_delta, now(), m.variant_id, m.warehouse_id);
    db.prepare('INSERT INTO inventory_movements(id,variant_id,warehouse_id,type,qty_delta,reserved_delta,reason,ref_type,ref_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id(), m.variant_id, m.warehouse_id, 'ship', -m.reserved_delta, -m.reserved_delta, 'order shipped', 'order', orderId, actorId || null, now());
  });
}

// ---- catalogue shaping ----
export function productShape(db, p) {
  const variants = db.prepare('SELECT * FROM product_variants WHERE product_id=? AND is_active=1 ORDER BY created_at').all(p.id)
    .map((v) => ({ ...v, attributes: parseJson(v.attributes_json, {}), effective_price_paise: v.price_paise ?? p.price_paise, effective_mrp_paise: v.mrp_paise ?? p.mrp_paise, stock: variantStock(db, v.id) }));
  const images = db.prepare('SELECT * FROM product_images WHERE product_id=? ORDER BY sort_order,created_at').all(p.id);
  const rating = db.prepare("SELECT COALESCE(AVG(rating),0) avg,COUNT(*) cnt FROM reviews WHERE product_id=? AND status='published'").get(p.id);
  const seller = p.seller_id ? db.prepare('SELECT id,business_name FROM sellers WHERE id=?').get(p.seller_id) : null;
  const category = p.category_id ? db.prepare('SELECT id,name,slug FROM categories WHERE id=?').get(p.category_id) : null;
  const brand = p.brand_id ? db.prepare('SELECT id,name,slug FROM brands WHERE id=?').get(p.brand_id) : null;
  const available = variants.reduce((s, v) => s + Math.max(0, v.stock.available), 0);
  return { ...p, variants, images, rating: Math.round(rating.avg * 10) / 10, review_count: rating.cnt, seller, category, brand, available_stock: available,
    discount_percent: p.mrp_paise > p.price_paise ? Math.round(((p.mrp_paise - p.price_paise) * 100) / p.mrp_paise) : 0 };
}
export function getActiveProduct(db, slugOrId) {
  const p = db.prepare("SELECT * FROM products WHERE (slug=? OR id=?) AND status='active' AND deleted_at IS NULL").get(slugOrId, slugOrId);
  if (!p) throw notFound('Product not found');
  return p;
}

// ---- cart ----
export function cartLines(db, cartId) {
  return db.prepare(`SELECT ci.id cart_item_id,ci.qty,v.id variant_id,v.sku,v.attributes_json,v.price_paise v_price,v.mrp_paise v_mrp,
    p.id product_id,p.name product_name,p.slug,p.price_paise p_price,p.mrp_paise p_mrp,p.gst_bps,p.gst_inclusive,p.seller_id,p.category_id,p.status
    FROM cart_items ci JOIN product_variants v ON v.id=ci.variant_id JOIN products p ON p.id=v.product_id WHERE ci.cart_id=?`).all(cartId)
    .map((r) => ({ ...r, attributes: parseJson(r.attributes_json, {}), unit_price_paise: r.v_price ?? r.p_price, mrp_paise: r.v_mrp ?? r.p_mrp, available: variantStock(db, r.variant_id).available,
      image: db.prepare('SELECT url FROM product_images WHERE product_id=? ORDER BY sort_order LIMIT 1').get(r.product_id)?.url || null }));
}
export function validateCoupon(db, code, subtotal, userId) {
  if (!code) return null;
  const c = db.prepare('SELECT * FROM coupons WHERE code=? AND is_active=1').get(String(code).toUpperCase());
  if (!c) throw bad('Invalid coupon code');
  const t = now();
  if (c.starts_at && c.starts_at > t) throw bad('Coupon not yet active');
  if (c.ends_at && c.ends_at < t) throw bad('Coupon expired');
  if (subtotal < c.min_order_paise) throw bad(`Coupon needs a minimum order of ₹${(c.min_order_paise / 100).toFixed(2)}`);
  if (c.usage_limit && c.used_count >= c.usage_limit) throw bad('Coupon usage limit reached');
  if (c.per_user_limit && userId) {
    const used = db.prepare('SELECT COUNT(*) n FROM coupon_redemptions WHERE coupon_id=? AND user_id=?').get(c.id, userId).n;
    if (used >= c.per_user_limit) throw bad('You have already used this coupon the maximum number of times');
  }
  return c;
}
export function cartSummary(db, cartId, couponCode, userId) {
  const lines = cartLines(db, cartId);
  const settings = getSettings(db);
  const subtotal = lines.reduce((s, l) => s + l.unit_price_paise * l.qty, 0);
  const coupon = couponCode ? validateCoupon(db, couponCode, subtotal, userId) : null;
  const totals = computeTotals(lines, coupon, settings);
  return { items: totals.lines, coupon: coupon ? { code: coupon.code, type: coupon.type, value: coupon.value } : null,
    subtotal_paise: totals.subtotal_paise, discount_paise: totals.discount_paise, tax_paise: totals.tax_paise,
    shipping_paise: totals.shipping_paise, total_paise: totals.total_paise, settings: { currency: settings.currency, free_shipping_above_paise: settings.free_shipping_above_paise } };
}

// ---- orders / finance ----
export function orderShape(db, o, { includeItems = true } = {}) {
  const out = { ...o, address: parseJson(o.address_json, {}) };
  delete out.address_json;
  if (includeItems) {
    out.items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id)
      .map((i) => ({ ...i, attributes: parseJson(i.variant_attributes_json, {}) }));
    out.events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY created_at').all(o.id);
    out.shipments = db.prepare('SELECT * FROM shipments WHERE order_id=? ORDER BY created_at').all(o.id)
      .map((s) => ({ ...s, events: db.prepare('SELECT * FROM shipment_events WHERE shipment_id=? ORDER BY created_at').all(s.id) }));
    out.payments = db.prepare('SELECT id,provider,provider_order_id,provider_payment_id,amount_paise,status,created_at FROM payments WHERE order_id=?').all(o.id);
    out.refunds = db.prepare('SELECT * FROM refunds WHERE order_id=? ORDER BY created_at').all(o.id);
    out.returns = db.prepare('SELECT * FROM returns WHERE order_id=? ORDER BY created_at').all(o.id);
  }
  return out;
}
export function orderEvent(db, orderId, status, message, actorId) {
  db.prepare('INSERT INTO order_events(id,order_id,status,message,actor_id,created_at) VALUES(?,?,?,?,?,?)')
    .run(id(), orderId, status, message || status, actorId || null, now());
}
// Append-only ledger. amount_paise is signed from the named party's view:
// sale/commission/tax/shipping = platform revenue (+), seller_payable =
// amount owed to that seller (+ owed, negative = reversal), refund/payout
// negative outflows. Rows are never updated except settlement_id assignment.
export function ledger(db, type, amountPaise, { sellerId = null, orderId = null, description = '' } = {}) {
  db.prepare('INSERT INTO ledger_entries(id,type,seller_id,order_id,amount_paise,description,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(id(), type, sellerId, orderId, Math.round(amountPaise), description, now());
}
export function createRefund(db, order, amountPaise, reason, returnId, actorId) {
  const payment = db.prepare("SELECT * FROM payments WHERE order_id=? AND status IN ('paid','captured','collected') ORDER BY created_at DESC").get(order.id);
  const refundId = id();
  const provider = payment?.provider || order.payment_method;
  db.prepare('INSERT INTO refunds(id,order_id,payment_id,return_id,amount_paise,reason,status,provider,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(refundId, order.id, payment?.id || null, returnId || null, amountPaise, reason || '', 'initiated', provider, now(), now());
  ledger(db, 'refund', -amountPaise, { orderId: order.id, description: `Refund ${reason || ''}`.trim() });
  audit(db, actorId, 'refund.create', 'refund', refundId, { order_id: order.id, amount_paise: amountPaise });
  if (order.customer_id) notify(db, order.customer_id, 'refund', 'Refund initiated', `₹${(amountPaise / 100).toFixed(2)} refund initiated for order ${order.order_number}`);
  return db.prepare('SELECT * FROM refunds WHERE id=?').get(refundId);
}
export function sellerForUser(db, userId) {
  return db.prepare('SELECT * FROM sellers WHERE user_id=?').get(userId) || null;
}
export function requireApprovedSeller(db, user) {
  const s = sellerForUser(db, user.id);
  if (!s || s.status !== 'approved') { const e = new Error('Approved seller account required'); e.status = 403; e.code = 'forbidden'; throw e; }
  return s;
}

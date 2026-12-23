import { id, now, bad, notFound, forbidden, requireFields, int, pagination, toCsv } from '../util.js';
import { audit, notify, orderShape, orderEvent, ledger, createRefund, requireApprovedSeller } from '../core.js';
import { getSettings, tx } from '../db.js';
import { transitionOrder } from './commerce.js';

export function registerAdmin(register, { db }) {
  const admin = { auth: ['admin'] };

  register('GET', '/api/v1/admin/dashboard', (ctx) => {
    const from = ctx.query.from || '1970-01-01';
    const to = ctx.query.to || '9999-12-31';
    const one = (sql, ...a) => db.prepare(sql).get(...a).v;
    const range = 'created_at>=? AND created_at<=?';
    ctx.json(200, {
      revenue_paise: one(`SELECT COALESCE(SUM(total_paise),0) v FROM orders WHERE status!='cancelled' AND ${range}`, from, to),
      gmv_paise: one(`SELECT COALESCE(SUM(subtotal_paise),0) v FROM orders WHERE status!='cancelled' AND ${range}`, from, to),
      refunds_paise: one(`SELECT COALESCE(SUM(amount_paise),0) v FROM refunds WHERE ${range}`, from, to),
      commission_paise: one(`SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE type='commission' AND ${range}`, from, to),
      orders_total: one(`SELECT COUNT(*) v FROM orders WHERE ${range}`, from, to),
      orders_by_status: db.prepare(`SELECT status,COUNT(*) n FROM orders WHERE ${range} GROUP BY status`).all(from, to),
      customers: one("SELECT COUNT(*) v FROM users WHERE role='customer' AND deleted_at IS NULL"),
      sellers: one('SELECT COUNT(*) v FROM sellers'),
      sellers_pending: one("SELECT COUNT(*) v FROM sellers WHERE status='pending'"),
      products: one('SELECT COUNT(*) v FROM products WHERE deleted_at IS NULL'),
      products_pending: one("SELECT COUNT(*) v FROM products WHERE status='pending' AND deleted_at IS NULL"),
      low_stock: one('SELECT COUNT(*) v FROM inventory WHERE on_hand-reserved<=reorder_level AND on_hand-reserved>0'),
      out_of_stock: one('SELECT COUNT(*) v FROM inventory WHERE on_hand-reserved<=0'),
      seller_payable_paise: one("SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE type='seller_payable' AND settlement_id IS NULL"),
      sales_by_day: db.prepare(`SELECT substr(created_at,1,10) day,COUNT(*) orders,COALESCE(SUM(total_paise),0) revenue_paise
        FROM orders WHERE status!='cancelled' AND ${range} GROUP BY day ORDER BY day DESC LIMIT 30`).all(from, to).reverse(),
      recent_orders: db.prepare('SELECT id,order_number,status,payment_status,payment_method,total_paise,customer_name,created_at FROM orders ORDER BY created_at DESC LIMIT 10').all(),
      best_sellers: db.prepare(`SELECT product_name,SUM(qty) qty,SUM(line_total_paise) revenue_paise FROM order_items GROUP BY product_id,product_name ORDER BY qty DESC LIMIT 10`).all(),
      top_categories: db.prepare(`SELECT c.name,COALESCE(SUM(oi.line_total_paise),0) revenue_paise,COALESCE(SUM(oi.qty),0) qty
        FROM categories c LEFT JOIN products p ON p.category_id=c.id LEFT JOIN order_items oi ON oi.product_id=p.id
        GROUP BY c.id ORDER BY revenue_paise DESC LIMIT 10`).all(),
    });
  }, admin);

  // ---- orders ----
  register('GET', '/api/v1/admin/orders', (ctx) => {
    const where = ['1=1'], args = [];
    if (ctx.query.status) { where.push('status=?'); args.push(ctx.query.status); }
    if (ctx.query.q) { where.push('(order_number LIKE ? OR customer_name LIKE ? OR email LIKE ? OR phone LIKE ?)'); const l = `%${ctx.query.q}%`; args.push(l, l, l, l); }
    const { page, pageSize, offset } = pagination(ctx.query);
    const total = db.prepare(`SELECT COUNT(*) n FROM orders WHERE ${where.join(' AND ')}`).get(...args).n;
    const rows = db.prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
    ctx.json(200, { orders: rows.map((o) => orderShape(db, o)), total, page, pageSize });
  }, admin);
  register('GET', '/api/v1/admin/orders/:id', (ctx) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=? OR order_number=?').get(ctx.params.id, ctx.params.id);
    if (!o) throw notFound('Order not found');
    ctx.json(200, { order: orderShape(db, o) });
  }, admin);
  register('PATCH', '/api/v1/admin/orders/:id/status', (ctx) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(ctx.params.id);
    if (!o) throw notFound('Order not found');
    requireFields(ctx.body, ['status']);
    const updated = transitionOrder(db, o, ctx.body.status, ctx.user.id, ctx.body.message);
    audit(db, ctx.user.id, 'order.status', 'order', o.id, { status: ctx.body.status });
    ctx.json(200, { order: orderShape(db, updated) });
  }, admin);
  register('POST', '/api/v1/admin/orders/:id/collect-cod', (ctx) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(ctx.params.id);
    if (!o) throw notFound('Order not found');
    if (o.payment_method !== 'cod') throw bad('Not a COD order');
    if (o.payment_status === 'paid') throw bad('COD already collected');
    tx(db, () => {
      db.prepare("UPDATE payments SET status='paid',updated_at=? WHERE order_id=? AND provider='cod'").run(now(), o.id);
      db.prepare("UPDATE orders SET payment_status='paid',updated_at=? WHERE id=?").run(now(), o.id);
      orderEvent(db, o.id, 'payment_confirmed', 'COD cash collected', ctx.user.id);
    });
    audit(db, ctx.user.id, 'order.collect_cod', 'order', o.id);
    ctx.json(200, { order: orderShape(db, db.prepare('SELECT * FROM orders WHERE id=?').get(o.id)) });
  }, admin);
  register('POST', '/api/v1/admin/orders/:id/refunds', (ctx) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(ctx.params.id);
    if (!o) throw notFound('Order not found');
    const amount = int(ctx.body.amount_paise);
    if (amount <= 0 || amount > o.total_paise) throw bad('amount_paise must be within order total');
    const refund = createRefund(db, o, amount, ctx.body.reason || 'Admin refund', null, ctx.user.id);
    ctx.json(201, { refund });
  }, admin);
  register('PATCH', '/api/v1/admin/refunds/:id', (ctx) => {
    const refund = db.prepare('SELECT * FROM refunds WHERE id=?').get(ctx.params.id);
    if (!refund) throw notFound('Refund not found');
    const status = ctx.body.status;
    if (!['initiated', 'processed', 'failed'].includes(status)) throw bad('Invalid refund status');
    tx(db, () => {
      db.prepare('UPDATE refunds SET status=?,provider_refund_id=?,updated_at=? WHERE id=?').run(status, ctx.body.provider_refund_id || refund.provider_refund_id, now(), refund.id);
      if (status === 'processed') {
        const order = db.prepare('SELECT * FROM orders WHERE id=?').get(refund.order_id);
        const totalRefunded = db.prepare("SELECT COALESCE(SUM(amount_paise),0) v FROM refunds WHERE order_id=? AND status='processed'").get(refund.order_id).v;
        db.prepare('UPDATE orders SET payment_status=?,updated_at=? WHERE id=?')
          .run(totalRefunded >= order.total_paise ? 'refunded' : 'partially_refunded', now(), order.id);
      }
    });
    audit(db, ctx.user.id, 'refund.update', 'refund', refund.id, { status });
    ctx.json(200, { refund: db.prepare('SELECT * FROM refunds WHERE id=?').get(refund.id) });
  }, admin);
  register('GET', '/api/v1/admin/refunds', (ctx) => {
    ctx.json(200, { refunds: db.prepare('SELECT r.*,o.order_number FROM refunds r JOIN orders o ON o.id=r.order_id ORDER BY r.created_at DESC LIMIT 100').all() });
  }, admin);

  // ---- returns flow (admin or owning seller) ----
  register('GET', '/api/v1/admin/returns', (ctx) => {
    ctx.json(200, { returns: db.prepare('SELECT r.*,o.order_number FROM returns r JOIN orders o ON o.id=r.order_id ORDER BY r.created_at DESC LIMIT 100').all() });
  }, admin);
  register('GET', '/api/v1/seller/returns', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    ctx.json(200, { returns: db.prepare('SELECT r.*,o.order_number FROM returns r JOIN orders o ON o.id=r.order_id WHERE r.seller_id=? ORDER BY r.created_at DESC').all(seller.id) });
  }, { auth: true });
  register('PATCH', '/api/v1/returns/:id', (ctx) => {
    const ret = db.prepare('SELECT * FROM returns WHERE id=?').get(ctx.params.id);
    if (!ret) throw notFound('Return not found');
    if (ctx.user.role !== 'admin') {
      const seller = requireApprovedSeller(db, ctx.user);
      if (ret.seller_id !== seller.id) throw forbidden('Not your return');
    }
    const status = ctx.body.status;
    const flow = { requested: ['approved', 'rejected'], approved: ['picked_up', 'completed'], picked_up: ['quality_inspection', 'completed'],
      quality_inspection: ['completed', 'rejected'], completed: [], rejected: [] };
    if (!(flow[ret.status] || []).includes(status)) throw bad(`Cannot move return from ${ret.status} to ${status}`);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(ret.order_id);
    const item = db.prepare('SELECT * FROM order_items WHERE id=?').get(ret.order_item_id);
    tx(db, () => {
      db.prepare('UPDATE returns SET status=?,updated_at=? WHERE id=?').run(status, now(), ret.id);
      orderEvent(db, ret.order_id, `return_${status}`, `Return ${status.replace(/_/g, ' ')}`, ctx.user.id);
      if (status === 'completed') {
        // Restock to the first warehouse that holds this variant (or any warehouse).
        const inv = db.prepare('SELECT * FROM inventory WHERE variant_id=? ORDER BY on_hand DESC').get(item.variant_id);
        const warehouseId = inv?.warehouse_id || db.prepare('SELECT id FROM warehouses WHERE is_active=1 LIMIT 1').get()?.id;
        if (warehouseId && item.variant_id) {
          if (inv) db.prepare('UPDATE inventory SET on_hand=on_hand+?,updated_at=? WHERE id=?').run(item.qty, now(), inv.id);
          else db.prepare('INSERT INTO inventory(id,variant_id,warehouse_id,on_hand,reserved,reorder_level,updated_at) VALUES(?,?,?,?,0,5,?)').run(id(), item.variant_id, warehouseId, item.qty, now());
          db.prepare('INSERT INTO inventory_movements(id,variant_id,warehouse_id,type,qty_delta,reserved_delta,reason,ref_type,ref_id,actor_id,created_at) VALUES(?,?,?,?,?,0,?,?,?,?,?)')
            .run(id(), item.variant_id, warehouseId, 'return_restock', item.qty, 'return completed', 'return', ret.id, ctx.user.id, now());
        }
        if (item.seller_id) ledger(db, 'seller_payable', -(item.line_total_paise - item.commission_paise),
          { sellerId: item.seller_id, orderId: order.id, description: 'Payable reversed (return)' });
      }
    });
    let refund = null;
    if (status === 'completed' && !db.prepare('SELECT id FROM refunds WHERE return_id=?').get(ret.id)) {
      refund = createRefund(db, order, ret.refund_amount_paise || item.line_total_paise, `Return ${ret.reason}`, ret.id, ctx.user.id);
    }
    if (ret.customer_id) notify(db, ret.customer_id, 'return_update', `Return ${status.replace(/_/g, ' ')}`, `Order ${order.order_number}`);
    audit(db, ctx.user.id, 'return.update', 'return', ret.id, { status });
    ctx.json(200, { return: db.prepare('SELECT * FROM returns WHERE id=?').get(ret.id), refund });
  }, { auth: true });

  // ---- customers ----
  register('GET', '/api/v1/admin/customers', (ctx) => {
    const where = ['deleted_at IS NULL'], args = [];
    if (ctx.query.q) { where.push('(name LIKE ? OR email LIKE ? OR phone LIKE ?)'); const l = `%${ctx.query.q}%`; args.push(l, l, l); }
    if (ctx.query.role) { where.push('role=?'); args.push(ctx.query.role); }
    const { page, pageSize, offset } = pagination(ctx.query);
    const rows = db.prepare(`SELECT u.id,u.email,u.phone,u.name,u.role,u.status,u.created_at,
      (SELECT COUNT(*) FROM orders WHERE customer_id=u.id) order_count,
      (SELECT COALESCE(SUM(total_paise),0) FROM orders WHERE customer_id=u.id AND status!='cancelled') lifetime_value_paise
      FROM users u WHERE ${where.join(' AND ')} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
    ctx.json(200, { customers: rows, page, pageSize });
  }, admin);
  register('GET', '/api/v1/admin/customers/:id', (ctx) => {
    const user = db.prepare('SELECT id,email,phone,name,role,status,created_at FROM users WHERE id=?').get(ctx.params.id);
    if (!user) throw notFound('Customer not found');
    const orders = db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC').all(user.id).map((o) => orderShape(db, o));
    const addresses = db.prepare('SELECT * FROM addresses WHERE user_id=?').all(user.id);
    const tickets = db.prepare('SELECT * FROM support_tickets WHERE user_id=? ORDER BY created_at DESC').all(user.id);
    ctx.json(200, { customer: { ...user, lifetime_value_paise: orders.filter((o) => o.status !== 'cancelled').reduce((s, o) => s + o.total_paise, 0) }, orders, addresses, tickets });
  }, admin);
  register('PATCH', '/api/v1/admin/customers/:id/status', (ctx) => {
    if (!['active', 'suspended'].includes(ctx.body.status)) throw bad('status must be active or suspended');
    const r = db.prepare('UPDATE users SET status=?,updated_at=? WHERE id=? AND role!=?').run(ctx.body.status, now(), ctx.params.id, 'admin');
    if (!r.changes) throw notFound('Customer not found');
    if (ctx.body.status === 'suspended') db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=?').run(now(), ctx.params.id);
    audit(db, ctx.user.id, 'customer.status', 'user', ctx.params.id, { status: ctx.body.status });
    ctx.json(200, { ok: true });
  }, admin);

  // ---- sellers ----
  register('GET', '/api/v1/admin/sellers', (ctx) => {
    const where = ['1=1'], args = [];
    if (ctx.query.status) { where.push('s.status=?'); args.push(ctx.query.status); }
    const rows = db.prepare(`SELECT s.*,u.email,u.name user_name,
      (SELECT COUNT(*) FROM products WHERE seller_id=s.id AND deleted_at IS NULL) product_count,
      (SELECT COALESCE(SUM(line_total_paise),0) FROM order_items WHERE seller_id=s.id) sales_paise
      FROM sellers s JOIN users u ON u.id=s.user_id WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC`).all(...args);
    ctx.json(200, { sellers: rows });
  }, admin);
  register('PATCH', '/api/v1/admin/sellers/:id', (ctx) => {
    const seller = db.prepare('SELECT * FROM sellers WHERE id=?').get(ctx.params.id);
    if (!seller) throw notFound('Seller not found');
    tx(db, () => {
      const status = ctx.body.status || seller.status;
      if (!['pending', 'approved', 'rejected', 'suspended'].includes(status)) throw bad('Invalid seller status');
      db.prepare('UPDATE sellers SET status=?,kyc_status=?,commission_bps=?,updated_at=? WHERE id=?')
        .run(status, ctx.body.kyc_status || seller.kyc_status,
          ctx.body.commission_bps !== undefined ? ctx.body.commission_bps : seller.commission_bps, now(), seller.id);
      if (status === 'approved') db.prepare("UPDATE users SET role='seller',updated_at=? WHERE id=? AND role='customer'").run(now(), seller.user_id);
      if (status === 'suspended' || status === 'rejected') db.prepare("UPDATE users SET role='customer',updated_at=? WHERE id=? AND role='seller'").run(now(), seller.user_id);
    });
    audit(db, ctx.user.id, 'seller.update', 'seller', seller.id, ctx.body);
    notify(db, seller.user_id, 'seller_status', `Seller account ${ctx.body.status || 'updated'}`, seller.business_name);
    ctx.json(200, { seller: db.prepare('SELECT * FROM sellers WHERE id=?').get(seller.id) });
  }, admin);

  // ---- coupons / banners ----
  register('GET', '/api/v1/admin/coupons', (ctx) => ctx.json(200, { coupons: db.prepare('SELECT * FROM coupons ORDER BY created_at DESC').all() }), admin);
  register('POST', '/api/v1/admin/coupons', (ctx) => {
    requireFields(ctx.body, ['code', 'type', 'value']);
    if (!['percent', 'fixed'].includes(ctx.body.type)) throw bad('type must be percent (value in bps) or fixed (value in paise)');
    const code = String(ctx.body.code).toUpperCase().trim();
    if (db.prepare('SELECT id FROM coupons WHERE code=?').get(code)) throw bad('Coupon code exists');
    const cid = id();
    db.prepare(`INSERT INTO coupons(id,code,type,value,min_order_paise,max_discount_paise,starts_at,ends_at,usage_limit,per_user_limit,is_active,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(cid, code, ctx.body.type, int(ctx.body.value), int(ctx.body.min_order_paise),
      ctx.body.max_discount_paise ?? null, ctx.body.starts_at || null, ctx.body.ends_at || null,
      ctx.body.usage_limit ?? null, ctx.body.per_user_limit ?? null, ctx.body.is_active === 0 ? 0 : 1, now(), now());
    audit(db, ctx.user.id, 'coupon.create', 'coupon', cid);
    ctx.json(201, { coupon: db.prepare('SELECT * FROM coupons WHERE id=?').get(cid) });
  }, admin);
  register('PATCH', '/api/v1/admin/coupons/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM coupons WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('Coupon not found');
    const b = { ...ex, ...ctx.body };
    db.prepare(`UPDATE coupons SET type=?,value=?,min_order_paise=?,max_discount_paise=?,starts_at=?,ends_at=?,usage_limit=?,per_user_limit=?,is_active=?,updated_at=? WHERE id=?`)
      .run(b.type, int(b.value), int(b.min_order_paise), b.max_discount_paise ?? null, b.starts_at || null, b.ends_at || null,
        b.usage_limit ?? null, b.per_user_limit ?? null, b.is_active ? 1 : 0, now(), ex.id);
    ctx.json(200, { coupon: db.prepare('SELECT * FROM coupons WHERE id=?').get(ex.id) });
  }, admin);
  register('DELETE', '/api/v1/admin/coupons/:id', (ctx) => {
    const r = db.prepare('UPDATE coupons SET is_active=0,updated_at=? WHERE id=?').run(now(), ctx.params.id);
    if (!r.changes) throw notFound('Coupon not found');
    ctx.json(200, { ok: true });
  }, admin);

  register('GET', '/api/v1/admin/banners', (ctx) => ctx.json(200, { banners: db.prepare('SELECT * FROM banners ORDER BY section,sort_order').all() }), admin);
  register('POST', '/api/v1/admin/banners', (ctx) => {
    requireFields(ctx.body, ['title']); const bid = id();
    db.prepare('INSERT INTO banners(id,title,subtitle,image_url,link_url,section,sort_order,is_active,starts_at,ends_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(bid, ctx.body.title, ctx.body.subtitle || null, ctx.body.image_url || null, ctx.body.link_url || null, ctx.body.section || 'hero',
        int(ctx.body.sort_order), ctx.body.is_active === 0 ? 0 : 1, ctx.body.starts_at || null, ctx.body.ends_at || null, now(), now());
    ctx.json(201, { banner: db.prepare('SELECT * FROM banners WHERE id=?').get(bid) });
  }, admin);
  register('PATCH', '/api/v1/admin/banners/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM banners WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('Banner not found');
    const b = { ...ex, ...ctx.body };
    db.prepare('UPDATE banners SET title=?,subtitle=?,image_url=?,link_url=?,section=?,sort_order=?,is_active=?,starts_at=?,ends_at=?,updated_at=? WHERE id=?')
      .run(b.title, b.subtitle || null, b.image_url || null, b.link_url || null, b.section, int(b.sort_order), b.is_active ? 1 : 0, b.starts_at || null, b.ends_at || null, now(), ex.id);
    ctx.json(200, { banner: db.prepare('SELECT * FROM banners WHERE id=?').get(ex.id) });
  }, admin);
  register('DELETE', '/api/v1/admin/banners/:id', (ctx) => {
    const r = db.prepare('DELETE FROM banners WHERE id=?').run(ctx.params.id);
    if (!r.changes) throw notFound('Banner not found');
    ctx.json(200, { ok: true });
  }, admin);

  // ---- finance ----
  register('GET', '/api/v1/admin/finance/summary', (ctx) => {
    const byType = db.prepare('SELECT type,COALESCE(SUM(amount_paise),0) total_paise,COUNT(*) n FROM ledger_entries GROUP BY type').all();
    ctx.json(200, {
      ledger_by_type: byType,
      seller_payable_unpaid_paise: db.prepare("SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE type='seller_payable' AND settlement_id IS NULL").get().v,
      settlements: db.prepare('SELECT st.*,s.business_name FROM settlements st JOIN sellers s ON s.id=st.seller_id ORDER BY st.created_at DESC LIMIT 50').all(),
      payments_by_status: db.prepare('SELECT provider,status,COUNT(*) n,COALESCE(SUM(amount_paise),0) total_paise FROM payments GROUP BY provider,status').all(),
    });
  }, admin);
  register('GET', '/api/v1/admin/finance/ledger', (ctx) => {
    const { page, pageSize, offset } = pagination(ctx.query);
    const where = ['1=1'], args = [];
    if (ctx.query.type) { where.push('type=?'); args.push(ctx.query.type); }
    if (ctx.query.seller_id) { where.push('seller_id=?'); args.push(ctx.query.seller_id); }
    const rows = db.prepare(`SELECT * FROM ledger_entries WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
    ctx.json(200, { entries: rows, page, pageSize });
  }, admin);
  register('GET', '/api/v1/admin/finance/export/orders.csv', (ctx) => {
    const rows = db.prepare('SELECT order_number,status,payment_status,payment_method,subtotal_paise,discount_paise,tax_paise,shipping_paise,total_paise,coupon_code,customer_name,email,phone,created_at FROM orders ORDER BY created_at').all();
    ctx.res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="orders.csv"' });
    ctx.res.end(toCsv(rows, Object.keys(rows[0] || { order_number: '' })));
  }, admin);
  register('GET', '/api/v1/admin/finance/export/ledger.csv', (ctx) => {
    const rows = db.prepare('SELECT id,type,seller_id,order_id,amount_paise,description,settlement_id,created_at FROM ledger_entries ORDER BY created_at').all();
    ctx.res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="ledger.csv"' });
    ctx.res.end(toCsv(rows, ['id', 'type', 'seller_id', 'order_id', 'amount_paise', 'description', 'settlement_id', 'created_at']));
  }, admin);
  // Settlement: sum unpaid seller_payable entries whose orders are paid,
  // assign them to the settlement, record payout ledger entry when paid.
  register('POST', '/api/v1/admin/settlements', (ctx) => {
    requireFields(ctx.body, ['seller_id']);
    const seller = db.prepare('SELECT * FROM sellers WHERE id=?').get(ctx.body.seller_id);
    if (!seller) throw notFound('Seller not found');
    const result = tx(db, () => {
      const entries = db.prepare(`SELECT le.* FROM ledger_entries le LEFT JOIN orders o ON o.id=le.order_id
        WHERE le.type='seller_payable' AND le.seller_id=? AND le.settlement_id IS NULL
        AND (le.amount_paise<0 OR o.payment_status IN ('paid','partially_refunded','refunded'))`).all(seller.id);
      const amount = entries.reduce((s, e) => s + e.amount_paise, 0);
      if (!entries.length || amount <= 0) throw bad('No unpaid payable balance for this seller');
      const sid = id();
      db.prepare('INSERT INTO settlements(id,seller_id,amount_paise,status,created_at) VALUES(?,?,?,?,?)').run(sid, seller.id, amount, 'pending', now());
      for (const e of entries) db.prepare('UPDATE ledger_entries SET settlement_id=? WHERE id=?').run(sid, e.id);
      return db.prepare('SELECT * FROM settlements WHERE id=?').get(sid);
    });
    audit(db, ctx.user.id, 'settlement.create', 'settlement', result.id, { amount_paise: result.amount_paise });
    ctx.json(201, { settlement: result });
  }, admin);
  register('PATCH', '/api/v1/admin/settlements/:id', (ctx) => {
    const st = db.prepare('SELECT * FROM settlements WHERE id=?').get(ctx.params.id);
    if (!st) throw notFound('Settlement not found');
    if (ctx.body.status !== 'paid') throw bad('Only marking paid is supported');
    if (st.status === 'paid') throw bad('Settlement already paid');
    tx(db, () => {
      db.prepare("UPDATE settlements SET status='paid',paid_at=?,reference=? WHERE id=?").run(now(), ctx.body.reference || null, st.id);
      ledger(db, 'payout', -st.amount_paise, { sellerId: st.seller_id, description: `Settlement payout ${ctx.body.reference || ''}`.trim() });
    });
    const seller = db.prepare('SELECT user_id FROM sellers WHERE id=?').get(st.seller_id);
    notify(db, seller.user_id, 'settlement', 'Settlement paid', `₹${(st.amount_paise / 100).toFixed(2)}`);
    audit(db, ctx.user.id, 'settlement.paid', 'settlement', st.id);
    ctx.json(200, { settlement: db.prepare('SELECT * FROM settlements WHERE id=?').get(st.id) });
  }, admin);
  register('GET', '/api/v1/seller/earnings', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    ctx.json(200, {
      payable_unpaid_paise: db.prepare("SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE seller_id=? AND type='seller_payable' AND settlement_id IS NULL").get(seller.id).v,
      commission_paise: db.prepare("SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE seller_id=? AND type='commission'").get(seller.id).v,
      entries: db.prepare('SELECT * FROM ledger_entries WHERE seller_id=? ORDER BY created_at DESC LIMIT 200').all(seller.id),
      settlements: db.prepare('SELECT * FROM settlements WHERE seller_id=? ORDER BY created_at DESC').all(seller.id),
    });
  }, { auth: true });

  // ---- settings / audit ----
  register('GET', '/api/v1/admin/settings', (ctx) => ctx.json(200, { settings: getSettings(db) }), admin);
  register('PATCH', '/api/v1/admin/settings', (ctx) => {
    const allowed = ['store_name', 'store_email', 'store_phone', 'store_address', 'gstin', 'currency', 'shipping_fee_paise',
      'free_shipping_above_paise', 'return_window_days', 'commission_bps', 'cod_enabled', 'abandoned_cart_hours', 'footer_text'];
    tx(db, () => {
      for (const [k, v] of Object.entries(ctx.body)) {
        if (!allowed.includes(k)) throw bad(`Unknown setting ${k}`);
        db.prepare('INSERT INTO settings(key,value_json,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by')
          .run(k, JSON.stringify(v), now(), ctx.user.id);
      }
    });
    audit(db, ctx.user.id, 'settings.update', 'settings', null, ctx.body);
    ctx.json(200, { settings: getSettings(db) });
  }, admin);
  register('GET', '/api/v1/admin/audit', (ctx) => {
    const { page, pageSize, offset } = pagination(ctx.query);
    ctx.json(200, { audit: db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ? OFFSET ?').all(pageSize, offset), page, pageSize });
  }, admin);
  register('GET', '/api/v1/admin/newsletter', (ctx) => ctx.json(200, { subscribers: db.prepare('SELECT * FROM newsletter ORDER BY created_at DESC LIMIT 500').all() }), admin);
}

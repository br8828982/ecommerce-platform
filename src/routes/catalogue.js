import fs from 'node:fs';
import path from 'node:path';
import { id, now, bad, notFound, forbidden, requireFields, uniqueSlug, slugify, pagination, int, clampInt, parseJson } from '../util.js';
import { audit, productShape, getActiveProduct, variantStock, requireApprovedSeller, sellerForUser } from '../core.js';
import { tx } from '../db.js';

function categoryTree(db) {
  const all = db.prepare('SELECT * FROM categories WHERE is_active=1 ORDER BY sort_order,name').all();
  const byId = new Map(all.map((c) => [c.id, { ...c, children: [] }]));
  const roots = [];
  for (const c of byId.values()) (c.parent_id && byId.has(c.parent_id) ? byId.get(c.parent_id).children : roots).push(c);
  return roots;
}
function descendantIds(db, catId) {
  const ids = [catId];
  for (let i = 0; i < ids.length; i++)
    for (const r of db.prepare('SELECT id FROM categories WHERE parent_id=?').all(ids[i])) ids.push(r.id);
  return ids;
}
function validateProductBody(b) {
  requireFields(b, ['name']);
  if (!(int(b.price_paise) > 0)) throw bad('price_paise must be a positive integer (paise)');
  if (b.mrp_paise !== undefined && int(b.mrp_paise) < int(b.price_paise)) throw bad('MRP cannot be below selling price');
  if (b.gst_bps !== undefined && (int(b.gst_bps) < 0 || int(b.gst_bps) > 10000)) throw bad('gst_bps out of range');
}
function upsertVariants(db, product, variants) {
  const list = Array.isArray(variants) && variants.length ? variants : [{ sku: `${slugify(product.name).slice(0, 24)}-${product.id.slice(0, 6)}`.toUpperCase(), attributes: {} }];
  for (const v of list) {
    if (!v.sku) throw bad('Each variant needs a SKU');
    const clash = db.prepare('SELECT id,product_id FROM product_variants WHERE sku=?').get(v.sku);
    if (clash && clash.product_id !== product.id) throw bad(`SKU ${v.sku} already exists`);
    if (v.id && db.prepare('SELECT id FROM product_variants WHERE id=? AND product_id=?').get(v.id, product.id)) {
      db.prepare('UPDATE product_variants SET sku=?,barcode=?,attributes_json=?,price_paise=?,mrp_paise=?,is_active=?,updated_at=? WHERE id=?')
        .run(v.sku, v.barcode || null, JSON.stringify(v.attributes || {}), v.price_paise ?? null, v.mrp_paise ?? null, v.is_active === 0 ? 0 : 1, now(), v.id);
    } else if (!clash) {
      db.prepare('INSERT INTO product_variants(id,product_id,sku,barcode,attributes_json,price_paise,mrp_paise,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id(), product.id, v.sku, v.barcode || null, JSON.stringify(v.attributes || {}), v.price_paise ?? null, v.mrp_paise ?? null, now(), now());
    }
  }
}
function replaceImages(db, productId, images) {
  if (!Array.isArray(images)) return;
  db.prepare('DELETE FROM product_images WHERE product_id=?').run(productId);
  images.forEach((img, i) => {
    const url = typeof img === 'string' ? img : img.url;
    if (url) db.prepare('INSERT INTO product_images(id,product_id,url,alt,sort_order,created_at) VALUES(?,?,?,?,?,?)').run(id(), productId, url, img.alt || null, i, now());
  });
}
function createProduct(db, body, sellerId, status) {
  validateProductBody(body);
  const pid = id();
  const product = { id: pid, name: String(body.name).trim() };
  tx(db, () => {
    db.prepare(`INSERT INTO products(id,seller_id,category_id,brand_id,name,slug,description,specifications,mrp_paise,price_paise,gst_bps,gst_inclusive,status,featured,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pid, sellerId, body.category_id || null, body.brand_id || null, product.name, uniqueSlug(db, 'products', body.slug || body.name),
        body.description || null, body.specifications || null, int(body.mrp_paise, int(body.price_paise)), int(body.price_paise),
        body.gst_bps !== undefined ? int(body.gst_bps) : 1800, body.gst_inclusive === 0 || body.gst_inclusive === false ? 0 : 1,
        status, body.featured ? 1 : 0, now(), now());
    upsertVariants(db, product, body.variants);
    replaceImages(db, pid, body.images);
  });
  return db.prepare('SELECT * FROM products WHERE id=?').get(pid);
}
function updateProduct(db, existing, body, { forcePending = false } = {}) {
  const merged = { ...existing, ...body };
  validateProductBody(merged);
  tx(db, () => {
    db.prepare(`UPDATE products SET category_id=?,brand_id=?,name=?,slug=?,description=?,specifications=?,mrp_paise=?,price_paise=?,gst_bps=?,gst_inclusive=?,featured=?,status=?,updated_at=? WHERE id=?`)
      .run(merged.category_id || null, merged.brand_id || null, String(merged.name).trim(),
        uniqueSlug(db, 'products', body.slug || existing.slug, existing.id), merged.description || null, merged.specifications || null,
        int(merged.mrp_paise, int(merged.price_paise)), int(merged.price_paise), int(merged.gst_bps, 1800),
        merged.gst_inclusive === 0 || merged.gst_inclusive === false ? 0 : 1, merged.featured ? 1 : 0,
        forcePending ? 'pending' : (body.status && ['draft', 'pending', 'active', 'inactive'].includes(body.status) ? body.status : existing.status),
        now(), existing.id);
    if (body.variants) upsertVariants(db, existing, body.variants);
    if (body.images) replaceImages(db, existing.id, body.images);
  });
  return db.prepare('SELECT * FROM products WHERE id=?').get(existing.id);
}

export function registerCatalogue(register, { db, uploadDir }) {
  // ---- public catalogue ----
  register('GET', '/api/v1/categories', (ctx) => ctx.json(200, { categories: categoryTree(db) }));
  register('GET', '/api/v1/brands', (ctx) => ctx.json(200, { brands: db.prepare('SELECT * FROM brands WHERE is_active=1 ORDER BY name').all() }));

  register('GET', '/api/v1/home', (ctx) => {
    const t = now();
    const banners = db.prepare('SELECT * FROM banners WHERE is_active=1 AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>=?) ORDER BY section,sort_order').all(t, t);
    const pick = (sql, ...a) => db.prepare(sql).all(...a).map((p) => productShape(db, p));
    const base = "SELECT p.* FROM products p WHERE p.status='active' AND p.deleted_at IS NULL";
    ctx.json(200, {
      banners, categories: categoryTree(db),
      brands: db.prepare('SELECT * FROM brands WHERE is_active=1 ORDER BY name').all(),
      featured: pick(`${base} AND p.featured=1 ORDER BY p.created_at DESC LIMIT 12`),
      new_arrivals: pick(`${base} ORDER BY p.created_at DESC LIMIT 12`),
      best_sellers: pick(`${base} ORDER BY (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE product_id=p.id) DESC, p.created_at DESC LIMIT 12`),
      trending: pick(`${base} ORDER BY (SELECT COALESCE(SUM(oi.qty),0) FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.product_id=p.id AND o.created_at>=?) DESC, p.created_at DESC LIMIT 12`,
        new Date(Date.now() - 30 * 864e5).toISOString()),
    });
  });

  register('GET', '/api/v1/products', (ctx) => {
    const q = ctx.query;
    const where = ["p.status='active'", 'p.deleted_at IS NULL'];
    const args = [];
    if (q.q) { where.push('(p.name LIKE ? OR p.description LIKE ? OR EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND (v.sku LIKE ? OR v.barcode=?)))'); const like = `%${q.q}%`; args.push(like, like, like, q.q); }
    if (q.category) {
      const cat = db.prepare('SELECT id FROM categories WHERE slug=? OR id=?').get(q.category, q.category);
      if (!cat) return ctx.json(200, { products: [], total: 0, page: 1, pageSize: 20 });
      const ids = descendantIds(db, cat.id);
      where.push(`p.category_id IN (${ids.map(() => '?').join(',')})`); args.push(...ids);
    }
    if (q.brand) { const b = db.prepare('SELECT id FROM brands WHERE slug=? OR id=?').get(q.brand, q.brand); if (!b) return ctx.json(200, { products: [], total: 0, page: 1, pageSize: 20 }); where.push('p.brand_id=?'); args.push(b.id); }
    if (q.min_price) { where.push('p.price_paise>=?'); args.push(int(q.min_price)); }
    if (q.max_price) { where.push('p.price_paise<=?'); args.push(int(q.max_price)); }
    if (q.min_discount) { where.push('p.mrp_paise>0 AND (p.mrp_paise-p.price_paise)*100/p.mrp_paise>=?'); args.push(int(q.min_discount)); }
    if (q.min_rating) { where.push('(SELECT COALESCE(AVG(rating),0) FROM reviews WHERE product_id=p.id)>=?'); args.push(Number(q.min_rating)); }
    if (q.available === '1') where.push('EXISTS(SELECT 1 FROM product_variants v JOIN inventory i ON i.variant_id=v.id WHERE v.product_id=p.id AND i.on_hand-i.reserved>0)');
    if (q.featured === '1') where.push('p.featured=1');
    const sorts = { relevance: 'p.created_at DESC', newest: 'p.created_at DESC', price_asc: 'p.price_paise ASC', price_desc: 'p.price_paise DESC',
      rating: '(SELECT COALESCE(AVG(rating),0) FROM reviews WHERE product_id=p.id) DESC',
      popularity: '(SELECT COALESCE(SUM(qty),0) FROM order_items WHERE product_id=p.id) DESC' };
    const order = sorts[q.sort] || sorts.relevance;
    const { page, pageSize, offset } = pagination(q);
    const total = db.prepare(`SELECT COUNT(*) n FROM products p WHERE ${where.join(' AND ')}`).get(...args).n;
    const rows = db.prepare(`SELECT p.* FROM products p WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
    ctx.json(200, { products: rows.map((p) => productShape(db, p)), total, page, pageSize });
  });

  register('GET', '/api/v1/search/suggestions', (ctx) => {
    const q = String(ctx.query.q || '').trim();
    if (q.length < 2) return ctx.json(200, { suggestions: [] });
    const like = `%${q}%`;
    const products = db.prepare("SELECT name,slug FROM products WHERE status='active' AND deleted_at IS NULL AND name LIKE ? LIMIT 8").all(like);
    const categories = db.prepare('SELECT name,slug FROM categories WHERE is_active=1 AND name LIKE ? LIMIT 5').all(like);
    ctx.json(200, { suggestions: [...products.map((p) => ({ type: 'product', label: p.name, slug: p.slug })), ...categories.map((c) => ({ type: 'category', label: c.name, slug: c.slug }))] });
  });

  register('GET', '/api/v1/products/:slug', (ctx) => {
    const p = getActiveProduct(db, ctx.params.slug);
    const related = db.prepare("SELECT * FROM products WHERE status='active' AND deleted_at IS NULL AND id!=? AND (category_id=? OR brand_id=?) ORDER BY created_at DESC LIMIT 8")
      .all(p.id, p.category_id, p.brand_id).map((r) => productShape(db, r));
    const reviews = db.prepare(`SELECT r.*,u.name reviewer_name FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.product_id=? AND r.status='published' ORDER BY r.created_at DESC LIMIT 50`).all(p.id);
    ctx.json(200, { product: productShape(db, p), related, reviews });
  });

  register('POST', '/api/v1/products/:id/reviews', (ctx) => {
    const p = db.prepare("SELECT * FROM products WHERE id=? AND status='active'").get(ctx.params.id);
    if (!p) throw notFound('Product not found');
    const rating = clampInt(ctx.body.rating, 1, 5, 0);
    if (!rating) throw bad('rating 1-5 required');
    const purchase = db.prepare(`SELECT oi.id FROM order_items oi JOIN orders o ON o.id=oi.order_id
      WHERE oi.product_id=? AND o.customer_id=? AND o.status='delivered' LIMIT 1`).get(p.id, ctx.user.id);
    if (!purchase) throw forbidden('Only verified purchasers who received this product can review it');
    if (db.prepare('SELECT id FROM reviews WHERE user_id=? AND product_id=?').get(ctx.user.id, p.id)) throw bad('You already reviewed this product');
    const rid = id();
    db.prepare('INSERT INTO reviews(id,product_id,user_id,order_item_id,rating,title,body,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(rid, p.id, ctx.user.id, purchase.id, rating, ctx.body.title || null, ctx.body.body || null, now());
    ctx.json(201, { review: db.prepare('SELECT * FROM reviews WHERE id=?').get(rid) });
  }, { auth: true });

  // ---- image upload (validated, random filename, served from /uploads) ----
  register('POST', '/api/v1/uploads', (ctx) => {
    requireFields(ctx.body, ['filename', 'data_base64']);
    const ext = path.extname(String(ctx.body.filename)).toLowerCase();
    const allowed = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
    if (!allowed[ext]) throw bad('Only PNG/JPG/WebP/GIF images are allowed');
    const buf = Buffer.from(String(ctx.body.data_base64), 'base64');
    if (!buf.length || buf.length > 2 * 1024 * 1024) throw bad('Image must be between 1 byte and 2 MB');
    const magicOk = (ext === '.png' && buf[0] === 0x89) || ((ext === '.jpg' || ext === '.jpeg') && buf[0] === 0xff) ||
      (ext === '.gif' && buf.toString('ascii', 0, 3) === 'GIF') || (ext === '.webp' && buf.toString('ascii', 0, 4) === 'RIFF');
    if (!magicOk) throw bad('File content does not match image type');
    const name = `${id()}${ext}`;
    fs.writeFileSync(path.join(uploadDir, name), buf);
    ctx.json(201, { url: `/uploads/${name}` });
  }, { auth: ['seller', 'admin'] });

  // ---- seller products (approval-gated) ----
  register('GET', '/api/v1/seller/products', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const rows = db.prepare('SELECT * FROM products WHERE seller_id=? AND deleted_at IS NULL ORDER BY created_at DESC').all(seller.id);
    ctx.json(200, { products: rows.map((p) => productShape(db, p)) });
  }, { auth: true });
  register('POST', '/api/v1/seller/products', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const p = createProduct(db, ctx.body, seller.id, 'pending');
    audit(db, ctx.user.id, 'product.create', 'product', p.id, { seller_id: seller.id });
    ctx.json(201, { product: productShape(db, p) });
  }, { auth: true });
  register('PATCH', '/api/v1/seller/products/:id', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const existing = db.prepare('SELECT * FROM products WHERE id=? AND seller_id=? AND deleted_at IS NULL').get(ctx.params.id, seller.id);
    if (!existing) throw notFound('Product not found');
    // Editing an approved product sends it back for approval.
    const p = updateProduct(db, existing, ctx.body, { forcePending: existing.status === 'active' });
    audit(db, ctx.user.id, 'product.update', 'product', p.id);
    ctx.json(200, { product: productShape(db, p) });
  }, { auth: true });
  register('DELETE', '/api/v1/seller/products/:id', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const r = db.prepare('UPDATE products SET deleted_at=?,updated_at=? WHERE id=? AND seller_id=? AND deleted_at IS NULL').run(now(), now(), ctx.params.id, seller.id);
    if (!r.changes) throw notFound('Product not found');
    ctx.json(200, { ok: true });
  }, { auth: true });

  // ---- seller inventory ----
  register('GET', '/api/v1/warehouses', (ctx) => ctx.json(200, { warehouses: db.prepare('SELECT * FROM warehouses WHERE is_active=1 ORDER BY name').all() }));
  register('GET', '/api/v1/seller/inventory', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const rows = db.prepare(`SELECT v.id variant_id,v.sku,p.name product_name,i.warehouse_id,w.name warehouse_name,
      COALESCE(i.on_hand,0) on_hand,COALESCE(i.reserved,0) reserved,COALESCE(i.reorder_level,5) reorder_level
      FROM product_variants v JOIN products p ON p.id=v.product_id LEFT JOIN inventory i ON i.variant_id=v.id LEFT JOIN warehouses w ON w.id=i.warehouse_id
      WHERE p.seller_id=? AND p.deleted_at IS NULL ORDER BY p.name,v.sku`).all(seller.id);
    ctx.json(200, { inventory: rows.map((r) => ({ ...r, available: r.on_hand - r.reserved })) });
  }, { auth: true });
  register('POST', '/api/v1/seller/inventory', (ctx) => setStock(db, ctx, requireApprovedSeller(db, ctx.user).id), { auth: true });
  register('GET', '/api/v1/seller/dashboard', (ctx) => {
    const seller = requireApprovedSeller(db, ctx.user);
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    ctx.json(200, {
      revenue_paise: one("SELECT COALESCE(SUM(line_total_paise),0) v FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.seller_id=? AND o.status!='cancelled'", seller.id).v,
      orders: one('SELECT COUNT(DISTINCT order_id) v FROM order_items WHERE seller_id=?', seller.id).v,
      pending_items: one("SELECT COUNT(*) v FROM order_items WHERE seller_id=? AND fulfilment_status='pending'", seller.id).v,
      products: one('SELECT COUNT(*) v FROM products WHERE seller_id=? AND deleted_at IS NULL', seller.id).v,
      active_products: one("SELECT COUNT(*) v FROM products WHERE seller_id=? AND status='active' AND deleted_at IS NULL", seller.id).v,
      commission_paise: one('SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE seller_id=? AND type=?', seller.id, 'commission').v,
      payable_paise: one("SELECT COALESCE(SUM(amount_paise),0) v FROM ledger_entries WHERE seller_id=? AND type='seller_payable' AND settlement_id IS NULL", seller.id).v,
      low_stock: db.prepare(`SELECT v.sku,p.name,i.on_hand,i.reserved,i.reorder_level FROM inventory i JOIN product_variants v ON v.id=i.variant_id
        JOIN products p ON p.id=v.product_id WHERE p.seller_id=? AND i.on_hand-i.reserved<=i.reorder_level`).all(seller.id),
    });
  }, { auth: true });

  // ---- admin catalogue ----
  const admin = { auth: ['admin'] };
  register('POST', '/api/v1/admin/categories', (ctx) => {
    requireFields(ctx.body, ['name']);
    const cid = id();
    db.prepare('INSERT INTO categories(id,parent_id,name,slug,description,image_url,seo_title,seo_description,sort_order,is_active,commission_bps,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(cid, ctx.body.parent_id || null, ctx.body.name, uniqueSlug(db, 'categories', ctx.body.slug || ctx.body.name), ctx.body.description || null, ctx.body.image_url || null,
        ctx.body.seo_title || null, ctx.body.seo_description || null, int(ctx.body.sort_order), ctx.body.is_active === 0 ? 0 : 1,
        ctx.body.commission_bps ?? null, now(), now());
    audit(db, ctx.user.id, 'category.create', 'category', cid);
    ctx.json(201, { category: db.prepare('SELECT * FROM categories WHERE id=?').get(cid) });
  }, admin);
  register('PATCH', '/api/v1/admin/categories/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM categories WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('Category not found');
    const b = { ...ex, ...ctx.body };
    if (b.parent_id === ctx.params.id) throw bad('Category cannot be its own parent');
    db.prepare('UPDATE categories SET parent_id=?,name=?,slug=?,description=?,image_url=?,seo_title=?,seo_description=?,sort_order=?,is_active=?,commission_bps=?,updated_at=? WHERE id=?')
      .run(b.parent_id || null, b.name, uniqueSlug(db, 'categories', ctx.body.slug || ex.slug, ex.id), b.description || null, b.image_url || null,
        b.seo_title || null, b.seo_description || null, int(b.sort_order), b.is_active ? 1 : 0, b.commission_bps ?? null, now(), ex.id);
    audit(db, ctx.user.id, 'category.update', 'category', ex.id);
    ctx.json(200, { category: db.prepare('SELECT * FROM categories WHERE id=?').get(ex.id) });
  }, admin);
  register('DELETE', '/api/v1/admin/categories/:id', (ctx) => {
    if (db.prepare('SELECT 1 FROM categories WHERE parent_id=?').get(ctx.params.id)) throw bad('Category has subcategories');
    if (db.prepare('SELECT 1 FROM products WHERE category_id=? AND deleted_at IS NULL').get(ctx.params.id)) throw bad('Category has products');
    const r = db.prepare('DELETE FROM categories WHERE id=?').run(ctx.params.id);
    if (!r.changes) throw notFound('Category not found');
    ctx.json(200, { ok: true });
  }, admin);
  register('POST', '/api/v1/admin/brands', (ctx) => {
    requireFields(ctx.body, ['name']); const bid = id();
    db.prepare('INSERT INTO brands(id,name,slug,description,image_url,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(bid, ctx.body.name, uniqueSlug(db, 'brands', ctx.body.slug || ctx.body.name), ctx.body.description || null, ctx.body.image_url || null, 1, now(), now());
    ctx.json(201, { brand: db.prepare('SELECT * FROM brands WHERE id=?').get(bid) });
  }, admin);
  register('PATCH', '/api/v1/admin/brands/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM brands WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('Brand not found');
    const b = { ...ex, ...ctx.body };
    db.prepare('UPDATE brands SET name=?,slug=?,description=?,image_url=?,is_active=?,updated_at=? WHERE id=?')
      .run(b.name, uniqueSlug(db, 'brands', ctx.body.slug || ex.slug, ex.id), b.description || null, b.image_url || null, b.is_active ? 1 : 0, now(), ex.id);
    ctx.json(200, { brand: db.prepare('SELECT * FROM brands WHERE id=?').get(ex.id) });
  }, admin);
  register('DELETE', '/api/v1/admin/brands/:id', (ctx) => {
    const r = db.prepare('UPDATE brands SET is_active=0,updated_at=? WHERE id=?').run(now(), ctx.params.id);
    if (!r.changes) throw notFound('Brand not found');
    ctx.json(200, { ok: true });
  }, admin);

  register('GET', '/api/v1/admin/products', (ctx) => {
    const where = ['p.deleted_at IS NULL'], args = [];
    if (ctx.query.status) { where.push('p.status=?'); args.push(ctx.query.status); }
    if (ctx.query.q) { where.push('p.name LIKE ?'); args.push(`%${ctx.query.q}%`); }
    const { page, pageSize, offset } = pagination(ctx.query);
    const total = db.prepare(`SELECT COUNT(*) n FROM products p WHERE ${where.join(' AND ')}`).get(...args).n;
    const rows = db.prepare(`SELECT p.* FROM products p WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
    ctx.json(200, { products: rows.map((p) => productShape(db, p)), total, page, pageSize });
  }, admin);
  register('POST', '/api/v1/admin/products', (ctx) => {
    const status = ['draft', 'pending', 'active', 'inactive'].includes(ctx.body.status) ? ctx.body.status : 'active';
    const p = createProduct(db, ctx.body, ctx.body.seller_id || null, status);
    audit(db, ctx.user.id, 'product.create', 'product', p.id);
    ctx.json(201, { product: productShape(db, p) });
  }, admin);
  register('PATCH', '/api/v1/admin/products/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM products WHERE id=? AND deleted_at IS NULL').get(ctx.params.id);
    if (!ex) throw notFound('Product not found');
    const p = updateProduct(db, ex, ctx.body);
    audit(db, ctx.user.id, 'product.update', 'product', p.id, { status: p.status });
    ctx.json(200, { product: productShape(db, p) });
  }, admin);
  register('POST', '/api/v1/admin/products/:id/approve', (ctx) => moderate(db, ctx, 'active'), admin);
  register('POST', '/api/v1/admin/products/:id/reject', (ctx) => moderate(db, ctx, 'rejected'), admin);
  register('DELETE', '/api/v1/admin/products/:id', (ctx) => {
    const r = db.prepare('UPDATE products SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL').run(now(), now(), ctx.params.id);
    if (!r.changes) throw notFound('Product not found');
    audit(db, ctx.user.id, 'product.delete', 'product', ctx.params.id);
    ctx.json(200, { ok: true });
  }, admin);

  register('POST', '/api/v1/admin/warehouses', (ctx) => {
    requireFields(ctx.body, ['name', 'code']); const wid = id();
    if (db.prepare('SELECT id FROM warehouses WHERE code=?').get(ctx.body.code)) throw bad('Warehouse code exists');
    db.prepare('INSERT INTO warehouses(id,name,code,address,city,state,pincode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(wid, ctx.body.name, ctx.body.code, ctx.body.address || null, ctx.body.city || null, ctx.body.state || null, ctx.body.pincode || null, now(), now());
    ctx.json(201, { warehouse: db.prepare('SELECT * FROM warehouses WHERE id=?').get(wid) });
  }, admin);
  register('PATCH', '/api/v1/admin/warehouses/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM warehouses WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('Warehouse not found');
    const b = { ...ex, ...ctx.body };
    db.prepare('UPDATE warehouses SET name=?,address=?,city=?,state=?,pincode=?,is_active=?,updated_at=? WHERE id=?')
      .run(b.name, b.address || null, b.city || null, b.state || null, b.pincode || null, b.is_active ? 1 : 0, now(), ex.id);
    ctx.json(200, { warehouse: db.prepare('SELECT * FROM warehouses WHERE id=?').get(ex.id) });
  }, admin);
  register('POST', '/api/v1/admin/inventory', (ctx) => setStock(db, ctx, null), admin);
  register('GET', '/api/v1/admin/inventory/low-stock', (ctx) => {
    const rows = db.prepare(`SELECT v.sku,p.name product_name,w.name warehouse_name,i.on_hand,i.reserved,i.reorder_level
      FROM inventory i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id JOIN warehouses w ON w.id=i.warehouse_id
      WHERE i.on_hand-i.reserved<=i.reorder_level ORDER BY i.on_hand-i.reserved`).all();
    ctx.json(200, { low_stock: rows });
  }, admin);
  register('GET', '/api/v1/admin/inventory/movements', (ctx) => {
    const { page, pageSize, offset } = pagination(ctx.query);
    ctx.json(200, { movements: db.prepare('SELECT * FROM inventory_movements ORDER BY created_at DESC LIMIT ? OFFSET ?').all(pageSize, offset), page, pageSize });
  }, admin);
}
function moderate(db, ctx, status) {
  const ex = db.prepare('SELECT * FROM products WHERE id=? AND deleted_at IS NULL').get(ctx.params.id);
  if (!ex) throw notFound('Product not found');
  db.prepare('UPDATE products SET status=?,updated_at=? WHERE id=?').run(status, now(), ex.id);
  audit(db, ctx.user.id, `product.${status === 'active' ? 'approve' : 'reject'}`, 'product', ex.id, { reason: ctx.body.reason || null });
  ctx.json(200, { product: productShape(db, db.prepare('SELECT * FROM products WHERE id=?').get(ex.id)) });
}
// Set/adjust stock with append-only movement. Seller may only touch own variants.
function setStock(db, ctx, sellerId) {
  requireFields(ctx.body, ['variant_id', 'warehouse_id']);
  const variant = db.prepare('SELECT v.*,p.seller_id FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=?').get(ctx.body.variant_id);
  if (!variant) throw notFound('Variant not found');
  if (sellerId && variant.seller_id !== sellerId) throw forbidden('Not your product');
  if (!db.prepare('SELECT id FROM warehouses WHERE id=? AND is_active=1').get(ctx.body.warehouse_id)) throw notFound('Warehouse not found');
  const existing = db.prepare('SELECT * FROM inventory WHERE variant_id=? AND warehouse_id=?').get(ctx.body.variant_id, ctx.body.warehouse_id);
  const current = existing?.on_hand ?? 0;
  const target = ctx.body.on_hand !== undefined ? int(ctx.body.on_hand) : current + int(ctx.body.adjust_by);
  if (target < 0) throw bad('Stock cannot go negative');
  if (existing && target < existing.reserved) throw bad('On-hand cannot go below reserved stock');
  tx(db, () => {
    if (existing) db.prepare('UPDATE inventory SET on_hand=?,reorder_level=?,updated_at=? WHERE id=?')
      .run(target, ctx.body.reorder_level !== undefined ? int(ctx.body.reorder_level) : existing.reorder_level, now(), existing.id);
    else db.prepare('INSERT INTO inventory(id,variant_id,warehouse_id,on_hand,reserved,reorder_level,updated_at) VALUES(?,?,?,?,0,?,?)')
      .run(id(), ctx.body.variant_id, ctx.body.warehouse_id, target, ctx.body.reorder_level !== undefined ? int(ctx.body.reorder_level) : 5, now());
    db.prepare('INSERT INTO inventory_movements(id,variant_id,warehouse_id,type,qty_delta,reserved_delta,reason,actor_id,created_at) VALUES(?,?,?,?,?,0,?,?,?)')
      .run(id(), ctx.body.variant_id, ctx.body.warehouse_id, 'adjust', target - current, ctx.body.reason || 'stock set', ctx.user.id, now());
  });
  ctx.json(200, { variant_id: ctx.body.variant_id, warehouse_id: ctx.body.warehouse_id, on_hand: target, stock: variantStock(db, ctx.body.variant_id) });
}

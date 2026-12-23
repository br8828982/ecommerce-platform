import { id, now, bad, notFound, forbidden, requireFields, isEmail, esc, pagination, int } from '../util.js';
import { audit, notify, integrations, productShape, processOutbox } from '../core.js';
import { getSettings, tx } from '../db.js';

export function registerPlatform(register, { db, routes }) {
  register('GET', '/healthz', (ctx) => {
    db.prepare('SELECT 1').get();
    ctx.json(200, { ok: true, service: 'ecommerce-platform', time: now() });
  });
  register('GET', '/api/v1/settings', (ctx) => {
    const s = getSettings(db);
    ctx.json(200, { settings: { store_name: s.store_name, store_email: s.store_email, store_phone: s.store_phone, currency: s.currency,
      shipping_fee_paise: s.shipping_fee_paise, free_shipping_above_paise: s.free_shipping_above_paise,
      return_window_days: s.return_window_days, cod_enabled: s.cod_enabled, footer_text: s.footer_text }, integrations: integrations() });
  });
  register('GET', '/api/v1/integrations', (ctx) => ctx.json(200, { integrations: integrations() }));
  register('POST', '/api/v1/admin/outbox/process', (ctx) => ctx.json(200, processOutbox(db)), { auth: ['admin'] });
  register('GET', '/api/v1/admin/outbox', (ctx) => {
    ctx.json(200, { notifications: db.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 200').all() });
  }, { auth: ['admin'] });

  register('POST', '/api/v1/newsletter', (ctx) => {
    requireFields(ctx.body, ['email']);
    const email = String(ctx.body.email).toLowerCase().trim();
    if (!isEmail(email)) throw bad('Valid email required');
    const existing = db.prepare('SELECT id FROM newsletter WHERE email=?').get(email);
    if (!existing) db.prepare('INSERT INTO newsletter(id,email,created_at) VALUES(?,?,?)').run(id(), email, now());
    ctx.json(200, { ok: true, already_subscribed: !!existing });
  }, { csrfExempt: true });

  // ---- support tickets ----
  register('POST', '/api/v1/support/tickets', (ctx) => {
    requireFields(ctx.body, ['subject', 'message']);
    const tid = id();
    tx(db, () => {
      db.prepare('INSERT INTO support_tickets(id,user_id,order_id,category,subject,priority,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(tid, ctx.user.id, ctx.body.order_id || null, ctx.body.category || 'general', ctx.body.subject,
          ['low', 'normal', 'high', 'urgent'].includes(ctx.body.priority) ? ctx.body.priority : 'normal', 'open', now(), now());
      db.prepare('INSERT INTO ticket_messages(id,ticket_id,author_id,body,created_at) VALUES(?,?,?,?,?)').run(id(), tid, ctx.user.id, ctx.body.message, now());
    });
    ctx.json(201, { ticket: db.prepare('SELECT * FROM support_tickets WHERE id=?').get(tid) });
  }, { auth: true });
  register('GET', '/api/v1/support/tickets', (ctx) => {
    ctx.json(200, { tickets: db.prepare('SELECT * FROM support_tickets WHERE user_id=? ORDER BY created_at DESC').all(ctx.user.id) });
  }, { auth: true });
  const ticketAccess = (ctx) => {
    const t = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ctx.params.id);
    if (!t) throw notFound('Ticket not found');
    if (ctx.user.role !== 'admin' && t.user_id !== ctx.user.id) throw forbidden('Not your ticket');
    return t;
  };
  register('GET', '/api/v1/support/tickets/:id', (ctx) => {
    const t = ticketAccess(ctx);
    const messages = db.prepare(`SELECT m.*,u.name author_name,u.role author_role FROM ticket_messages m LEFT JOIN users u ON u.id=m.author_id
      WHERE m.ticket_id=? ${ctx.user.role === 'admin' ? '' : 'AND m.is_internal=0'} ORDER BY m.created_at`).all(t.id);
    ctx.json(200, { ticket: t, messages });
  }, { auth: true });
  register('POST', '/api/v1/support/tickets/:id/messages', (ctx) => {
    const t = ticketAccess(ctx);
    requireFields(ctx.body, ['body']);
    const mid = id();
    tx(db, () => {
      db.prepare('INSERT INTO ticket_messages(id,ticket_id,author_id,is_internal,body,created_at) VALUES(?,?,?,?,?,?)')
        .run(mid, t.id, ctx.user.id, ctx.user.role === 'admin' && ctx.body.is_internal ? 1 : 0, ctx.body.body, now());
      db.prepare('UPDATE support_tickets SET status=?,updated_at=? WHERE id=?')
        .run(ctx.user.role === 'admin' ? 'answered' : 'open', now(), t.id);
    });
    if (ctx.user.role === 'admin' && !ctx.body.is_internal) notify(db, t.user_id, 'support_reply', 'Support replied', t.subject);
    ctx.json(201, { message: db.prepare('SELECT * FROM ticket_messages WHERE id=?').get(mid) });
  }, { auth: true });
  register('GET', '/api/v1/admin/support/tickets', (ctx) => {
    const where = ['1=1'], args = [];
    if (ctx.query.status) { where.push('t.status=?'); args.push(ctx.query.status); }
    const rows = db.prepare(`SELECT t.*,u.name customer_name,u.email FROM support_tickets t JOIN users u ON u.id=t.user_id
      WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC LIMIT 200`).all(...args);
    ctx.json(200, { tickets: rows });
  }, { auth: ['admin'] });
  register('PATCH', '/api/v1/admin/support/tickets/:id', (ctx) => {
    const t = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ctx.params.id);
    if (!t) throw notFound('Ticket not found');
    const status = ctx.body.status || t.status;
    if (!['open', 'answered', 'in_progress', 'resolved', 'closed'].includes(status)) throw bad('Invalid ticket status');
    db.prepare('UPDATE support_tickets SET status=?,priority=?,assigned_to=?,updated_at=? WHERE id=?')
      .run(status, ctx.body.priority || t.priority, ctx.body.assigned_to ?? t.assigned_to, now(), t.id);
    audit(db, ctx.user.id, 'ticket.update', 'ticket', t.id, { status });
    ctx.json(200, { ticket: db.prepare('SELECT * FROM support_tickets WHERE id=?').get(t.id) });
  }, { auth: ['admin'] });

  // ---- FAQ ----
  register('GET', '/api/v1/faqs', (ctx) => ctx.json(200, { faqs: db.prepare('SELECT * FROM faqs WHERE is_active=1 ORDER BY sort_order,created_at').all() }));
  register('POST', '/api/v1/admin/faqs', (ctx) => {
    requireFields(ctx.body, ['question', 'answer']); const fid = id();
    db.prepare('INSERT INTO faqs(id,question,answer,category,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(fid, ctx.body.question, ctx.body.answer, ctx.body.category || 'general', int(ctx.body.sort_order), now(), now());
    ctx.json(201, { faq: db.prepare('SELECT * FROM faqs WHERE id=?').get(fid) });
  }, { auth: ['admin'] });
  register('PATCH', '/api/v1/admin/faqs/:id', (ctx) => {
    const ex = db.prepare('SELECT * FROM faqs WHERE id=?').get(ctx.params.id);
    if (!ex) throw notFound('FAQ not found');
    const b = { ...ex, ...ctx.body };
    db.prepare('UPDATE faqs SET question=?,answer=?,category=?,sort_order=?,is_active=?,updated_at=? WHERE id=?')
      .run(b.question, b.answer, b.category, int(b.sort_order), b.is_active ? 1 : 0, now(), ex.id);
    ctx.json(200, { faq: db.prepare('SELECT * FROM faqs WHERE id=?').get(ex.id) });
  }, { auth: ['admin'] });
  register('DELETE', '/api/v1/admin/faqs/:id', (ctx) => {
    const r = db.prepare('DELETE FROM faqs WHERE id=?').run(ctx.params.id);
    if (!r.changes) throw notFound('FAQ not found');
    ctx.json(200, { ok: true });
  }, { auth: ['admin'] });

  // ---- SEO ----
  register('GET', '/robots.txt', (ctx) => {
    const base = process.env.APP_URL || '';
    ctx.res.writeHead(200, { 'Content-Type': 'text/plain' });
    ctx.res.end(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`);
  });
  register('GET', '/sitemap.xml', (ctx) => {
    const base = (process.env.APP_URL || '').replace(/\/$/, '');
    const products = db.prepare("SELECT slug,updated_at FROM products WHERE status='active' AND deleted_at IS NULL").all();
    const categories = db.prepare('SELECT slug FROM categories WHERE is_active=1').all();
    const urls = [`${base}/`, ...categories.map((c) => `${base}/#/shop?category=${c.slug}`),
      ...products.map((p) => `${base}/product/${p.slug}`)];
    ctx.res.writeHead(200, { 'Content-Type': 'application/xml' });
    ctx.res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${esc(u)}</loc></url>`).join('\n')}\n</urlset>\n`);
  });
  // Server-rendered product page: real meta/OG/JSON-LD for crawlers and
  // sharing, linking into the SPA for buying. (Documented SEO approach.)
  register('GET', '/product/:slug', (ctx) => {
    const p = db.prepare("SELECT * FROM products WHERE slug=? AND status='active' AND deleted_at IS NULL").get(ctx.params.slug);
    if (!p) { ctx.res.writeHead(404, { 'Content-Type': 'text/html' }); return ctx.res.end('<h1>Product not found</h1>'); }
    const shaped = productShape(db, p);
    const s = getSettings(db);
    const img = shaped.images[0]?.url || '';
    const jsonLd = { '@context': 'https://schema.org', '@type': 'Product', name: p.name, description: p.description || '',
      sku: shaped.variants[0]?.sku, image: img ? [img] : undefined,
      offers: { '@type': 'Offer', priceCurrency: s.currency, price: (p.price_paise / 100).toFixed(2),
        availability: shaped.available_stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' },
      ...(shaped.review_count ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: shaped.rating, reviewCount: shaped.review_count } } : {}) };
    ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    ctx.res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.name)} — ${esc(s.store_name)}</title><meta name="description" content="${esc((p.description || p.name).slice(0, 160))}">
<meta property="og:title" content="${esc(p.name)}"><meta property="og:type" content="product">
<meta property="og:description" content="${esc((p.description || '').slice(0, 160))}">${img ? `<meta property="og:image" content="${esc(img)}">` : ''}
<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px}img{max-width:100%}a.btn{display:inline-block;background:#111;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none}</style></head>
<body><p><a href="/">← ${esc(s.store_name)}</a></p><h1>${esc(p.name)}</h1>
${img ? `<img src="${esc(img)}" alt="${esc(p.name)}">` : ''}
<p><strong>₹${(p.price_paise / 100).toFixed(2)}</strong>${p.mrp_paise > p.price_paise ? ` <s>₹${(p.mrp_paise / 100).toFixed(2)}</s>` : ''} · ${shaped.available_stock > 0 ? 'In stock' : 'Out of stock'}</p>
<p>${esc(p.description || '')}</p><p><a class="btn" href="/#/product/${esc(p.slug)}">View &amp; buy</a></p></body></html>`);
  });

  register('GET', '/api/v1/openapi.json', (ctx) => {
    const paths = {};
    for (const r of routes) {
      const p = r.pattern.replace(/:([^/]+)/g, '{$1}');
      paths[p] = paths[p] || {};
      paths[p][r.method.toLowerCase()] = { summary: `${r.method} ${r.pattern}`, responses: { 200: { description: 'OK' } },
        ...(r.auth ? { security: [{ sessionCookie: [] }] } : {}) };
    }
    ctx.json(200, { openapi: '3.0.3', info: { title: 'E-Commerce Platform API', version: '1.0.0',
      description: 'Stage A API. Money is integer paise. Cookie session auth + x-csrf-token header on mutations.' },
      paths, components: { securitySchemes: { sessionCookie: { type: 'apiKey', in: 'cookie', name: 'session' } } } });
  });
}

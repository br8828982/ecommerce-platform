'use strict';
const S = { user: null, csrf: null, settings: {}, integrations: {}, categories: [], brands: [] };
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (p) => '₹' + (Number(p || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rupeesToPaise = (v) => Math.round(Number(v || 0) * 100);
const date = (s) => (s ? new Date(s).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 3200); }
async function api(method, path, body) {
  const res = await fetch(path, { method, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(S.csrf ? { 'x-csrf-token': S.csrf } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}
const get = (p) => api('GET', p);
function badge(status) {
  const cls = ['active', 'approved', 'delivered', 'paid', 'confirmed', 'published', 'completed', 'processed'].includes(status) ? ''
    : ['pending', 'payment_pending', 'requested', 'open', 'in_progress', 'initiated', 'refund_pending'].includes(status) ? 'warn'
    : ['cancelled', 'rejected', 'suspended', 'failed', 'refunded'].includes(status) ? 'bad' : 'grey';
  return `<span class="badge ${cls}">${esc(String(status).replace(/_/g, ' '))}</span>`;
}
function productCard(p) {
  const img = p.images?.[0]?.url;
  const v = p.variants?.[0];
  return `<div class="card pcard"><a class="img" href="#/product/${esc(p.slug)}">${img ? `<img src="${esc(img)}" alt="${esc(p.name)}">` : 'No image'}</a>
  <div class="body"><a href="#/product/${esc(p.slug)}"><strong>${esc(p.name)}</strong></a>
  <div class="muted">${p.rating ? `★ ${p.rating} (${p.review_count})` : 'No reviews yet'}${p.seller ? ` · ${esc(p.seller.business_name)}` : ''}</div>
  <div><span class="price">${money(p.price_paise)}</span> ${p.mrp_paise > p.price_paise ? `<span class="mrp">${money(p.mrp_paise)}</span> <span class="off">${p.discount_percent}% off</span>` : ''}</div>
  <div class="muted">${p.available_stock > 0 ? 'In stock' : 'Out of stock'}</div>
  <div class="row" style="margin-top:auto">${v && p.available_stock > 0 ? `<button class="btn small" data-action="add-cart" data-id="${v.id}">Add to cart</button>` : `<button class="btn small" disabled>Out of stock</button>`}
  ${v ? `<button class="btn small secondary" data-action="add-wishlist" data-id="${v.id}">♡ Wishlist</button>` : ''}</div></div></div>`;
}
const productGrid = (list) => list?.length ? `<div class="grid">${list.map(productCard).join('')}</div>` : '<div class="empty">No products here yet.</div>';
const awaiting = (name) => `<div class="awaiting"><strong>${esc(name)}: awaiting credentials.</strong> This integration is implemented but not operational until the store owner configures it.</div>`;

async function loadChrome() {
  const [me, settings] = await Promise.all([get('/api/v1/auth/me'), get('/api/v1/settings')]);
  S.user = me.user; S.csrf = me.csrf_token || null;
  S.settings = settings.settings; S.integrations = settings.integrations;
  document.title = S.settings.store_name || 'Store';
  const u = S.user;
  $('#header').innerHTML = `<div class="hwrap">
    <a class="logo" href="#/">${esc(S.settings.store_name || 'Store')}<span>.</span></a>
    <form class="search" data-form="search"><input name="q" id="search-input" placeholder="Search products, brands, SKU…" autocomplete="off" aria-label="Search">
      <button class="btn" type="submit">Search</button><div class="suggest" id="suggest" hidden></div></form>
    <nav class="main">
      <a href="#/shop">Shop</a><a href="#/cart">Cart</a><a href="#/wishlist">Wishlist</a>
      ${u ? `<a href="#/account">Account</a>${u.role === 'seller' || u.seller?.status === 'approved' ? '<a href="#/seller">Seller</a>' : '<a href="#/sell">Sell</a>'}
        ${u.role === 'admin' ? '<a href="#/admin">Admin</a>' : ''}
        <button class="btn small secondary" data-action="logout">Logout (${esc(u.name.split(' ')[0])})</button>`
      : '<a href="#/login">Login</a><a href="#/register">Register</a><a href="#/sell">Sell</a>'}
    </nav></div>`;
  $('#footer').innerHTML = `<div class="fwrap"><div><strong>${esc(S.settings.store_name)}</strong>
    <p>${esc(S.settings.footer_text || '')}</p><p>${esc(S.settings.store_email || '')} ${esc(S.settings.store_phone || '')}</p></div>
    <div><a href="#/shop">Shop</a><br><a href="#/faq">FAQ &amp; help</a><br><a href="#/account?tab=tickets">Support</a><br><a href="#/sell">Become a seller</a></div>
    <form data-form="newsletter"><label>Newsletter</label><div class="row"><input name="email" type="email" required placeholder="you@example.com" style="width:220px">
    <button class="btn" type="submit">Subscribe</button></div></form></div>`;
  const input = $('#search-input');
  input.addEventListener('input', async () => {
    const q = input.value.trim(); const box = $('#suggest');
    if (q.length < 2) { box.hidden = true; return; }
    try {
      const { suggestions } = await get('/api/v1/search/suggestions?q=' + encodeURIComponent(q));
      box.innerHTML = suggestions.map((s) => `<a href="${s.type === 'product' ? '#/product/' + esc(s.slug) : '#/shop?category=' + esc(s.slug)}">${esc(s.label)} (${s.type})</a>`).join('') || '<a>No suggestions</a>';
      box.hidden = false;
    } catch { box.hidden = true; }
  });
  input.addEventListener('blur', () => setTimeout(() => { const b = $('#suggest'); if (b) b.hidden = true; }, 200));
}

// ---------- storefront views ----------
async function viewHome() {
  const d = await get('/api/v1/home');
  const hero = d.banners.find((b) => b.section === 'hero');
  const others = d.banners.filter((b) => b.section !== 'hero');
  return `<section class="hero"><h1>${esc(hero?.title || ('Welcome to ' + (S.settings.store_name || 'our store')))}</h1>
    <p>${esc(hero?.subtitle || 'Real products from real sellers, with secure checkout and order tracking.')}</p>
    <p><a class="btn" href="${esc(hero?.link_url || '#/shop')}">Shop now</a></p></section>
  ${others.map((b) => `<div class="card" style="margin-bottom:14px"><strong>${esc(b.title)}</strong> ${esc(b.subtitle || '')} ${b.link_url ? `<a href="${esc(b.link_url)}">View →</a>` : ''}</div>`).join('')}
  ${d.categories.length ? `<h2>Categories</h2><div class="chips">${d.categories.map((c) => `<a class="chip" href="#/shop?category=${esc(c.slug)}">${esc(c.name)}</a>`).join('')}</div>` : ''}
  ${d.featured.length ? `<h2>Featured</h2>${productGrid(d.featured)}` : ''}
  <h2>Best sellers</h2>${productGrid(d.best_sellers)}
  <h2>New arrivals</h2>${productGrid(d.new_arrivals)}
  ${d.brands.length ? `<h2>Brands</h2><div class="chips">${d.brands.map((b) => `<a class="chip" href="#/shop?brand=${esc(b.slug)}">${esc(b.name)}</a>`).join('')}</div>` : ''}`;
}
async function viewShop(q) {
  const [cats, brands] = await Promise.all([get('/api/v1/categories'), get('/api/v1/brands')]);
  const flat = [];
  const walk = (list, depth) => list.forEach((c) => { flat.push({ ...c, depth }); walk(c.children || [], depth + 1); });
  walk(cats.categories, 0);
  const params = new URLSearchParams();
  for (const k of ['q', 'category', 'brand', 'sort', 'page', 'min_rating', 'available', 'min_discount']) if (q[k]) params.set(k, q[k]);
  if (q.min_price) params.set('min_price', rupeesToPaise(q.min_price));
  if (q.max_price) params.set('max_price', rupeesToPaise(q.max_price));
  params.set('pageSize', 24);
  const d = await get('/api/v1/products?' + params);
  const page = Number(q.page || 1); const pages = Math.max(1, Math.ceil(d.total / 24));
  const pageLink = (p) => { const u = new URLSearchParams(q); u.set('page', p); return '#/shop?' + u; };
  return `<h1>Shop</h1><p class="muted">${d.total} product(s)</p><div class="cols">
  <form class="card" data-form="filters"><h3>Filters</h3>
    <label>Search</label><input name="q" value="${esc(q.q || '')}">
    <label>Category</label><select name="category"><option value="">All</option>${flat.map((c) => `<option value="${esc(c.slug)}" ${q.category === c.slug ? 'selected' : ''}>${'— '.repeat(c.depth)}${esc(c.name)}</option>`).join('')}</select>
    <label>Brand</label><select name="brand"><option value="">All</option>${brands.brands.map((b) => `<option value="${esc(b.slug)}" ${q.brand === b.slug ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
    <label>Min price ₹</label><input name="min_price" type="number" min="0" value="${esc(q.min_price || '')}">
    <label>Max price ₹</label><input name="max_price" type="number" min="0" value="${esc(q.max_price || '')}">
    <label>Min rating</label><select name="min_rating"><option value="">Any</option>${[4, 3, 2].map((r) => `<option ${q.min_rating == r ? 'selected' : ''}>${r}</option>`).join('')}</select>
    <label>Min discount %</label><input name="min_discount" type="number" min="0" max="90" value="${esc(q.min_discount || '')}">
    <label><input type="checkbox" name="available" value="1" style="width:auto" ${q.available ? 'checked' : ''}> In stock only</label>
    <label>Sort</label><select name="sort">${[['relevance', 'Relevance'], ['popularity', 'Popularity'], ['price_asc', 'Price: low to high'], ['price_desc', 'Price: high to low'], ['rating', 'Rating'], ['newest', 'Newest']].map(([v, l]) => `<option value="${v}" ${q.sort === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <p><button class="btn" type="submit">Apply</button> <a class="btn secondary" href="#/shop">Clear</a></p>
  </form>
  <div>${productGrid(d.products)}
  <p class="row">${page > 1 ? `<a class="btn secondary small" href="${pageLink(page - 1)}">← Prev</a>` : ''}<span>Page ${page} of ${pages}</span>${page < pages ? `<a class="btn secondary small" href="${pageLink(page + 1)}">Next →</a>` : ''}</p></div></div>`;
}
async function viewProduct(slug) {
  const { product: p, related, reviews } = await get('/api/v1/products/' + encodeURIComponent(slug));
  const img = p.images[0]?.url;
  return `<div class="cols2" style="grid-template-columns:1fr 1fr">
  <div class="gallery">${img ? `<img id="main-img" src="${esc(img)}" alt="${esc(p.name)}">` : '<div class="empty">No image</div>'}
    <div class="thumbs">${p.images.map((i, ix) => `<img src="${esc(i.url)}" data-action="thumb" data-src="${esc(i.url)}" class="${ix === 0 ? 'on' : ''}" alt="">`).join('')}</div></div>
  <div><p class="muted">${p.category ? `<a href="#/shop?category=${esc(p.category.slug)}">${esc(p.category.name)}</a> · ` : ''}${p.brand ? esc(p.brand.name) : ''}</p>
  <h1>${esc(p.name)}</h1>
  <p>${p.rating ? `★ ${p.rating} (${p.review_count} reviews)` : 'No reviews yet'}${p.seller ? ` · Sold by <strong>${esc(p.seller.business_name)}</strong>` : ''}</p>
  <p><span class="price" style="font-size:28px">${money(p.price_paise)}</span> ${p.mrp_paise > p.price_paise ? `<span class="mrp">${money(p.mrp_paise)}</span> <span class="off">${p.discount_percent}% off</span>` : ''}</p>
  <p class="muted">GST ${p.gst_bps / 100}% ${p.gst_inclusive ? 'included in price' : 'added at checkout'} · ${p.available_stock > 0 ? `${p.available_stock} in stock` : 'Out of stock'}</p>
  <form data-form="product-buy">
    <label>Variant</label><select name="variant_id">${p.variants.map((v) => `<option value="${v.id}">${esc(v.sku)} ${Object.entries(v.attributes || {}).map(([k, val]) => `${esc(k)}: ${esc(val)}`).join(', ')} — ${money(v.effective_price_paise)} (${Math.max(0, v.stock.available)} available)</option>`).join('')}</select>
    <label>Quantity</label><input name="qty" type="number" value="1" min="1" max="100" style="width:110px">
    <p class="row"><button class="btn" type="submit" ${p.available_stock ? '' : 'disabled'}>Add to cart</button>
    <button class="btn secondary" type="button" data-action="buy-now">Buy now</button>
    <button class="btn secondary" type="button" data-action="wishlist-variant">♡ Wishlist</button></p>
  </form>
  <h3>Description</h3><p>${esc(p.description || '—')}</p>
  ${p.specifications ? `<h3>Specifications</h3><p style="white-space:pre-wrap">${esc(p.specifications)}</p>` : ''}
  <p class="muted">Returns within ${S.settings.return_window_days} days of delivery. ${S.settings.free_shipping_above_paise ? `Free shipping above ${money(S.settings.free_shipping_above_paise)}.` : ''}</p>
  </div></div>
  <h2>Reviews</h2>
  ${reviews.length ? reviews.map((r) => `<div class="card" style="margin-bottom:10px"><strong>${'★'.repeat(r.rating)}</strong> ${esc(r.title || '')}<p>${esc(r.body || '')}</p><p class="muted">${esc(r.reviewer_name)} · verified purchase · ${date(r.created_at)}</p></div>`).join('') : '<div class="empty">No reviews yet. Verified purchasers can review after delivery.</div>'}
  ${S.user ? `<form class="card" data-form="review" data-id="${p.id}" style="margin-top:14px"><h3>Write a review</h3>
    <label>Rating</label><select name="rating">${[5, 4, 3, 2, 1].map((r) => `<option>${r}</option>`).join('')}</select>
    <label>Title</label><input name="title"><label>Review</label><textarea name="body"></textarea>
    <p><button class="btn" type="submit">Submit review</button></p></form>` : '<p><a href="#/login">Login</a> to review (verified purchasers only).</p>'}
  ${related.length ? `<h2>Related products</h2>${productGrid(related)}` : ''}`;
}
function cartTable(d, editable = true) {
  if (!d.items.length) return '<div class="empty">Your cart is empty. <a href="#/shop">Continue shopping</a></div>';
  return `<div class="tablewrap"><table><tr><th>Item</th><th>Price</th><th>Qty</th><th>Line total</th>${editable ? '<th></th>' : ''}</tr>
  ${d.items.map((i) => `<tr><td><strong>${esc(i.product_name)}</strong><br><span class="muted">${esc(i.sku)} ${Object.entries(i.attributes || {}).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(', ')}</span></td>
    <td>${money(i.unit_price_paise)}</td>
    <td>${editable ? `<input type="number" min="0" max="100" value="${i.qty}" style="width:76px" data-cart-qty="${i.variant_id}">` : i.qty}</td>
    <td>${money(i.line_total_paise)}</td>
    ${editable ? `<td><button class="btn small danger" data-action="cart-remove" data-id="${i.variant_id}">Remove</button></td>` : ''}</tr>`).join('')}
  </table></div>
  <div class="card" style="margin-top:14px">
    <p class="row"><span class="grow">Subtotal</span>${money(d.subtotal_paise)}</p>
    ${d.discount_paise ? `<p class="row"><span class="grow">Coupon discount ${d.coupon ? '(' + esc(d.coupon.code) + ')' : ''}</span>−${money(d.discount_paise)}</p>` : ''}
    <p class="row"><span class="grow">GST (breakup)</span>${money(d.tax_paise)}</p>
    <p class="row"><span class="grow">Shipping</span>${d.shipping_paise ? money(d.shipping_paise) : 'Free'}</p>
    <p class="row" style="font-size:19px"><strong class="grow">Total</strong><strong>${money(d.total_paise)}</strong></p>
  </div>`;
}
async function viewCart(q) {
  const d = await get('/api/v1/cart' + (q.coupon ? '?coupon=' + encodeURIComponent(q.coupon) : ''));
  return `<h1>Cart</h1>${cartTable(d)}
  ${d.items.length ? `<form class="row" data-form="coupon" style="margin-top:14px"><input name="code" placeholder="Coupon code" value="${esc(q.coupon || '')}" style="max-width:240px">
    <button class="btn secondary" type="submit">Apply coupon</button>
    <a class="btn" href="#/checkout${q.coupon ? '?coupon=' + encodeURIComponent(q.coupon) : ''}">Checkout →</a></form>` : ''}`;
}
async function viewCheckout(q) {
  const d = await get('/api/v1/cart' + (q.coupon ? '?coupon=' + encodeURIComponent(q.coupon) : ''));
  if (!d.items.length) return '<h1>Checkout</h1><div class="empty">Your cart is empty.</div>';
  const addresses = S.user ? (await get('/api/v1/account/addresses')).addresses : [];
  const rz = S.integrations.razorpay?.configured;
  return `<h1>Checkout</h1><div class="cols2"><div>
  <form class="card" data-form="checkout" data-coupon="${esc(q.coupon || '')}">
    <h3>Delivery address</h3>
    ${addresses.length ? `<label>Saved address</label><select name="address_id"><option value="">— Enter new address below —</option>
      ${addresses.map((a) => `<option value="${a.id}" ${a.is_default ? 'selected' : ''}>${esc(a.label)}: ${esc(a.name)}, ${esc(a.line1)}, ${esc(a.city)} ${esc(a.pincode)}</option>`).join('')}</select>` : ''}
    <label>Name</label><input name="name" value="${esc(S.user?.name || '')}">
    <label>Phone</label><input name="phone" value="${esc(S.user?.phone || '')}">
    ${S.user ? '' : '<label>Email (for order updates)</label><input name="email" type="email" required>'}
    <label>Address line 1</label><input name="line1"><label>Line 2</label><input name="line2">
    <label>City</label><input name="city"><label>State</label><input name="state"><label>Pincode</label><input name="pincode">
    ${S.user ? '<p class="muted">A new address entered here is saved automatically — next time just select it above.</p>' : ''}
    <h3>Payment</h3>
    <label><input type="radio" name="payment_method" value="cod" checked style="width:auto" ${S.settings.cod_enabled ? '' : 'disabled'}> Cash on Delivery ${S.settings.cod_enabled ? '' : '(disabled by store)'}</label>
    <label><input type="radio" name="payment_method" value="razorpay" style="width:auto" ${rz ? '' : 'disabled'}> UPI / Cards / Netbanking via Razorpay ${rz ? '' : '— awaiting credentials'}</label>
    ${rz ? '' : awaiting('Razorpay online payment')}
    <label>Order notes</label><textarea name="notes"></textarea>
    <p><button class="btn" type="submit">Place order</button></p>
  </form></div><div><h3>Order summary</h3>${cartTable(d, false)}</div></div>`;
}
async function viewWishlist() {
  if (!S.user) return '<h1>Wishlist</h1><div class="empty">Please <a href="#/login">login</a> to use the wishlist.</div>';
  const d = await get('/api/v1/wishlist');
  return `<h1>Wishlist</h1>${d.items.length ? `<div class="tablewrap"><table><tr><th>Product</th><th>Price</th><th>Stock</th><th></th></tr>
  ${d.items.map((i) => `<tr><td><a href="#/product/${esc(i.slug)}">${esc(i.name)}</a><br><span class="muted">${esc(i.sku)}</span></td><td>${money(i.price_paise)}</td>
  <td>${i.available > 0 ? 'In stock' : 'Out of stock'}</td>
  <td class="row"><button class="btn small" data-action="wishlist-move" data-id="${i.variant_id}">Move to cart</button>
  <button class="btn small danger" data-action="wishlist-remove" data-id="${i.variant_id}">Remove</button></td></tr>`).join('')}</table></div>`
  : '<div class="empty">Your wishlist is empty.</div>'}`;
}

// ---------- auth / account ----------
const authCard = (inner) => `<div class="card" style="max-width:460px;margin:30px auto">${inner}</div>`;
function viewLogin() {
  const g = S.integrations.google_oauth?.configured;
  return authCard(`<h1>Login</h1><form data-form="login">
  <label>Email</label><input name="email" type="email" required>
  <label>Password</label><input name="password" type="password" required>
  <p><button class="btn" type="submit" style="width:100%">Login</button></p></form>
  <p><button class="btn secondary" style="width:100%" ${g ? 'data-action="google-login"' : 'disabled'}>Continue with Google ${g ? '' : '— awaiting credentials'}</button></p>
  <p class="muted">Phone OTP login — awaiting SMS provider credentials.</p>
  <p><a href="#/forgot">Forgot password?</a> · New here? <a href="#/register">Register</a></p>`);
}
function viewRegister() {
  return authCard(`<h1>Create account</h1><form data-form="register">
  <label>Name</label><input name="name" required>
  <label>Email</label><input name="email" type="email" required>
  <label>Phone</label><input name="phone">
  <label>Password (8+ characters)</label><input name="password" type="password" required minlength="8">
  <p><button class="btn" type="submit" style="width:100%">Register</button></p></form>
  <p>Already registered? <a href="#/login">Login</a></p>`);
}
function viewForgot() {
  return authCard(`<h1>Forgot password</h1><form data-form="forgot">
  <label>Email</label><input name="email" type="email" required>
  <p><button class="btn" type="submit" style="width:100%">Send reset link</button></p></form>
  ${S.integrations.email?.configured ? '' : awaiting('Email delivery')}
  <p><a href="#/login">Back to login</a></p>`);
}
function viewReset(q) {
  return authCard(`<h1>Reset password</h1><form data-form="reset">
  <input type="hidden" name="token" value="${esc(q.token || '')}">
  <label>New password (8+ characters)</label><input name="new_password" type="password" required minlength="8">
  <p><button class="btn" type="submit" style="width:100%">Set new password</button></p></form>`);
}
function tabs(base, items, current) {
  return `<div class="tabs">${items.map(([k, l]) => `<a href="${base}?tab=${k}" class="${current === k ? 'on' : ''}">${l}</a>`).join('')}</div>`;
}
function orderRow(o, adminLink = false) {
  return `<tr><td><a href="#/${adminLink ? 'admin-order' : 'order'}/${o.id}">${esc(o.order_number)}</a><br><span class="muted">${date(o.created_at)}</span></td>
  <td>${o.items.map((i) => esc(i.product_name) + ' ×' + i.qty).join('<br>')}</td>
  <td>${money(o.total_paise)}</td><td>${badge(o.status)}</td><td>${esc(o.payment_method)} ${badge(o.payment_status)}</td></tr>`;
}
const ordersTable = (orders, adminLink) => orders.length
  ? `<div class="tablewrap"><table><tr><th>Order</th><th>Items</th><th>Total</th><th>Status</th><th>Payment</th></tr>${orders.map((o) => orderRow(o, adminLink)).join('')}</table></div>`
  : '<div class="empty">No orders yet.</div>';
async function viewAccount(q) {
  if (!S.user) return '<div class="empty">Please <a href="#/login">login</a>.</div>';
  const tab = q.tab || 'orders';
  let body = '';
  if (tab === 'orders') body = ordersTable((await get('/api/v1/orders')).orders);
  else if (tab === 'addresses') {
    const { addresses } = await get('/api/v1/account/addresses');
    body = `${addresses.map((a) => `<div class="card" style="margin-bottom:10px"><strong>${esc(a.label)}</strong> ${a.is_default ? badge('default') : ''}
      <p>${esc(a.name)} · ${esc(a.phone)}<br>${esc(a.line1)} ${esc(a.line2 || '')}, ${esc(a.city)}, ${esc(a.state)} ${esc(a.pincode)}</p>
      <button class="btn small danger" data-action="address-delete" data-id="${a.id}">Delete</button></div>`).join('') || '<div class="empty">No saved addresses.</div>'}
    <form class="card" data-form="address"><h3>Add address</h3>
      <label>Label</label><input name="label" value="Home"><label>Name</label><input name="name" required>
      <label>Phone</label><input name="phone" required><label>Line 1</label><input name="line1" required>
      <label>Line 2</label><input name="line2"><label>City</label><input name="city" required>
      <label>State</label><input name="state" required><label>Pincode</label><input name="pincode" required>
      <label><input type="checkbox" name="is_default" style="width:auto"> Default address</label>
      <p><button class="btn" type="submit">Save address</button></p></form>`;
  } else if (tab === 'returns') {
    const { returns } = await get('/api/v1/account/returns');
    body = returns.length ? `<div class="tablewrap"><table><tr><th>Order</th><th>Reason</th><th>Refund</th><th>Status</th><th>Date</th></tr>
      ${returns.map((r) => `<tr><td>${esc(r.order_number)}</td><td>${esc(r.reason)}</td><td>${money(r.refund_amount_paise)}</td><td>${badge(r.status)}</td><td>${date(r.created_at)}</td></tr>`).join('')}</table></div>`
      : '<div class="empty">No returns. Open a delivered order to request a return.</div>';
  } else if (tab === 'tickets') {
    const { tickets } = await get('/api/v1/support/tickets');
    body = `${tickets.length ? `<div class="tablewrap"><table><tr><th>Subject</th><th>Category</th><th>Priority</th><th>Status</th><th></th></tr>
      ${tickets.map((t) => `<tr><td>${esc(t.subject)}</td><td>${esc(t.category)}</td><td>${esc(t.priority)}</td><td>${badge(t.status)}</td><td><a class="btn small secondary" href="#/ticket/${t.id}">Open</a></td></tr>`).join('')}</table></div>` : '<div class="empty">No support tickets.</div>'}
    <form class="card" data-form="ticket" style="margin-top:14px"><h3>New ticket</h3>
      <label>Category</label><select name="category"><option>general</option><option>order</option><option>return</option><option>refund</option><option>payment</option></select>
      <label>Priority</label><select name="priority"><option>low</option><option selected>normal</option><option>high</option><option>urgent</option></select>
      <label>Subject</label><input name="subject" required><label>Message</label><textarea name="message" required></textarea>
      <p><button class="btn" type="submit">Create ticket</button></p></form>`;
  } else if (tab === 'notifications') {
    const { notifications } = await get('/api/v1/account/notifications');
    body = `<p><button class="btn small secondary" data-action="notifications-read">Mark all read</button></p>` +
      (notifications.length ? notifications.map((n) => `<div class="card" style="margin-bottom:10px"><strong>${esc(n.title)}</strong> ${badge(n.status)}<p>${esc(n.body || '')}</p><p class="muted">${date(n.created_at)}</p></div>`).join('')
      : '<div class="empty">No notifications.</div>');
  } else if (tab === 'security') {
    const { sessions } = await get('/api/v1/auth/sessions');
    body = `<form class="card" data-form="change-password"><h3>Change password</h3>
      <label>Current password</label><input name="current_password" type="password" required>
      <label>New password</label><input name="new_password" type="password" required minlength="8">
      <p><button class="btn" type="submit">Change password</button></p></form>
    <h3>Sessions / devices</h3><div class="tablewrap"><table><tr><th>Device</th><th>IP</th><th>Created</th><th>Status</th><th></th></tr>
    ${sessions.map((s) => `<tr><td>${esc((s.user_agent || '').slice(0, 60))}${s.current ? ' <strong>(this device)</strong>' : ''}</td><td>${esc(s.ip || '')}</td><td>${date(s.created_at)}</td>
      <td>${s.revoked_at ? badge('revoked') : badge('active')}</td>
      <td>${!s.revoked_at && !s.current ? `<button class="btn small danger" data-action="session-revoke" data-id="${s.id}">Revoke</button>` : ''}</td></tr>`).join('')}</table></div>
    <form class="card" data-form="delete-account" style="margin-top:16px"><h3>Delete account</h3>
      <label>Confirm password</label><input name="password" type="password" required>
      <p><button class="btn danger" type="submit">Delete my account</button></p></form>`;
  } else {
    body = `<form class="card" data-form="profile"><h3>Profile</h3>
      <label>Name</label><input name="name" value="${esc(S.user.name)}">
      <label>Email</label><input value="${esc(S.user.email)}" disabled>
      <label>Phone</label><input name="phone" value="${esc(S.user.phone || '')}">
      <p class="muted">Role: ${esc(S.user.role)}${S.user.seller ? ` · Seller: ${esc(S.user.seller.business_name)} (${esc(S.user.seller.status)})` : ''}</p>
      <p><button class="btn" type="submit">Save profile</button></p></form>`;
  }
  return `<h1>My account</h1>${tabs('#/account', [['profile', 'Profile'], ['orders', 'Orders'], ['addresses', 'Addresses'], ['returns', 'Returns'], ['tickets', 'Support'], ['notifications', 'Notifications'], ['security', 'Security']], tab)}${body}`;
}
async function viewOrder(id, isAdmin = false) {
  const { order: o } = await get((isAdmin ? '/api/v1/admin/orders/' : '/api/v1/orders/') + id);
  return `<h1>Order ${esc(o.order_number)}</h1>
  <p>${badge(o.status)} ${esc(o.payment_method)} ${badge(o.payment_status)} · ${date(o.created_at)}</p>
  <div class="cols2"><div>
  <div class="tablewrap"><table><tr><th>Item</th><th>Qty</th><th>Price</th><th>GST</th><th>Total</th><th>Fulfilment</th></tr>
  ${o.items.map((i) => `<tr><td><strong>${esc(i.product_name)}</strong><br><span class="muted">${esc(i.sku)}</span></td><td>${i.qty}</td><td>${money(i.unit_price_paise)}</td><td>${money(i.line_tax_paise)}</td><td>${money(i.line_total_paise)}</td><td>${badge(i.fulfilment_status)}</td></tr>`).join('')}
  </table></div>
  <div class="card" style="margin-top:14px">
    <p class="row"><span class="grow">Subtotal</span>${money(o.subtotal_paise)}</p>
    <p class="row"><span class="grow">Discount</span>−${money(o.discount_paise)}</p>
    <p class="row"><span class="grow">GST breakup</span>${money(o.tax_paise)}</p>
    <p class="row"><span class="grow">Shipping</span>${money(o.shipping_paise)}</p>
    <p class="row" style="font-size:18px"><strong class="grow">Total</strong><strong>${money(o.total_paise)}</strong></p>
    <p class="row"><a class="btn secondary small" href="/api/v1/orders/${o.id}/invoice" target="_blank" rel="noopener">Download invoice</a>
    ${!isAdmin && !['shipped', 'out_for_delivery', 'delivered', 'cancelled'].includes(o.status) ? `<button class="btn small danger" data-action="order-cancel" data-id="${o.id}">Cancel order</button>` : ''}</p>
  </div>
  ${o.refunds.length ? `<h3>Refunds</h3>${o.refunds.map((r) => `<p>${money(r.amount_paise)} — ${badge(r.status)} ${esc(r.reason || '')}</p>`).join('')}` : ''}
  ${!isAdmin && o.status === 'delivered' ? `<form class="card" data-form="return" data-id="${o.id}" style="margin-top:14px"><h3>Request return</h3>
    <label>Item</label><select name="order_item_id">${o.items.map((i) => `<option value="${i.id}">${esc(i.product_name)} — ${money(i.line_total_paise)}</option>`).join('')}</select>
    <label>Reason</label><select name="reason"><option>Damaged</option><option>Wrong item</option><option>Defective</option><option>Changed mind</option><option>Other</option></select>
    <label>Details</label><textarea name="details"></textarea>
    <p><button class="btn" type="submit">Request return</button></p></form>` : ''}
  ${isAdmin ? `<div class="card" style="margin-top:14px"><h3>Admin actions</h3>
    <form data-form="admin-order-status" data-id="${o.id}"><label>Status</label>
      <select name="status">${['confirmed', 'processing', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'delivery_failed', 'cancelled', 'returned_to_origin'].map((s) => `<option ${o.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
      <label>Message</label><input name="message"><p><button class="btn" type="submit">Update status</button></p></form>
    ${o.payment_method === 'cod' && o.payment_status !== 'paid' ? `<p><button class="btn secondary" data-action="collect-cod" data-id="${o.id}">Mark COD collected</button></p>` : ''}
    <form data-form="admin-refund" data-id="${o.id}"><label>Refund amount ₹</label><input name="amount" type="number" step="0.01" min="0">
      <label>Reason</label><input name="reason"><p><button class="btn secondary" type="submit">Create refund</button></p></form>
    <form data-form="shipment" data-admin="1"><input type="hidden" name="order_id" value="${o.id}">
      <label>Carrier</label><input name="carrier" required placeholder="e.g. Delhivery (manual)"><label>AWB</label><input name="awb">
      <p><button class="btn secondary" type="submit">Create shipment</button></p>
      ${S.integrations.shiprocket?.configured ? '' : '<p class="muted">Shiprocket AWB/labels: awaiting credentials — manual courier entry works now.</p>'}</form>
  </div>` : ''}
  </div><div>
  <div class="card"><h3>Delivery address</h3><p>${esc(o.address.name || '')}<br>${esc(o.address.line1 || '')} ${esc(o.address.line2 || '')}<br>${esc(o.address.city || '')}, ${esc(o.address.state || '')} ${esc(o.address.pincode || '')}<br>${esc(o.address.phone || '')}</p></div>
  <h3>Tracking timeline</h3><div class="timeline">
    ${o.events.map((e) => `<div><strong>${esc(e.status.replace(/_/g, ' '))}</strong><br>${esc(e.message || '')}<br><span class="muted">${date(e.created_at)}</span></div>`).join('')}
    ${o.shipments.map((s) => `<div><strong>Shipment — ${esc(s.carrier)}</strong> ${s.awb ? 'AWB ' + esc(s.awb) : ''} ${badge(s.status)}
      ${s.events.map((e) => `<br>${esc(e.status.replace(/_/g, ' '))} ${esc(e.location || '')} <span class="muted">${date(e.created_at)}</span>`).join('')}</div>`).join('')}
  </div></div></div>`;
}
async function viewTicket(id) {
  const { ticket: t, messages } = await get('/api/v1/support/tickets/' + id);
  return `<h1>${esc(t.subject)}</h1><p>${badge(t.status)} ${esc(t.category)} · ${esc(t.priority)} priority</p>
  ${messages.map((m) => `<div class="card" style="margin-bottom:10px"><strong>${esc(m.author_name || 'User')}</strong> <span class="muted">${esc(m.author_role || '')} · ${date(m.created_at)}${m.is_internal ? ' · internal note' : ''}</span><p>${esc(m.body)}</p></div>`).join('')}
  <form class="card" data-form="ticket-reply" data-id="${t.id}"><label>Reply</label><textarea name="body" required></textarea>
  ${S.user?.role === 'admin' ? '<label><input type="checkbox" name="is_internal" style="width:auto"> Internal note (customer cannot see)</label>' : ''}
  <p><button class="btn" type="submit">Send</button></p></form>`;
}
async function viewFaq() {
  const { faqs } = await get('/api/v1/faqs');
  return `<h1>Help &amp; FAQ</h1>${faqs.length ? faqs.map((f) => `<div class="card" style="margin-bottom:10px"><h3>${esc(f.question)}</h3><p>${esc(f.answer)}</p><p class="muted">${esc(f.category)}</p></div>`).join('') : '<div class="empty">No FAQs published yet.</div>'}
  <p>Still need help? <a href="#/account?tab=tickets">Open a support ticket</a>.</p>`;
}

// ---------- seller ----------
async function viewSell() {
  if (!S.user) return `<h1>Sell on ${esc(S.settings.store_name)}</h1><p>Please <a href="#/login">login</a> or <a href="#/register">register</a> first, then apply as a seller.</p>`;
  if (S.user.seller) return `<h1>Seller application</h1><div class="card"><p><strong>${esc(S.user.seller.business_name)}</strong> — ${badge(S.user.seller.status)}</p>
    ${S.user.seller.status === 'approved' ? '<p><a class="btn" href="#/seller">Open seller dashboard</a></p>' : '<p class="muted">Your application is with the admin team. You will get an in-app notification when it is decided.</p>'}</div>`;
  return `<h1>Become a seller</h1><form class="card" data-form="seller-apply" style="max-width:640px">
  <label>Business name *</label><input name="business_name" required>
  <label>GSTIN</label><input name="gstin"><label>PAN</label><input name="pan">
  <label>Store description</label><textarea name="store_description"></textarea>
  <label>Return address</label><textarea name="return_address"></textarea>
  <label>Bank name</label><input name="bank_name"><label>Bank account number</label><input name="bank_account">
  <label>IFSC</label><input name="bank_ifsc">
  <p class="muted">Only the last 4 digits of your account number are stored until payout setup.</p>
  <p><button class="btn" type="submit">Submit application</button></p></form>`;
}
function productForm(p, categories, brands, formName) {
  const flat = []; const walk = (l, d) => l.forEach((c) => { flat.push({ ...c, depth: d }); walk(c.children || [], d + 1); }); walk(categories, 0);
  const v = p?.variants?.[0] || {};
  return `<form class="card" data-form="${formName}" ${p ? `data-id="${p.id}"` : ''}>
  <h3>${p ? 'Edit' : 'New'} product</h3>
  <label>Name *</label><input name="name" required value="${esc(p?.name || '')}">
  <label>Category</label><select name="category_id"><option value="">—</option>${flat.map((c) => `<option value="${c.id}" ${p?.category_id === c.id ? 'selected' : ''}>${'— '.repeat(c.depth)}${esc(c.name)}</option>`).join('')}</select>
  <label>Brand</label><select name="brand_id"><option value="">—</option>${brands.map((b) => `<option value="${b.id}" ${p?.brand_id === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
  <label>Selling price ₹ *</label><input name="price" type="number" step="0.01" min="0" required value="${p ? p.price_paise / 100 : ''}">
  <label>MRP ₹</label><input name="mrp" type="number" step="0.01" min="0" value="${p ? p.mrp_paise / 100 : ''}">
  <label>GST %</label><input name="gst_percent" type="number" step="0.01" min="0" max="100" value="${p ? p.gst_bps / 100 : 18}">
  <label><input type="checkbox" name="gst_inclusive" style="width:auto" ${!p || p.gst_inclusive ? 'checked' : ''}> Price includes GST</label>
  <label><input type="checkbox" name="featured" style="width:auto" ${p?.featured ? 'checked' : ''}> Featured on homepage</label>
  <label>SKU *</label><input name="sku" required value="${esc(v.sku || '')}">
  <label>Barcode</label><input name="barcode" value="${esc(v.barcode || '')}">
  <label>Variant attributes (JSON, e.g. {"Size":"L"})</label><input name="attributes" value="${esc(JSON.stringify(v.attributes || {}))}">
  <label>Description</label><textarea name="description">${esc(p?.description || '')}</textarea>
  <label>Specifications</label><textarea name="specifications">${esc(p?.specifications || '')}</textarea>
  <label>Image URL</label><input name="image_url" value="${esc(p?.images?.[0]?.url || '')}" placeholder="https://… or upload below">
  <label>…or upload image (PNG/JPG/WebP/GIF, max 2 MB)</label><input name="image_file" type="file" accept="image/png,image/jpeg,image/webp,image/gif">
  ${formName === 'admin-product' ? `<label>Status</label><select name="status">${['active', 'draft', 'pending', 'inactive'].map((s) => `<option ${p?.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>` : '<p class="muted">Seller products go live after admin approval.</p>'}
  <p><button class="btn" type="submit">Save product</button></p></form>`;
}
async function viewSeller(q) {
  if (!S.user) return '<div class="empty">Please <a href="#/login">login</a>.</div>';
  if (!S.user.seller || S.user.seller.status !== 'approved')
    return `<h1>Seller dashboard</h1><div class="empty">Your seller account is ${esc(S.user.seller?.status || 'not created')}. <a href="#/sell">Seller application</a></div>`;
  const tab = q.tab || 'dashboard';
  let body = '';
  if (tab === 'dashboard') {
    const d = await get('/api/v1/seller/dashboard');
    body = `<div class="statgrid">
      ${[['Revenue', money(d.revenue_paise)], ['Orders', d.orders], ['Pending items', d.pending_items], ['Products', `${d.active_products}/${d.products} active`],
        ['Commission charged', money(d.commission_paise)], ['Payable (unsettled)', money(d.payable_paise)]]
        .map(([l, n]) => `<div class="card stat"><div class="muted">${l}</div><div class="num">${n}</div></div>`).join('')}</div>
      <h3>Low stock</h3>${d.low_stock.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Product</th><th>Available</th><th>Reorder at</th></tr>
      ${d.low_stock.map((r) => `<tr><td>${esc(r.sku)}</td><td>${esc(r.name)}</td><td>${r.on_hand - r.reserved}</td><td>${r.reorder_level}</td></tr>`).join('')}</table></div>` : '<div class="empty">No low-stock items.</div>'}`;
  } else if (tab === 'products') {
    const [{ products }, cats, brands] = await Promise.all([get('/api/v1/seller/products'), get('/api/v1/categories'), get('/api/v1/brands')]);
    const editing = q.edit ? products.find((p) => p.id === q.edit) : null;
    body = `<div class="tablewrap"><table><tr><th>Product</th><th>Price</th><th>Stock</th><th>Status</th><th></th></tr>
      ${products.map((p) => `<tr><td><strong>${esc(p.name)}</strong><br><span class="muted">${esc(p.variants[0]?.sku || '')}</span></td><td>${money(p.price_paise)}</td>
      <td>${p.available_stock}</td><td>${badge(p.status)}</td>
      <td class="row"><a class="btn small secondary" href="#/seller?tab=products&edit=${p.id}">Edit</a>
      <button class="btn small danger" data-action="seller-product-delete" data-id="${p.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="5">No products yet.</td></tr>'}</table></div>
      <div style="margin-top:16px">${productForm(editing, cats.categories, brands.brands, 'seller-product')}</div>`;
  } else if (tab === 'inventory') {
    const [{ inventory }, { warehouses }] = await Promise.all([get('/api/v1/seller/inventory'), get('/api/v1/warehouses')]);
    body = warehouses.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Product</th><th>Warehouse</th><th>On hand</th><th>Reserved</th><th>Available</th></tr>
      ${inventory.map((r) => `<tr><td>${esc(r.sku)}</td><td>${esc(r.product_name)}</td><td>${esc(r.warehouse_name || '—')}</td><td>${r.on_hand}</td><td>${r.reserved}</td><td>${r.available}</td></tr>`).join('')}</table></div>
      <form class="card" data-form="seller-stock" style="margin-top:14px"><h3>Set stock</h3>
      <label>Variant</label><select name="variant_id">${[...new Map(inventory.map((r) => [r.variant_id, r])).values()].map((r) => `<option value="${r.variant_id}">${esc(r.sku)} — ${esc(r.product_name)}</option>`).join('')}</select>
      <label>Warehouse</label><select name="warehouse_id">${warehouses.map((w) => `<option value="${w.id}">${esc(w.name)} (${esc(w.code)})</option>`).join('')}</select>
      <label>On-hand quantity</label><input name="on_hand" type="number" min="0" required>
      <label>Reorder level</label><input name="reorder_level" type="number" min="0" value="5">
      <p><button class="btn" type="submit">Save stock</button></p></form>`
      : '<div class="empty">No warehouse exists yet — the admin must create one before stock can be set.</div>';
  } else if (tab === 'orders') {
    const { orders } = await get('/api/v1/seller/orders');
    body = orders.length ? orders.map((o) => `<div class="card" style="margin-bottom:12px">
      <strong>${esc(o.order_number)}</strong> ${badge(o.status)} <span class="muted">${date(o.created_at)} · ${esc(o.address.city || '')} ${esc(o.address.pincode || '')}</span>
      ${o.items.map((i) => `<form class="row" data-form="seller-fulfilment" data-id="${i.id}" style="margin-top:8px">
        <span class="grow">${esc(i.product_name)} ×${i.qty} — ${money(i.line_total_paise)} (commission ${money(i.commission_paise)})</span>
        <select name="fulfilment_status" style="width:190px">${['pending', 'processing', 'packed', 'shipped', 'out_for_delivery', 'delivered'].map((s) => `<option ${i.fulfilment_status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <button class="btn small" type="submit">Update</button></form>`).join('')}
      <form class="row" data-form="shipment" style="margin-top:10px"><input type="hidden" name="order_id" value="${o.id}">
        <input name="carrier" placeholder="Carrier (manual)" required style="max-width:200px"><input name="awb" placeholder="AWB" style="max-width:180px">
        <button class="btn small secondary" type="submit">Create shipment</button></form></div>`).join('')
      : '<div class="empty">No orders for your products yet.</div>';
  } else if (tab === 'returns') {
    const { returns } = await get('/api/v1/seller/returns');
    body = returns.length ? returns.map((r) => `<div class="card" style="margin-bottom:10px"><strong>${esc(r.order_number)}</strong> ${badge(r.status)}
      <p>${esc(r.reason)} — refund ${money(r.refund_amount_paise)}</p>
      <form class="row" data-form="return-status" data-id="${r.id}"><select name="status" style="width:220px">
      ${['approved', 'rejected', 'picked_up', 'quality_inspection', 'completed'].map((s) => `<option>${s}</option>`).join('')}</select>
      <button class="btn small" type="submit">Update return</button></form></div>`).join('') : '<div class="empty">No returns.</div>';
  } else if (tab === 'earnings') {
    const d = await get('/api/v1/seller/earnings');
    body = `<div class="statgrid"><div class="card stat"><div class="muted">Payable (unsettled)</div><div class="num">${money(d.payable_unpaid_paise)}</div></div>
      <div class="card stat"><div class="muted">Total commission</div><div class="num">${money(d.commission_paise)}</div></div></div>
      <h3>Settlements</h3>${d.settlements.length ? `<div class="tablewrap"><table><tr><th>Amount</th><th>Status</th><th>Reference</th><th>Date</th></tr>
      ${d.settlements.map((s) => `<tr><td>${money(s.amount_paise)}</td><td>${badge(s.status)}</td><td>${esc(s.reference || '')}</td><td>${date(s.created_at)}</td></tr>`).join('')}</table></div>` : '<div class="empty">No settlements yet.</div>'}
      <h3>Ledger</h3><div class="tablewrap"><table><tr><th>Type</th><th>Amount</th><th>Description</th><th>Date</th></tr>
      ${d.entries.map((e) => `<tr><td>${esc(e.type)}</td><td>${money(e.amount_paise)}</td><td>${esc(e.description || '')}</td><td>${date(e.created_at)}</td></tr>`).join('')}</table></div>`;
  } else {
    const { seller, documents } = await get('/api/v1/seller/me');
    body = `<form class="card" data-form="seller-profile"><h3>Store profile</h3>
      <label>Business name</label><input name="business_name" value="${esc(seller.business_name)}">
      <label>GSTIN</label><input name="gstin" value="${esc(seller.gstin || '')}"><label>PAN</label><input name="pan" value="${esc(seller.pan || '')}">
      <label>Store description</label><textarea name="store_description">${esc(seller.store_description || '')}</textarea>
      <label>Return address</label><textarea name="return_address">${esc(seller.return_address || '')}</textarea>
      <label>Logo URL</label><input name="logo_url" value="${esc(seller.logo_url || '')}">
      <label>Bank name</label><input name="bank_name" value="${esc(seller.bank_name || '')}">
      <label>Bank account (last 4 stored: ${esc(seller.bank_account_last4 || '—')})</label><input name="bank_account">
      <label>IFSC</label><input name="bank_ifsc" value="${esc(seller.bank_ifsc || '')}">
      <p><button class="btn" type="submit">Save profile</button></p></form>
      <form class="card" data-form="seller-document" style="margin-top:14px"><h3>KYC documents</h3>
      ${documents.map((d) => `<p>${esc(d.doc_type)} — <a href="${esc(d.file_url)}" target="_blank" rel="noopener">view</a> ${badge(d.status)}</p>`).join('') || '<p class="muted">None submitted.</p>'}
      <label>Document type</label><input name="doc_type" required placeholder="GST certificate">
      <label>File URL</label><input name="file_url" required>
      <p><button class="btn secondary" type="submit">Submit document</button></p></form>`;
  }
  return `<h1>Seller dashboard</h1>${tabs('#/seller', [['dashboard', 'Dashboard'], ['products', 'Products'], ['inventory', 'Inventory'], ['orders', 'Orders'], ['returns', 'Returns'], ['earnings', 'Earnings'], ['profile', 'Profile']], tab)}${body}`;
}

// ---------- admin ----------
async function viewAdmin(q) {
  if (!S.user || S.user.role !== 'admin') return '<div class="empty">Admin access only. <a href="#/login">Login</a></div>';
  const tab = q.tab || 'dashboard';
  let body = '';
  if (tab === 'dashboard') {
    const d = await get('/api/v1/admin/dashboard' + (q.from || q.to ? `?from=${q.from || ''}&to=${q.to || ''}` : ''));
    body = `<form class="row" data-form="admin-range"><label>From <input type="date" name="from" value="${esc(q.from || '')}" style="width:auto"></label>
      <label>To <input type="date" name="to" value="${esc(q.to || '')}" style="width:auto"></label><button class="btn small" type="submit">Apply</button></form>
    <div class="statgrid" style="margin-top:14px">
      ${[['Revenue', money(d.revenue_paise)], ['GMV', money(d.gmv_paise)], ['Orders', d.orders_total], ['Refunds', money(d.refunds_paise)],
        ['Commission', money(d.commission_paise)], ['Customers', d.customers], ['Sellers', `${d.sellers} (${d.sellers_pending} pending)`],
        ['Products', `${d.products} (${d.products_pending} pending)`], ['Low stock', d.low_stock], ['Out of stock', d.out_of_stock],
        ['Seller payable', money(d.seller_payable_paise)]].map(([l, n]) => `<div class="card stat"><div class="muted">${l}</div><div class="num">${n}</div></div>`).join('')}</div>
    <h3>Orders by status</h3><p>${d.orders_by_status.map((r) => `${badge(r.status)} ${r.n}`).join(' · ') || 'No orders yet.'}</p>
    <h3>Sales by day (revenue)</h3><canvas class="chart" id="sales-chart" width="1000" height="220"></canvas>
    <div class="cols2" style="grid-template-columns:1fr 1fr;margin-top:16px">
      <div><h3>Best sellers</h3>${d.best_sellers.length ? `<div class="tablewrap"><table><tr><th>Product</th><th>Qty</th><th>Revenue</th></tr>${d.best_sellers.map((r) => `<tr><td>${esc(r.product_name)}</td><td>${r.qty}</td><td>${money(r.revenue_paise)}</td></tr>`).join('')}</table></div>` : '<div class="empty">No sales yet.</div>'}</div>
      <div><h3>Top categories</h3>${d.top_categories.length ? `<div class="tablewrap"><table><tr><th>Category</th><th>Qty</th><th>Revenue</th></tr>${d.top_categories.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.qty}</td><td>${money(r.revenue_paise)}</td></tr>`).join('')}</table></div>` : '<div class="empty">No categories yet.</div>'}</div>
    </div>
    <h3>Recent orders</h3>${d.recent_orders.length ? `<div class="tablewrap"><table><tr><th>Order</th><th>Customer</th><th>Total</th><th>Status</th><th>Payment</th></tr>
      ${d.recent_orders.map((o) => `<tr><td><a href="#/admin-order/${o.id}">${esc(o.order_number)}</a></td><td>${esc(o.customer_name || '')}</td><td>${money(o.total_paise)}</td><td>${badge(o.status)}</td><td>${badge(o.payment_status)}</td></tr>`).join('')}</table></div>` : '<div class="empty">No orders yet.</div>'}
    <h3>Integrations</h3>${Object.entries(S.integrations).map(([k, v]) => `<p><strong>${esc(k)}</strong>: ${v.configured ? badge('operational') : badge('awaiting credentials')} <span class="muted">${esc(v.needs || '')}</span></p>`).join('')}`;
    setTimeout(() => drawChart(d.sales_by_day), 0);
  } else if (tab === 'products') {
    const status = q.status || '';
    const [{ products }, cats, brands] = await Promise.all([get('/api/v1/admin/products?pageSize=100' + (status ? '&status=' + status : '')), get('/api/v1/categories'), get('/api/v1/brands')]);
    const editing = q.edit ? products.find((p) => p.id === q.edit) : null;
    body = `<div class="chips">${['', 'pending', 'active', 'draft', 'rejected', 'inactive'].map((s) => `<a class="chip" href="#/admin?tab=products${s ? '&status=' + s : ''}">${s || 'all'}</a>`).join('')}</div>
    <div class="tablewrap"><table><tr><th>Product</th><th>Seller</th><th>Price</th><th>Stock</th><th>Status</th><th></th></tr>
    ${products.map((p) => `<tr><td><strong>${esc(p.name)}</strong><br><span class="muted">${esc(p.variants[0]?.sku || '')}</span></td><td>${esc(p.seller?.business_name || 'Store')}</td>
      <td>${money(p.price_paise)}</td><td>${p.available_stock}</td><td>${badge(p.status)}</td>
      <td class="row">${p.status === 'pending' ? `<button class="btn small" data-action="product-approve" data-id="${p.id}">Approve</button><button class="btn small danger" data-action="product-reject" data-id="${p.id}">Reject</button>` : ''}
      <a class="btn small secondary" href="#/admin?tab=products&edit=${p.id}">Edit</a>
      <button class="btn small danger" data-action="admin-product-delete" data-id="${p.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6">No products.</td></tr>'}</table></div>
    <div style="margin-top:16px">${productForm(editing, cats.categories, brands.brands, 'admin-product')}</div>`;
  } else if (tab === 'categories') {
    const [{ categories }, { brands }] = await Promise.all([get('/api/v1/categories'), get('/api/v1/brands')]);
    const flat = []; const walk = (l, d) => l.forEach((c) => { flat.push({ ...c, depth: d }); walk(c.children || [], d + 1); }); walk(categories, 0);
    body = `<div class="cols2" style="grid-template-columns:1fr 1fr"><div>
      <h3>Categories</h3><div class="tablewrap"><table><tr><th>Name</th><th>Slug</th><th>Commission</th><th></th></tr>
      ${flat.map((c) => `<tr><td>${'— '.repeat(c.depth)}${esc(c.name)}</td><td>${esc(c.slug)}</td><td>${c.commission_bps != null ? c.commission_bps / 100 + '%' : '—'}</td>
      <td><button class="btn small danger" data-action="category-delete" data-id="${c.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</table></div>
      <form class="card" data-form="category" style="margin-top:12px"><h3>New category</h3>
      <label>Name</label><input name="name" required>
      <label>Parent</label><select name="parent_id"><option value="">— top level —</option>${flat.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
      <label>Description</label><textarea name="description"></textarea>
      <label>Image URL</label><input name="image_url">
      <label>Commission % (blank = global)</label><input name="commission_percent" type="number" step="0.01">
      <label>Sort order</label><input name="sort_order" type="number" value="0">
      <p><button class="btn" type="submit">Create category</button></p></form></div>
      <div><h3>Brands</h3><div class="tablewrap"><table><tr><th>Name</th><th>Slug</th><th></th></tr>
      ${brands.map((b) => `<tr><td>${esc(b.name)}</td><td>${esc(b.slug)}</td><td><button class="btn small danger" data-action="brand-delete" data-id="${b.id}">Deactivate</button></td></tr>`).join('') || '<tr><td colspan="3">None</td></tr>'}</table></div>
      <form class="card" data-form="brand" style="margin-top:12px"><h3>New brand</h3>
      <label>Name</label><input name="name" required><label>Description</label><textarea name="description"></textarea>
      <label>Image URL</label><input name="image_url"><p><button class="btn" type="submit">Create brand</button></p></form></div></div>`;
  } else if (tab === 'orders') {
    const { orders } = await get('/api/v1/admin/orders?pageSize=100' + (q.status ? '&status=' + q.status : '') + (q.q ? '&q=' + encodeURIComponent(q.q) : ''));
    body = `<form class="row" data-form="admin-orders-search"><input name="q" placeholder="Search order / customer / email / phone" value="${esc(q.q || '')}" style="max-width:340px">
      <select name="status" style="max-width:220px"><option value="">All statuses</option>${['payment_pending', 'confirmed', 'processing', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'].map((s) => `<option ${q.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
      <button class="btn small" type="submit">Search</button>
      <a class="btn small secondary" href="/api/v1/admin/finance/export/orders.csv">Export CSV</a></form>
      <div style="margin-top:14px">${ordersTable(orders, true)}</div>`;
  } else if (tab === 'customers') {
    const { customers } = await get('/api/v1/admin/customers?pageSize=100' + (q.q ? '&q=' + encodeURIComponent(q.q) : ''));
    body = `<form class="row" data-form="admin-customers-search"><input name="q" placeholder="Search name/email/phone" value="${esc(q.q || '')}" style="max-width:320px"><button class="btn small" type="submit">Search</button></form>
    <div class="tablewrap" style="margin-top:14px"><table><tr><th>Name</th><th>Email</th><th>Role</th><th>Orders</th><th>Lifetime value</th><th>Status</th><th></th></tr>
    ${customers.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.email)}</td><td>${esc(c.role)}</td><td>${c.order_count}</td><td>${money(c.lifetime_value_paise)}</td><td>${badge(c.status)}</td>
      <td>${c.role !== 'admin' ? `<button class="btn small ${c.status === 'active' ? 'danger' : ''}" data-action="customer-status" data-id="${c.id}" data-status="${c.status === 'active' ? 'suspended' : 'active'}">${c.status === 'active' ? 'Suspend' : 'Activate'}</button>` : ''}</td></tr>`).join('')}</table></div>`;
  } else if (tab === 'sellers') {
    const { sellers } = await get('/api/v1/admin/sellers');
    body = sellers.length ? sellers.map((s) => `<div class="card" style="margin-bottom:12px">
      <strong>${esc(s.business_name)}</strong> ${badge(s.status)} <span class="muted">${esc(s.user_name)} · ${esc(s.email)} · GSTIN ${esc(s.gstin || '—')} · KYC ${esc(s.kyc_status)} · ${s.product_count} products · sales ${money(s.sales_paise)}</span>
      <form class="row" data-form="seller-admin" data-id="${s.id}" style="margin-top:10px">
        <select name="status" style="max-width:180px">${['pending', 'approved', 'rejected', 'suspended'].map((x) => `<option ${s.status === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
        <select name="kyc_status" style="max-width:180px">${['pending', 'verified', 'rejected'].map((x) => `<option ${s.kyc_status === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
        <input name="commission_percent" type="number" step="0.01" placeholder="Commission % (blank=global)" value="${s.commission_bps != null ? s.commission_bps / 100 : ''}" style="max-width:230px">
        <button class="btn small" type="submit">Save</button>
        <button class="btn small secondary" type="button" data-action="create-settlement" data-id="${s.id}">Create settlement</button></form></div>`).join('')
      : '<div class="empty">No seller applications yet.</div>';
  } else if (tab === 'coupons') {
    const { coupons } = await get('/api/v1/admin/coupons');
    body = `<div class="tablewrap"><table><tr><th>Code</th><th>Type</th><th>Value</th><th>Min order</th><th>Used</th><th>Active</th><th></th></tr>
    ${coupons.map((c) => `<tr><td><strong>${esc(c.code)}</strong></td><td>${c.type}</td><td>${c.type === 'percent' ? c.value / 100 + '%' : money(c.value)}</td>
      <td>${money(c.min_order_paise)}</td><td>${c.used_count}${c.usage_limit ? '/' + c.usage_limit : ''}</td><td>${c.is_active ? 'yes' : 'no'}</td>
      <td>${c.is_active ? `<button class="btn small danger" data-action="coupon-delete" data-id="${c.id}">Deactivate</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7">None</td></tr>'}</table></div>
    <form class="card" data-form="coupon-admin" style="margin-top:14px"><h3>New coupon</h3>
    <label>Code</label><input name="code" required>
    <label>Type</label><select name="type"><option value="percent">Percent off</option><option value="fixed">Fixed ₹ off</option></select>
    <label>Value (% or ₹)</label><input name="value" type="number" step="0.01" required>
    <label>Min order ₹</label><input name="min_order" type="number" step="0.01" value="0">
    <label>Max discount ₹ (percent coupons)</label><input name="max_discount" type="number" step="0.01">
    <label>Usage limit</label><input name="usage_limit" type="number">
    <label>Per-user limit</label><input name="per_user_limit" type="number">
    <label>Expires</label><input name="ends_at" type="date">
    <p><button class="btn" type="submit">Create coupon</button></p></form>`;
  } else if (tab === 'banners') {
    const { banners } = await get('/api/v1/admin/banners');
    body = `${banners.map((b) => `<div class="card" style="margin-bottom:10px"><strong>${esc(b.title)}</strong> <span class="muted">${esc(b.section)} · sort ${b.sort_order} · ${b.is_active ? 'active' : 'inactive'}</span>
      <p>${esc(b.subtitle || '')}</p><button class="btn small danger" data-action="banner-delete" data-id="${b.id}">Delete</button></div>`).join('') || '<div class="empty">No banners. The homepage hero falls back to the store name.</div>'}
    <form class="card" data-form="banner" style="margin-top:14px"><h3>New banner / homepage section</h3>
    <label>Title</label><input name="title" required><label>Subtitle</label><input name="subtitle">
    <label>Section</label><select name="section"><option>hero</option><option>promo</option><option>offer</option></select>
    <label>Image URL</label><input name="image_url"><label>Link URL</label><input name="link_url" placeholder="#/shop">
    <label>Sort order</label><input name="sort_order" type="number" value="0">
    <p><button class="btn" type="submit">Create banner</button></p></form>`;
  } else if (tab === 'inventory') {
    const [{ warehouses }, { low_stock }, { products }] = await Promise.all([get('/api/v1/warehouses'), get('/api/v1/admin/inventory/low-stock'), get('/api/v1/admin/products?pageSize=100')]);
    body = `<h3>Warehouses</h3><div class="tablewrap"><table><tr><th>Name</th><th>Code</th><th>City</th><th>Pincode</th></tr>
    ${warehouses.map((w) => `<tr><td>${esc(w.name)}</td><td>${esc(w.code)}</td><td>${esc(w.city || '')}</td><td>${esc(w.pincode || '')}</td></tr>`).join('') || '<tr><td colspan="4">None — create one below.</td></tr>'}</table></div>
    <form class="card" data-form="warehouse" style="margin-top:12px"><h3>New warehouse</h3>
    <label>Name</label><input name="name" required><label>Code</label><input name="code" required>
    <label>Address</label><input name="address"><label>City</label><input name="city"><label>State</label><input name="state"><label>Pincode</label><input name="pincode">
    <p><button class="btn" type="submit">Create warehouse</button></p></form>
    <form class="card" data-form="admin-stock" style="margin-top:12px"><h3>Set stock (any product)</h3>
    <label>Variant</label><select name="variant_id">${products.flatMap((p) => p.variants.map((v) => `<option value="${v.id}">${esc(v.sku)} — ${esc(p.name)} (available ${Math.max(0, v.stock.available)})</option>`)).join('')}</select>
    <label>Warehouse</label><select name="warehouse_id">${warehouses.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select>
    <label>On-hand quantity</label><input name="on_hand" type="number" min="0" required>
    <label>Reorder level</label><input name="reorder_level" type="number" min="0" value="5">
    <p><button class="btn" type="submit">Save stock</button></p></form>
    <h3>Low / out of stock</h3>${low_stock.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Product</th><th>Warehouse</th><th>Available</th><th>Reorder at</th></tr>
    ${low_stock.map((r) => `<tr><td>${esc(r.sku)}</td><td>${esc(r.product_name)}</td><td>${esc(r.warehouse_name)}</td><td>${r.on_hand - r.reserved}</td><td>${r.reorder_level}</td></tr>`).join('')}</table></div>` : '<div class="empty">Nothing low.</div>'}`;
  } else if (tab === 'support') {
    const [{ tickets }, { faqs }] = await Promise.all([get('/api/v1/admin/support/tickets'), get('/api/v1/faqs')]);
    body = `<h3>Tickets</h3>${tickets.length ? `<div class="tablewrap"><table><tr><th>Subject</th><th>Customer</th><th>Priority</th><th>Status</th><th></th></tr>
    ${tickets.map((t) => `<tr><td>${esc(t.subject)}</td><td>${esc(t.customer_name)}<br><span class="muted">${esc(t.email)}</span></td><td>${esc(t.priority)}</td><td>${badge(t.status)}</td>
    <td class="row"><a class="btn small secondary" href="#/ticket/${t.id}">Open</a>
    <button class="btn small" data-action="ticket-resolve" data-id="${t.id}">Resolve</button></td></tr>`).join('')}</table></div>` : '<div class="empty">No tickets.</div>'}
    <h3>FAQs</h3>${faqs.map((f) => `<div class="card" style="margin-bottom:8px"><strong>${esc(f.question)}</strong><p>${esc(f.answer)}</p>
    <button class="btn small danger" data-action="faq-delete" data-id="${f.id}">Delete</button></div>`).join('') || '<div class="empty">No FAQs.</div>'}
    <form class="card" data-form="faq" style="margin-top:12px"><h3>New FAQ</h3>
    <label>Question</label><input name="question" required><label>Answer</label><textarea name="answer" required></textarea>
    <label>Category</label><input name="category" value="general">
    <p><button class="btn" type="submit">Create FAQ</button></p></form>`;
  } else if (tab === 'returns') {
    const [{ returns }, { refunds }] = await Promise.all([get('/api/v1/admin/returns'), get('/api/v1/admin/refunds')]);
    body = `<h3>Returns</h3>${returns.length ? returns.map((r) => `<div class="card" style="margin-bottom:10px"><strong>${esc(r.order_number)}</strong> ${badge(r.status)}
      <p>${esc(r.reason)} — refund ${money(r.refund_amount_paise)}</p>
      <form class="row" data-form="return-status" data-id="${r.id}"><select name="status" style="width:220px">
      ${['approved', 'rejected', 'picked_up', 'quality_inspection', 'completed'].map((s) => `<option>${s}</option>`).join('')}</select>
      <button class="btn small" type="submit">Update return</button></form></div>`).join('') : '<div class="empty">No returns.</div>'}
    <h3>Refunds</h3>${refunds.length ? `<div class="tablewrap"><table><tr><th>Order</th><th>Amount</th><th>Provider</th><th>Status</th><th></th></tr>
    ${refunds.map((r) => `<tr><td>${esc(r.order_number)}</td><td>${money(r.amount_paise)}</td><td>${esc(r.provider || '')}</td><td>${badge(r.status)}</td>
    <td>${r.status === 'initiated' ? `<button class="btn small" data-action="refund-process" data-id="${r.id}">Mark processed</button>` : ''}</td></tr>`).join('')}</table></div>` : '<div class="empty">No refunds.</div>'}`;
  } else if (tab === 'finance') {
    const [summary, { entries }] = await Promise.all([get('/api/v1/admin/finance/summary'), get('/api/v1/admin/finance/ledger?pageSize=50')]);
    body = `<div class="statgrid">${summary.ledger_by_type.map((r) => `<div class="card stat"><div class="muted">${esc(r.type)} (${r.n})</div><div class="num">${money(r.total_paise)}</div></div>`).join('')}
      <div class="card stat"><div class="muted">Seller payable unpaid</div><div class="num">${money(summary.seller_payable_unpaid_paise)}</div></div></div>
    <p class="row" style="margin-top:14px"><a class="btn small secondary" href="/api/v1/admin/finance/export/orders.csv">Orders CSV</a>
    <a class="btn small secondary" href="/api/v1/admin/finance/export/ledger.csv">Ledger CSV</a></p>
    <h3>Payments</h3><div class="tablewrap"><table><tr><th>Provider</th><th>Status</th><th>Count</th><th>Total</th></tr>
    ${summary.payments_by_status.map((r) => `<tr><td>${esc(r.provider)}</td><td>${badge(r.status)}</td><td>${r.n}</td><td>${money(r.total_paise)}</td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</table></div>
    <h3>Settlements</h3>${summary.settlements.length ? `<div class="tablewrap"><table><tr><th>Seller</th><th>Amount</th><th>Status</th><th>Reference</th><th></th></tr>
    ${summary.settlements.map((s) => `<tr><td>${esc(s.business_name)}</td><td>${money(s.amount_paise)}</td><td>${badge(s.status)}</td><td>${esc(s.reference || '')}</td>
    <td>${s.status === 'pending' ? `<button class="btn small" data-action="settlement-pay" data-id="${s.id}">Mark paid</button>` : ''}</td></tr>`).join('')}</table></div>` : '<div class="empty">No settlements. Create one from the Sellers tab.</div>'}
    <h3>Recent ledger entries</h3><div class="tablewrap"><table><tr><th>Type</th><th>Amount</th><th>Description</th><th>Date</th></tr>
    ${entries.map((e) => `<tr><td>${esc(e.type)}</td><td>${money(e.amount_paise)}</td><td>${esc(e.description || '')}</td><td>${date(e.created_at)}</td></tr>`).join('')}</table></div>`;
  } else if (tab === 'settings') {
    const { settings: s } = await get('/api/v1/admin/settings');
    body = `<form class="card" data-form="settings">
    <label>Store name</label><input name="store_name" value="${esc(s.store_name)}">
    <label>Store email</label><input name="store_email" value="${esc(s.store_email || '')}">
    <label>Store phone</label><input name="store_phone" value="${esc(s.store_phone || '')}">
    <label>Store address</label><textarea name="store_address">${esc(s.store_address || '')}</textarea>
    <label>GSTIN</label><input name="gstin" value="${esc(s.gstin || '')}">
    <label>Currency</label><input name="currency" value="${esc(s.currency)}">
    <label>Shipping fee ₹</label><input name="shipping_fee" type="number" step="0.01" value="${s.shipping_fee_paise / 100}">
    <label>Free shipping above ₹ (0 = never)</label><input name="free_shipping_above" type="number" step="0.01" value="${s.free_shipping_above_paise / 100}">
    <label>Return window days</label><input name="return_window_days" type="number" value="${s.return_window_days}">
    <label>Default commission %</label><input name="commission_percent" type="number" step="0.01" value="${s.commission_bps / 100}">
    <label><input type="checkbox" name="cod_enabled" style="width:auto" ${s.cod_enabled ? 'checked' : ''}> Cash on Delivery enabled</label>
    <label>Footer text</label><input name="footer_text" value="${esc(s.footer_text || '')}">
    <p><button class="btn" type="submit">Save settings</button></p></form>
    <h3>Integrations</h3>${Object.entries(S.integrations).map(([k, v]) => `<p><strong>${esc(k)}</strong>: ${v.configured ? badge('operational') : badge('awaiting credentials')} <span class="muted">${esc(v.needs || '')}</span></p>`).join('')}`;
  } else if (tab === 'audit') {
    const [{ audit }, { subscribers }] = await Promise.all([get('/api/v1/admin/audit?pageSize=100'), get('/api/v1/admin/newsletter')]);
    body = `<h3>Audit log</h3><div class="tablewrap"><table><tr><th>Action</th><th>Entity</th><th>Details</th><th>Date</th></tr>
    ${audit.map((a) => `<tr><td>${esc(a.action)}</td><td>${esc(a.entity || '')}</td><td>${esc(a.details_json || '')}</td><td>${date(a.created_at)}</td></tr>`).join('')}</table></div>
    <h3>Newsletter subscribers (${subscribers.length})</h3><p>${subscribers.map((s) => esc(s.email)).join(', ') || 'None yet.'}</p>`;
  }
  return `<h1>Super Admin</h1>${tabs('#/admin', [['dashboard', 'Dashboard'], ['products', 'Products'], ['categories', 'Categories & brands'], ['orders', 'Orders'],
    ['customers', 'Customers'], ['sellers', 'Sellers'], ['coupons', 'Coupons'], ['banners', 'Banners'], ['inventory', 'Inventory'],
    ['returns', 'Returns & refunds'], ['support', 'Support'], ['finance', 'Finance'], ['settings', 'Settings'], ['audit', 'Audit']], tab)}${body}`;
}
function drawChart(rows) {
  const canvas = $('#sales-chart'); if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!rows.length) { ctx.fillStyle = '#6b7280'; ctx.font = '16px system-ui'; ctx.fillText('No sales in this period yet.', 20, 40); return; }
  const max = Math.max(...rows.map((r) => r.revenue_paise), 1);
  const bw = Math.min(56, Math.max(8, (w - 40) / rows.length - 6));
  rows.forEach((r, i) => {
    const bh = Math.max(2, ((h - 50) * r.revenue_paise) / max);
    ctx.fillStyle = '#0f766e';
    ctx.fillRect(20 + i * (bw + 6), h - 30 - bh, bw, bh);
    ctx.fillStyle = '#6b7280'; ctx.font = '11px system-ui';
    ctx.fillText(r.day.slice(5), 20 + i * (bw + 6), h - 12);
  });
}

// ---------- actions & forms ----------
async function refresh() { await loadChrome(); await route(); }
const fd = (form) => Object.fromEntries(new FormData(form).entries());
async function productPayload(form) {
  const f = fd(form);
  let imageUrl = f.image_url || '';
  const file = form.querySelector('input[name=image_file]')?.files?.[0];
  if (file) {
    const dataUrl = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file); });
    const up = await api('POST', '/api/v1/uploads', { filename: file.name, data_base64: String(dataUrl).split(',')[1] });
    imageUrl = up.url;
  }
  let attributes = {};
  try { attributes = JSON.parse(f.attributes || '{}'); } catch { throw new Error('Variant attributes must be valid JSON'); }
  return { name: f.name, category_id: f.category_id || null, brand_id: f.brand_id || null,
    price_paise: rupeesToPaise(f.price), mrp_paise: f.mrp ? rupeesToPaise(f.mrp) : rupeesToPaise(f.price),
    gst_bps: Math.round(Number(f.gst_percent || 18) * 100), gst_inclusive: !!form.querySelector('[name=gst_inclusive]')?.checked,
    featured: !!form.querySelector('[name=featured]')?.checked,
    description: f.description, specifications: f.specifications,
    variants: [{ sku: f.sku, barcode: f.barcode || null, attributes }],
    images: imageUrl ? [{ url: imageUrl }] : [],
    ...(f.status ? { status: f.status } : {}) };
}
const FORMS = {
  search: (f) => { location.hash = '#/shop?q=' + encodeURIComponent(fd(f).q || ''); },
  filters: (f) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(fd(f))) if (v) u.set(k, v); location.hash = '#/shop?' + u; },
  newsletter: async (f) => { const r = await api('POST', '/api/v1/newsletter', fd(f)); toast(r.already_subscribed ? 'Already subscribed' : 'Subscribed'); f.reset(); },
  login: async (f) => { const r = await api('POST', '/api/v1/auth/login', fd(f)); S.csrf = r.csrf_token; toast('Welcome back'); location.hash = r.user.role === 'admin' ? '#/admin' : '#/account'; await refresh(); },
  register: async (f) => { const r = await api('POST', '/api/v1/auth/register', fd(f)); S.csrf = r.csrf_token; toast('Account created'); location.hash = '#/account'; await refresh(); },
  forgot: async (f) => { const r = await api('POST', '/api/v1/auth/forgot-password', fd(f)); toast(r.message); },
  reset: async (f) => { await api('POST', '/api/v1/auth/reset-password', fd(f)); toast('Password reset — login now'); location.hash = '#/login'; },
  profile: async (f) => { await api('PATCH', '/api/v1/account/profile', fd(f)); toast('Profile saved'); await refresh(); },
  'change-password': async (f) => { await api('POST', '/api/v1/auth/change-password', fd(f)); toast('Password changed'); f.reset(); },
  'delete-account': async (f) => { if (!confirm('Delete your account permanently?')) return; await api('DELETE', '/api/v1/account', fd(f)); S.user = null; S.csrf = null; location.hash = '#/'; await refresh(); },
  address: async (f) => { const b = fd(f); b.is_default = !!f.querySelector('[name=is_default]')?.checked; await api('POST', '/api/v1/account/addresses', b); toast('Address saved'); await route(); },
  coupon: (f) => { location.hash = '#/cart?coupon=' + encodeURIComponent(fd(f).code); },
  'product-buy': async (f) => { const b = fd(f); await api('POST', '/api/v1/cart/items', { variant_id: b.variant_id, qty: Number(b.qty) }); toast('Added to cart'); },
  review: async (f) => { const b = fd(f); await api('POST', `/api/v1/products/${f.dataset.id}/reviews`, { rating: Number(b.rating), title: b.title, body: b.body }); toast('Review published'); await route(); },
  checkout: async (f) => {
    const b = fd(f);
    const payload = { payment_method: b.payment_method, coupon_code: f.dataset.coupon || undefined, notes: b.notes || undefined };
    if (b.address_id) payload.address_id = b.address_id;
    else payload.address = { name: b.name, phone: b.phone, line1: b.line1, line2: b.line2, city: b.city, state: b.state, pincode: b.pincode };
    if (b.email) payload.email = b.email;
    const { order, address_saved } = await api('POST', '/api/v1/checkout', payload);
    if (b.payment_method === 'razorpay') {
      const rz = await api('POST', `/api/v1/orders/${order.id}/razorpay/create`);
      await loadRazorpay(rz, order);
    } else { toast(address_saved ? 'Order placed · address saved for next time' : 'Order placed'); location.hash = S.user ? '#/order/' + order.id : '#/'; if (!S.user) toast('Order ' + order.order_number + ' confirmed'); }
  },
  return: async (f) => { await api('POST', `/api/v1/orders/${f.dataset.id}/returns`, fd(f)); toast('Return requested'); await route(); },
  ticket: async (f) => { await api('POST', '/api/v1/support/tickets', fd(f)); toast('Ticket created'); await route(); },
  'ticket-reply': async (f) => { const b = fd(f); b.is_internal = !!f.querySelector('[name=is_internal]')?.checked; await api('POST', `/api/v1/support/tickets/${f.dataset.id}/messages`, b); await route(); },
  'seller-apply': async (f) => { await api('POST', '/api/v1/seller/apply', fd(f)); toast('Application submitted'); await refresh(); },
  'seller-profile': async (f) => { await api('PATCH', '/api/v1/seller/me', fd(f)); toast('Profile saved'); await refresh(); },
  'seller-document': async (f) => { await api('POST', '/api/v1/seller/documents', fd(f)); toast('Document submitted'); await route(); },
  'seller-product': async (f) => { const p = await productPayload(f); if (f.dataset.id) await api('PATCH', '/api/v1/seller/products/' + f.dataset.id, p); else await api('POST', '/api/v1/seller/products', p); toast('Product saved (pending approval if new/edited)'); location.hash = '#/seller?tab=products'; await route(); },
  'admin-product': async (f) => { const p = await productPayload(f); if (f.dataset.id) await api('PATCH', '/api/v1/admin/products/' + f.dataset.id, p); else await api('POST', '/api/v1/admin/products', p); toast('Product saved'); location.hash = '#/admin?tab=products'; await route(); },
  'seller-stock': async (f) => { const b = fd(f); await api('POST', '/api/v1/seller/inventory', { variant_id: b.variant_id, warehouse_id: b.warehouse_id, on_hand: Number(b.on_hand), reorder_level: Number(b.reorder_level) }); toast('Stock saved'); await route(); },
  'admin-stock': async (f) => { const b = fd(f); await api('POST', '/api/v1/admin/inventory', { variant_id: b.variant_id, warehouse_id: b.warehouse_id, on_hand: Number(b.on_hand), reorder_level: Number(b.reorder_level) }); toast('Stock saved'); await route(); },
  'seller-fulfilment': async (f) => { await api('PATCH', `/api/v1/seller/order-items/${f.dataset.id}/fulfilment`, fd(f)); toast('Fulfilment updated'); await route(); },
  shipment: async (f) => { await api('POST', f.dataset.admin ? '/api/v1/admin/shipments' : '/api/v1/seller/shipments', fd(f)); toast('Shipment created'); await route(); },
  'return-status': async (f) => { await api('PATCH', `/api/v1/returns/${f.dataset.id}`, fd(f)); toast('Return updated'); await route(); },
  'admin-order-status': async (f) => { await api('PATCH', `/api/v1/admin/orders/${f.dataset.id}/status`, fd(f)); toast('Order updated'); await route(); },
  'admin-refund': async (f) => { const b = fd(f); await api('POST', `/api/v1/admin/orders/${f.dataset.id}/refunds`, { amount_paise: rupeesToPaise(b.amount), reason: b.reason }); toast('Refund created'); await route(); },
  'admin-range': (f) => { const b = fd(f); location.hash = `#/admin?tab=dashboard&from=${b.from}&to=${b.to}`; },
  'admin-orders-search': (f) => { const b = fd(f); location.hash = `#/admin?tab=orders&q=${encodeURIComponent(b.q || '')}&status=${b.status || ''}`; },
  'admin-customers-search': (f) => { location.hash = '#/admin?tab=customers&q=' + encodeURIComponent(fd(f).q || ''); },
  category: async (f) => { const b = fd(f); await api('POST', '/api/v1/admin/categories', { ...b, parent_id: b.parent_id || null, sort_order: Number(b.sort_order || 0), commission_bps: b.commission_percent ? Math.round(Number(b.commission_percent) * 100) : null }); toast('Category created'); await route(); },
  brand: async (f) => { await api('POST', '/api/v1/admin/brands', fd(f)); toast('Brand created'); await route(); },
  warehouse: async (f) => { await api('POST', '/api/v1/admin/warehouses', fd(f)); toast('Warehouse created'); await route(); },
  'seller-admin': async (f) => { const b = fd(f); await api('PATCH', `/api/v1/admin/sellers/${f.dataset.id}`, { status: b.status, kyc_status: b.kyc_status, commission_bps: b.commission_percent ? Math.round(Number(b.commission_percent) * 100) : null }); toast('Seller updated'); await route(); },
  'coupon-admin': async (f) => { const b = fd(f); await api('POST', '/api/v1/admin/coupons', { code: b.code, type: b.type,
    value: b.type === 'percent' ? Math.round(Number(b.value) * 100) : rupeesToPaise(b.value),
    min_order_paise: rupeesToPaise(b.min_order), max_discount_paise: b.max_discount ? rupeesToPaise(b.max_discount) : null,
    usage_limit: b.usage_limit ? Number(b.usage_limit) : null, per_user_limit: b.per_user_limit ? Number(b.per_user_limit) : null,
    ends_at: b.ends_at ? new Date(b.ends_at).toISOString() : null }); toast('Coupon created'); await route(); },
  banner: async (f) => { const b = fd(f); b.sort_order = Number(b.sort_order || 0); await api('POST', '/api/v1/admin/banners', b); toast('Banner created'); await route(); },
  faq: async (f) => { await api('POST', '/api/v1/admin/faqs', fd(f)); toast('FAQ created'); await route(); },
  settings: async (f) => { const b = fd(f); await api('PATCH', '/api/v1/admin/settings', {
    store_name: b.store_name, store_email: b.store_email, store_phone: b.store_phone, store_address: b.store_address, gstin: b.gstin,
    currency: b.currency, shipping_fee_paise: rupeesToPaise(b.shipping_fee), free_shipping_above_paise: rupeesToPaise(b.free_shipping_above),
    return_window_days: Number(b.return_window_days), commission_bps: Math.round(Number(b.commission_percent) * 100),
    cod_enabled: !!f.querySelector('[name=cod_enabled]')?.checked, footer_text: b.footer_text });
    toast('Settings saved'); await refresh(); },
};
function loadRazorpay(rz, order) {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => {
      const checkout = new window.Razorpay({ key: rz.key_id, amount: rz.amount_paise, currency: rz.currency, order_id: rz.razorpay_order_id,
        name: S.settings.store_name,
        handler: async (resp) => { try { await api('POST', '/api/v1/payments/razorpay/verify', resp); toast('Payment confirmed'); location.hash = '#/order/' + order.id; } catch (e) { toast(e.message); } resolve(); },
        modal: { ondismiss: () => { toast('Payment not completed — order is payment-pending'); location.hash = '#/order/' + order.id; resolve(); } } });
      checkout.open();
    };
    script.onerror = () => { toast('Could not load Razorpay checkout'); resolve(); };
    document.head.appendChild(script);
  });
}
const ACTIONS = {
  logout: async () => { await api('POST', '/api/v1/auth/logout'); S.user = null; S.csrf = null; location.hash = '#/'; await refresh(); },
  'add-cart': async (el) => { await api('POST', '/api/v1/cart/items', { variant_id: el.dataset.id, qty: 1 }); toast('Added to cart'); },
  'add-wishlist': async (el) => { if (!S.user) { location.hash = '#/login'; return; } await api('POST', '/api/v1/wishlist/items', { variant_id: el.dataset.id }); toast('Added to wishlist'); },
  'buy-now': async () => { const f = $('form[data-form=product-buy]'); const b = fd(f); await api('POST', '/api/v1/cart/items', { variant_id: b.variant_id, qty: Number(b.qty) }); location.hash = '#/checkout'; },
  'wishlist-variant': async () => { if (!S.user) { location.hash = '#/login'; return; } const b = fd($('form[data-form=product-buy]')); await api('POST', '/api/v1/wishlist/items', { variant_id: b.variant_id }); toast('Added to wishlist'); },
  thumb: (el) => { $('#main-img').src = el.dataset.src; document.querySelectorAll('.thumbs img').forEach((i) => i.classList.toggle('on', i === el)); },
  'cart-remove': async (el) => { await api('DELETE', '/api/v1/cart/items/' + el.dataset.id); await route(); },
  'wishlist-remove': async (el) => { await api('DELETE', '/api/v1/wishlist/items/' + el.dataset.id); await route(); },
  'wishlist-move': async (el) => { await api('POST', `/api/v1/wishlist/items/${el.dataset.id}/move-to-cart`); toast('Moved to cart'); await route(); },
  'address-delete': async (el) => { await api('DELETE', '/api/v1/account/addresses/' + el.dataset.id); await route(); },
  'session-revoke': async (el) => { await api('DELETE', '/api/v1/auth/sessions/' + el.dataset.id); toast('Session revoked'); await route(); },
  'notifications-read': async () => { await api('POST', '/api/v1/account/notifications/read'); await route(); },
  'order-cancel': async (el) => { if (!confirm('Cancel this order?')) return; await api('POST', `/api/v1/orders/${el.dataset.id}/cancel`, {}); toast('Order cancelled'); await route(); },
  'seller-product-delete': async (el) => { if (!confirm('Delete this product?')) return; await api('DELETE', '/api/v1/seller/products/' + el.dataset.id); await route(); },
  'admin-product-delete': async (el) => { if (!confirm('Delete this product?')) return; await api('DELETE', '/api/v1/admin/products/' + el.dataset.id); await route(); },
  'product-approve': async (el) => { await api('POST', `/api/v1/admin/products/${el.dataset.id}/approve`, {}); toast('Product approved'); await route(); },
  'product-reject': async (el) => { await api('POST', `/api/v1/admin/products/${el.dataset.id}/reject`, {}); toast('Product rejected'); await route(); },
  'category-delete': async (el) => { await api('DELETE', '/api/v1/admin/categories/' + el.dataset.id); await route(); },
  'brand-delete': async (el) => { await api('DELETE', '/api/v1/admin/brands/' + el.dataset.id); await route(); },
  'coupon-delete': async (el) => { await api('DELETE', '/api/v1/admin/coupons/' + el.dataset.id); await route(); },
  'banner-delete': async (el) => { await api('DELETE', '/api/v1/admin/banners/' + el.dataset.id); await route(); },
  'faq-delete': async (el) => { await api('DELETE', '/api/v1/admin/faqs/' + el.dataset.id); await route(); },
  'customer-status': async (el) => { await api('PATCH', `/api/v1/admin/customers/${el.dataset.id}/status`, { status: el.dataset.status }); await route(); },
  'collect-cod': async (el) => { await api('POST', `/api/v1/admin/orders/${el.dataset.id}/collect-cod`, {}); toast('COD collected'); await route(); },
  'refund-process': async (el) => { await api('PATCH', '/api/v1/admin/refunds/' + el.dataset.id, { status: 'processed' }); toast('Refund processed'); await route(); },
  'create-settlement': async (el) => { const r = await api('POST', '/api/v1/admin/settlements', { seller_id: el.dataset.id }); toast('Settlement created: ' + money(r.settlement.amount_paise)); },
  'settlement-pay': async (el) => { const ref = prompt('Payout reference (bank UTR etc.)') || ''; await api('PATCH', '/api/v1/admin/settlements/' + el.dataset.id, { status: 'paid', reference: ref }); toast('Settlement paid'); await route(); },
  'ticket-resolve': async (el) => { await api('PATCH', '/api/v1/admin/support/tickets/' + el.dataset.id, { status: 'resolved' }); await route(); },
  'google-login': () => toast('Google login is awaiting OAuth credentials'),
};
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const handler = FORMS[form.dataset.form];
  if (!handler) return;
  const btn = form.querySelector('button[type=submit]');
  if (btn) btn.disabled = true;
  try { await handler(form); } catch (err) { toast(err.message); }
  if (btn) btn.disabled = false;
});
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  try { await ACTIONS[el.dataset.action]?.(el); } catch (err) { toast(err.message); }
});
document.addEventListener('change', async (e) => {
  const input = e.target.closest('[data-cart-qty]');
  if (!input) return;
  try { await api('PATCH', '/api/v1/cart/items/' + input.dataset.cartQty, { qty: Number(input.value) }); await route(); }
  catch (err) { toast(err.message); await route(); }
});

// ---------- router ----------
async function route() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = hash.split('?');
  const q = Object.fromEntries(new URLSearchParams(queryPart || ''));
  const seg = pathPart.split('/').filter(Boolean);
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading…</div>';
  try {
    let html;
    if (!seg.length) html = await viewHome();
    else if (seg[0] === 'shop') html = await viewShop(q);
    else if (seg[0] === 'product') html = await viewProduct(decodeURIComponent(seg[1] || ''));
    else if (seg[0] === 'cart') html = await viewCart(q);
    else if (seg[0] === 'checkout') html = await viewCheckout(q);
    else if (seg[0] === 'wishlist') html = await viewWishlist();
    else if (seg[0] === 'login') html = viewLogin();
    else if (seg[0] === 'register') html = viewRegister();
    else if (seg[0] === 'forgot') html = viewForgot();
    else if (seg[0] === 'reset-password') html = viewReset(q);
    else if (seg[0] === 'account') html = await viewAccount(q);
    else if (seg[0] === 'order') html = await viewOrder(seg[1]);
    else if (seg[0] === 'admin-order') html = await viewOrder(seg[1], true);
    else if (seg[0] === 'ticket') html = await viewTicket(seg[1]);
    else if (seg[0] === 'faq') html = await viewFaq();
    else if (seg[0] === 'sell') html = await viewSell();
    else if (seg[0] === 'seller') html = await viewSeller(q);
    else if (seg[0] === 'admin') html = await viewAdmin(q);
    else html = '<div class="empty">Page not found. <a href="#/">Home</a></div>';
    app.innerHTML = html;
    window.scrollTo(0, 0);
  } catch (err) {
    app.innerHTML = `<div class="errorbox">${esc(err.message)}</div>`;
  }
}
window.addEventListener('hashchange', route);
(async () => { try { await loadChrome(); } catch (e) { toast(e.message); } await route(); })();

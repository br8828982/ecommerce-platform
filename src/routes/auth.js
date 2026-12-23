import { id, now, sha256, randomToken, isEmail, bad, notFound, requireFields, ApiError, pagination } from '../util.js';
import { hashPassword, verifyPassword, createSession, sessionCookie, authRateLimited, recordAuthFailure, clearAuthFailures } from '../auth.js';
import { audit, notify, sellerForUser, integrations } from '../core.js';
import { tx } from '../db.js';

function publicUser(db, u) {
  const seller = sellerForUser(db, u.id);
  return { id: u.id, email: u.email, phone: u.phone, name: u.name, role: u.role, status: u.status, created_at: u.created_at,
    seller: seller ? { id: seller.id, business_name: seller.business_name, status: seller.status } : null };
}
function mergeGuestCart(db, userId, guestTokenHash) {
  if (!guestTokenHash) return;
  const guest = db.prepare('SELECT * FROM carts WHERE guest_token_hash=?').get(guestTokenHash);
  if (!guest) return;
  let userCart = db.prepare('SELECT * FROM carts WHERE user_id=? ORDER BY created_at DESC').get(userId);
  if (!userCart) { const cid = id(); db.prepare('INSERT INTO carts(id,user_id,created_at,updated_at) VALUES(?,?,?,?)').run(cid, userId, now(), now()); userCart = { id: cid }; }
  for (const item of db.prepare('SELECT * FROM cart_items WHERE cart_id=?').all(guest.id)) {
    const existing = db.prepare('SELECT * FROM cart_items WHERE cart_id=? AND variant_id=?').get(userCart.id, item.variant_id);
    if (existing) db.prepare('UPDATE cart_items SET qty=qty+?,updated_at=? WHERE id=?').run(item.qty, now(), existing.id);
    else db.prepare('INSERT INTO cart_items(id,cart_id,variant_id,qty,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id(), userCart.id, item.variant_id, item.qty, now(), now());
  }
  db.prepare('DELETE FROM cart_items WHERE cart_id=?').run(guest.id);
  db.prepare('DELETE FROM carts WHERE id=?').run(guest.id);
}
export { mergeGuestCart, publicUser };

export function registerAuth(register, { db }) {
  register('POST', '/api/v1/auth/register', (ctx) => {
    requireFields(ctx.body, ['name', 'email', 'password']);
    const email = String(ctx.body.email).toLowerCase().trim();
    if (!isEmail(email)) throw bad('Valid email required');
    if (String(ctx.body.password).length < 8) throw bad('Password must be at least 8 characters');
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) throw bad('Email already registered');
    const uid = id();
    tx(db, () => {
      db.prepare('INSERT INTO users(id,email,phone,name,password_hash,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(uid, email, ctx.body.phone || null, String(ctx.body.name).trim(), hashPassword(ctx.body.password), 'customer', 'active', now(), now());
      notify(db, uid, 'registration', 'Welcome', 'Your account has been created.');
    });
    const s = createSession(db, uid, ctx.req);
    mergeGuestCart(db, uid, ctx.cookies.cart ? sha256(ctx.cookies.cart) : null);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    ctx.json(201, { user: publicUser(db, user), csrf_token: s.csrf }, { 'Set-Cookie': sessionCookie(s.token) });
  }, { csrfExempt: true });

  register('POST', '/api/v1/auth/login', (ctx) => {
    requireFields(ctx.body, ['email', 'password']);
    const email = String(ctx.body.email).toLowerCase().trim();
    const key = `${ctx.req.socket.remoteAddress}:${email}`;
    if (authRateLimited(key)) throw new ApiError(429, 'rate_limited', 'Too many failed attempts. Try again in 15 minutes.');
    const user = db.prepare('SELECT * FROM users WHERE email=? AND deleted_at IS NULL').get(email);
    if (!user || !verifyPassword(ctx.body.password, user.password_hash)) {
      recordAuthFailure(key);
      if (user) db.prepare('UPDATE users SET failed_logins=failed_logins+1 WHERE id=?').run(user.id);
      throw new ApiError(401, 'invalid_credentials', 'Invalid email or password');
    }
    if (user.status !== 'active') throw new ApiError(403, 'suspended', 'Account is suspended');
    clearAuthFailures(key);
    db.prepare('UPDATE users SET failed_logins=0 WHERE id=?').run(user.id);
    const s = createSession(db, user.id, ctx.req);
    mergeGuestCart(db, user.id, ctx.cookies.cart ? sha256(ctx.cookies.cart) : null);
    ctx.json(200, { user: publicUser(db, user), csrf_token: s.csrf }, { 'Set-Cookie': sessionCookie(s.token) });
  }, { csrfExempt: true });

  register('POST', '/api/v1/auth/logout', (ctx) => {
    if (ctx.session) db.prepare('UPDATE sessions SET revoked_at=? WHERE id=?').run(now(), ctx.session.id);
    ctx.json(200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }, { csrfExempt: true });

  register('GET', '/api/v1/auth/me', (ctx) => {
    if (!ctx.user) return ctx.json(200, { user: null, integrations: integrations() });
    ctx.json(200, { user: publicUser(db, ctx.user), csrf_token: ctx.session.csrf_token, integrations: integrations() });
  });

  register('GET', '/api/v1/auth/sessions', (ctx) => {
    const rows = db.prepare('SELECT id,user_agent,ip,created_at,expires_at,revoked_at FROM sessions WHERE user_id=? ORDER BY created_at DESC').all(ctx.user.id);
    ctx.json(200, { sessions: rows.map((r) => ({ ...r, current: r.id === ctx.session.id })) });
  }, { auth: true });
  register('DELETE', '/api/v1/auth/sessions/:id', (ctx) => {
    const r = db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(now(), ctx.params.id, ctx.user.id);
    if (!r.changes) throw notFound('Session not found');
    ctx.json(200, { ok: true });
  }, { auth: true });

  register('POST', '/api/v1/auth/change-password', (ctx) => {
    requireFields(ctx.body, ['current_password', 'new_password']);
    if (String(ctx.body.new_password).length < 8) throw bad('Password must be at least 8 characters');
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(ctx.user.id);
    if (!verifyPassword(ctx.body.current_password, user.password_hash)) throw bad('Current password is incorrect');
    tx(db, () => {
      db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(hashPassword(ctx.body.new_password), now(), ctx.user.id);
      db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND id!=?').run(now(), ctx.user.id, ctx.session.id);
    });
    audit(db, ctx.user.id, 'auth.change_password', 'user', ctx.user.id);
    ctx.json(200, { ok: true });
  }, { auth: true });

  // Password reset: token stored hashed; delivery goes through the outbox.
  // Until an email provider is configured the email row stays
  // awaiting_provider — we never claim the email was sent.
  register('POST', '/api/v1/auth/forgot-password', (ctx) => {
    requireFields(ctx.body, ['email']);
    const email = String(ctx.body.email).toLowerCase().trim();
    const user = db.prepare('SELECT * FROM users WHERE email=? AND deleted_at IS NULL').get(email);
    if (user) {
      const token = randomToken(32);
      db.prepare('INSERT INTO password_resets(id,user_id,token_hash,expires_at,created_at) VALUES(?,?,?,?,?)')
        .run(id(), user.id, sha256(token), new Date(Date.now() + 36e5).toISOString(), now());
      const link = `${process.env.APP_URL || ''}/#/reset-password?token=${token}`;
      db.prepare('INSERT INTO notifications(id,user_id,channel,event_type,title,body,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id(), user.id, 'email', 'password_reset', 'Reset your password', `Reset link (valid 1 hour): ${link}`, 'queued', now(), now());
    }
    ctx.json(200, { ok: true, message: 'If that email is registered, a reset link will be sent once email delivery is configured.', email_delivery: integrations().email.status });
  }, { csrfExempt: true });

  register('POST', '/api/v1/auth/reset-password', (ctx) => {
    requireFields(ctx.body, ['token', 'new_password']);
    if (String(ctx.body.new_password).length < 8) throw bad('Password must be at least 8 characters');
    const row = db.prepare('SELECT * FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at>?').get(sha256(ctx.body.token), now());
    if (!row) throw bad('Invalid or expired reset token');
    tx(db, () => {
      db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(hashPassword(ctx.body.new_password), now(), row.user_id);
      db.prepare('UPDATE password_resets SET used_at=? WHERE id=?').run(now(), row.id);
      db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=?').run(now(), row.user_id);
    });
    ctx.json(200, { ok: true });
  }, { csrfExempt: true });

  register('PATCH', '/api/v1/account/profile', (ctx) => {
    const name = ctx.body.name ? String(ctx.body.name).trim() : ctx.user.name;
    db.prepare('UPDATE users SET name=?,phone=?,updated_at=? WHERE id=?').run(name, ctx.body.phone ?? ctx.user.phone, now(), ctx.user.id);
    ctx.json(200, { user: publicUser(db, db.prepare('SELECT * FROM users WHERE id=?').get(ctx.user.id)) });
  }, { auth: true });

  register('DELETE', '/api/v1/account', (ctx) => {
    requireFields(ctx.body, ['password']);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(ctx.user.id);
    if (!verifyPassword(ctx.body.password, user.password_hash)) throw bad('Password incorrect');
    tx(db, () => {
      db.prepare("UPDATE users SET status='deleted',deleted_at=?,email=?,updated_at=? WHERE id=?").run(now(), `deleted-${ctx.user.id}@deleted.local`, now(), ctx.user.id);
      db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=?').run(now(), ctx.user.id);
    });
    audit(db, ctx.user.id, 'account.delete', 'user', ctx.user.id);
    ctx.json(200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }, { auth: true });

  // Seller application: creates a pending seller record. The user role only
  // becomes 'seller' after admin approval.
  register('POST', '/api/v1/seller/apply', (ctx) => {
    requireFields(ctx.body, ['business_name']);
    if (sellerForUser(db, ctx.user.id)) throw bad('You already have a seller application/account');
    const sid = id();
    db.prepare(`INSERT INTO sellers(id,user_id,business_name,gstin,pan,status,kyc_status,bank_name,bank_account_last4,bank_ifsc,store_description,return_address,created_at,updated_at)
      VALUES(?,?,?,?,?,'pending','pending',?,?,?,?,?,?,?)`)
      .run(sid, ctx.user.id, String(ctx.body.business_name).trim(), ctx.body.gstin || null, ctx.body.pan || null,
        ctx.body.bank_name || null, ctx.body.bank_account ? String(ctx.body.bank_account).slice(-4) : null, ctx.body.bank_ifsc || null,
        ctx.body.store_description || null, ctx.body.return_address || null, now(), now());
    audit(db, ctx.user.id, 'seller.apply', 'seller', sid);
    ctx.json(201, { seller: db.prepare('SELECT * FROM sellers WHERE id=?').get(sid) });
  }, { auth: true });

  register('GET', '/api/v1/seller/me', (ctx) => {
    const seller = sellerForUser(db, ctx.user.id);
    if (!seller) throw notFound('No seller account');
    const documents = db.prepare('SELECT * FROM seller_documents WHERE seller_id=? ORDER BY created_at').all(seller.id);
    ctx.json(200, { seller, documents });
  }, { auth: true });

  register('PATCH', '/api/v1/seller/me', (ctx) => {
    const seller = sellerForUser(db, ctx.user.id);
    if (!seller) throw notFound('No seller account');
    const fields = ['business_name', 'gstin', 'pan', 'bank_name', 'bank_ifsc', 'store_description', 'return_address', 'logo_url'];
    const sets = [], vals = [];
    for (const f of fields) if (ctx.body[f] !== undefined) { sets.push(`${f}=?`); vals.push(ctx.body[f] || null); }
    if (ctx.body.bank_account) { sets.push('bank_account_last4=?'); vals.push(String(ctx.body.bank_account).slice(-4)); }
    if (sets.length) { sets.push('updated_at=?'); vals.push(now(), seller.id); db.prepare(`UPDATE sellers SET ${sets.join(',')} WHERE id=?`).run(...vals); }
    ctx.json(200, { seller: db.prepare('SELECT * FROM sellers WHERE id=?').get(seller.id) });
  }, { auth: true });

  register('POST', '/api/v1/seller/documents', (ctx) => {
    const seller = sellerForUser(db, ctx.user.id);
    if (!seller) throw notFound('No seller account');
    requireFields(ctx.body, ['doc_type', 'file_url']);
    const did = id();
    db.prepare('INSERT INTO seller_documents(id,seller_id,doc_type,file_url,created_at) VALUES(?,?,?,?,?)').run(did, seller.id, ctx.body.doc_type, ctx.body.file_url, now());
    ctx.json(201, { document: db.prepare('SELECT * FROM seller_documents WHERE id=?').get(did) });
  }, { auth: true });

  // Addresses (own only)
  register('GET', '/api/v1/account/addresses', (ctx) => {
    ctx.json(200, { addresses: db.prepare('SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC,created_at').all(ctx.user.id) });
  }, { auth: true });
  const addressBody = (b) => { requireFields(b, ['name', 'phone', 'line1', 'city', 'state', 'pincode']); return b; };
  register('POST', '/api/v1/account/addresses', (ctx) => {
    const b = addressBody(ctx.body); const aid = id();
    tx(db, () => {
      if (b.is_default) db.prepare('UPDATE addresses SET is_default=0 WHERE user_id=?').run(ctx.user.id);
      db.prepare('INSERT INTO addresses(id,user_id,label,name,phone,line1,line2,city,state,pincode,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(aid, ctx.user.id, b.label || 'Home', b.name, b.phone, b.line1, b.line2 || null, b.city, b.state, b.pincode, b.is_default ? 1 : 0, now(), now());
    });
    ctx.json(201, { address: db.prepare('SELECT * FROM addresses WHERE id=?').get(aid) });
  }, { auth: true });
  register('PATCH', '/api/v1/account/addresses/:id', (ctx) => {
    const existing = db.prepare('SELECT * FROM addresses WHERE id=? AND user_id=?').get(ctx.params.id, ctx.user.id);
    if (!existing) throw notFound('Address not found');
    const b = { ...existing, ...ctx.body }; addressBody(b);
    tx(db, () => {
      if (b.is_default) db.prepare('UPDATE addresses SET is_default=0 WHERE user_id=?').run(ctx.user.id);
      db.prepare('UPDATE addresses SET label=?,name=?,phone=?,line1=?,line2=?,city=?,state=?,pincode=?,is_default=?,updated_at=? WHERE id=?')
        .run(b.label, b.name, b.phone, b.line1, b.line2 || null, b.city, b.state, b.pincode, b.is_default ? 1 : 0, now(), ctx.params.id);
    });
    ctx.json(200, { address: db.prepare('SELECT * FROM addresses WHERE id=?').get(ctx.params.id) });
  }, { auth: true });
  register('DELETE', '/api/v1/account/addresses/:id', (ctx) => {
    const r = db.prepare('DELETE FROM addresses WHERE id=? AND user_id=?').run(ctx.params.id, ctx.user.id);
    if (!r.changes) throw notFound('Address not found');
    ctx.json(200, { ok: true });
  }, { auth: true });

  register('GET', '/api/v1/account/notifications', (ctx) => {
    const { page, pageSize, offset } = pagination(ctx.query);
    const rows = db.prepare("SELECT * FROM notifications WHERE user_id=? AND channel='in_app' ORDER BY created_at DESC LIMIT ? OFFSET ?").all(ctx.user.id, pageSize, offset);
    ctx.json(200, { notifications: rows, page, pageSize });
  }, { auth: true });
  register('POST', '/api/v1/account/notifications/read', (ctx) => {
    db.prepare("UPDATE notifications SET status='read',updated_at=? WHERE user_id=? AND channel='in_app' AND status='sent'").run(now(), ctx.user.id);
    ctx.json(200, { ok: true });
  }, { auth: true });
}

import crypto from 'node:crypto';
import { id, now, sha256, randomToken } from './util.js';

// scrypt password hashing (Argon2id-class KDF available in Node stdlib).
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
export function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(String(password), parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}
export const SESSION_DAYS = 30;
export function createSession(db, userId, req) {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions(id,user_id,token_hash,csrf_token,user_agent,ip,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id(), userId, sha256(token), csrf, String(req.headers['user-agent'] || '').slice(0, 300), req.socket?.remoteAddress || '', now(), expires);
  return { token, csrf, expires };
}
export function sessionCookie(token) {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  return `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}
export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function getSessionUser(db, req) {
  const token = parseCookies(req).session;
  if (!token) return { user: null, session: null };
  const session = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?').get(sha256(token), now());
  if (!session) return { user: null, session: null };
  const user = db.prepare('SELECT id,email,phone,name,role,status,created_at FROM users WHERE id=? AND deleted_at IS NULL').get(session.user_id);
  if (!user || user.status !== 'active') return { user: null, session: null };
  return { user, session };
}
// In-memory auth rate limiting: failures per IP+identity.
const failures = new Map();
export function authRateLimited(key) {
  const rec = failures.get(key);
  if (!rec) return false;
  if (Date.now() - rec.first > 15 * 60e3) { failures.delete(key); return false; }
  return rec.count >= 20;
}
export function recordAuthFailure(key) {
  const rec = failures.get(key) || { count: 0, first: Date.now() };
  rec.count++; failures.set(key, rec);
}
export function clearAuthFailures(key) { failures.delete(key); }

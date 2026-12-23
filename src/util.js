import crypto from 'node:crypto';

export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('hex');

export function slugify(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';
}
export function uniqueSlug(db, table, base, excludeId = null) {
  let slug = slugify(base), n = 2;
  while (true) {
    const row = db.prepare(`SELECT id FROM ${table} WHERE slug=?`).get(slug);
    if (!row || row.id === excludeId) return slug;
    slug = `${slugify(base)}-${n++}`;
  }
}
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));
export const int = (v, d = 0) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
export const clampInt = (v, min, max, d = min) => Math.min(max, Math.max(min, int(v, d)));
export function parseJson(s, fallback = null) { try { return JSON.parse(s); } catch { return fallback; } }
export function pagination(query) {
  const page = Math.max(1, int(query.page, 1));
  const pageSize = clampInt(query.pageSize, 1, 100, 20);
  return { page, pageSize, offset: (page - 1) * pageSize };
}
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const bad = (msg) => new ApiError(400, 'validation_error', msg);
export const notFound = (msg = 'Not found') => new ApiError(404, 'not_found', msg);
export const forbidden = (msg = 'Forbidden') => new ApiError(403, 'forbidden', msg);
export function requireFields(body, fields) {
  for (const f of fields) if (body?.[f] === undefined || body?.[f] === null || String(body[f]).trim() === '') throw bad(`${f} is required`);
}
export function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(rows, columns) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvEscape(r[c])).join(','))].join('\n') + '\n';
}

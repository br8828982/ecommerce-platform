import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { getSessionUser, parseCookies } from './auth.js';
import { ApiError, esc } from './util.js';
import { processOutbox } from './core.js';
import { registerAuth } from './routes/auth.js';
import { registerCatalogue } from './routes/catalogue.js';
import { registerCommerce } from './routes/commerce.js';
import { registerAdmin } from './routes/admin.js';
import { registerPlatform } from './routes/platform.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

export function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}
export function createApp(opts = {}) {
  const dbPath = opts.dbPath || process.env.DB_PATH || path.join(ROOT, '..', 'data', 'platform.db');
  const uploadDir = opts.uploadDir || process.env.UPLOAD_DIR || path.join(ROOT, '..', 'data', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const db = openDb(dbPath);
  const routes = [];
  const register = (method, pattern, handler, o = {}) => {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
    routes.push({ method, pattern, regex, keys, handler, ...o });
  };
  const ctx0 = { db, uploadDir, routes };
  registerAuth(register, ctx0);
  registerCatalogue(register, ctx0);
  registerCommerce(register, ctx0);
  registerAdmin(register, ctx0);
  registerPlatform(register, ctx0);

  const worker = setInterval(() => { try { processOutbox(db); } catch (e) { console.error(JSON.stringify({ level: 'error', msg: 'outbox', error: e.message })); } }, 60_000);
  worker.unref();

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' https://checkout.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com");
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      const query = Object.fromEntries(url.searchParams);

      // Static SPA + uploads
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/styles.css' || pathname === '/app.js')) {
        const file = pathname === '/' ? 'index.html' : pathname.slice(1);
        const fp = path.join(PUBLIC, file);
        if (fs.existsSync(fp)) { res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'text/plain', 'Cache-Control': file === 'index.html' ? 'no-cache' : 'public, max-age=3600' }); return res.end(fs.readFileSync(fp)); }
      }
      if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
        const name = path.basename(pathname);
        const fp = path.join(uploadDir, name);
        if (!fs.existsSync(fp)) return sendJson(res, 404, { error: { code: 'not_found', message: 'File not found' } });
        res.writeHead(200, { 'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
        return res.end(fs.readFileSync(fp));
      }

      const route = routes.find((r) => r.method === req.method && r.regex.test(pathname));
      if (!route) return sendJson(res, 404, { error: { code: 'not_found', message: `No route ${req.method} ${esc(pathname)}` } });
      const match = pathname.match(route.regex);
      const params = {};
      route.keys.forEach((k, i) => { params[k] = decodeURIComponent(match[i + 1]); });

      // Body (raw kept for webhook HMAC)
      let raw = Buffer.alloc(0);
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) throw new ApiError(413, 'too_large', 'Request body too large'); chunks.push(chunk); }
        raw = Buffer.concat(chunks);
      }
      let body = {};
      if (raw.length && String(req.headers['content-type'] || '').includes('application/json')) {
        try { body = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, 'bad_json', 'Invalid JSON body'); }
      }

      const { user, session } = getSessionUser(db, req);
      if (route.auth) {
        if (!user) throw new ApiError(401, 'unauthenticated', 'Login required');
        if (Array.isArray(route.auth) && !route.auth.includes(user.role)) throw new ApiError(403, 'forbidden', 'Insufficient role');
      }
      const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
      if (isMutation && session && !route.csrfExempt) {
        if (req.headers['x-csrf-token'] !== session.csrf_token) throw new ApiError(403, 'csrf', 'Missing or invalid CSRF token');
      }
      const ctx = { db, uploadDir, routes, req, res, params, query, body, raw, user, session, cookies: parseCookies(req),
        json: (status, obj, headers) => sendJson(res, status, obj, headers) };
      await route.handler(ctx);
      if (!res.writableEnded) sendJson(res, 200, { ok: true });
    } catch (e) {
      if (res.writableEnded) return;
      const status = e.status || 500;
      if (!e.code) console.error(JSON.stringify({ level: 'error', msg: e.message, stack: e.stack, ms: Date.now() - started }));
      sendJson(res, status, { error: { code: e.code || 'internal', message: e.code ? e.message : 'Internal server error' } });
    }
  });
  server.db = db;
  return server;
}

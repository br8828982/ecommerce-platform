// Create (or promote) the first super-admin. No default credentials ship
// with the app; you supply them here.
// Usage: ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='strong-pass' ADMIN_NAME='You' npm run create-admin
//    or: node scripts/create-admin.js you@example.com 'strong-pass' 'Your Name'
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { id, now, isEmail } from '../src/util.js';

const email = (process.env.ADMIN_EMAIL || process.argv[2] || '').toLowerCase().trim();
const password = process.env.ADMIN_PASSWORD || process.argv[3] || '';
const name = process.env.ADMIN_NAME || process.argv[4] || 'Admin';
if (!isEmail(email) || password.length < 10) {
  console.error('Usage: ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=<10+ chars> [ADMIN_NAME=Name] npm run create-admin');
  process.exit(1);
}
const root = path.dirname(fileURLToPath(import.meta.url));
const db = openDb(process.env.DB_PATH || path.join(root, '..', 'data', 'platform.db'));
const existing = db.prepare('SELECT id FROM users WHERE email=?').get(email);
if (existing) {
  db.prepare("UPDATE users SET role='admin',status='active',password_hash=?,updated_at=? WHERE id=?").run(hashPassword(password), now(), existing.id);
  console.log(`Promoted ${email} to admin and reset password.`);
} else {
  db.prepare('INSERT INTO users(id,email,name,password_hash,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id(), email, name, hashPassword(password), 'admin', 'active', now(), now());
  console.log(`Admin created: ${email}`);
}
db.close();

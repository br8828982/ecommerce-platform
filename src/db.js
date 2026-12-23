import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { now } from './util.js';

const MIGRATIONS = [
  {
    version: 1, name: 'core schema',
    sql: `
CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,phone TEXT,name TEXT NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'customer' CHECK(role IN ('customer','seller','admin','support')),status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','deleted')),failed_logins INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),token_hash TEXT NOT NULL UNIQUE,csrf_token TEXT NOT NULL,user_agent TEXT,ip TEXT,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE TABLE password_resets(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,used_at TEXT,created_at TEXT NOT NULL);
CREATE TABLE addresses(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),label TEXT,name TEXT NOT NULL,phone TEXT NOT NULL,line1 TEXT NOT NULL,line2 TEXT,city TEXT NOT NULL,state TEXT NOT NULL,pincode TEXT NOT NULL,is_default INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX idx_addresses_user ON addresses(user_id);
CREATE TABLE audit_log(id TEXT PRIMARY KEY,actor_id TEXT,action TEXT NOT NULL,entity TEXT,entity_id TEXT,details_json TEXT,created_at TEXT NOT NULL);
CREATE INDEX idx_audit_created ON audit_log(created_at);
CREATE TABLE sellers(id TEXT PRIMARY KEY,user_id TEXT NOT NULL UNIQUE REFERENCES users(id),business_name TEXT NOT NULL,gstin TEXT,pan TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','suspended')),kyc_status TEXT NOT NULL DEFAULT 'pending',commission_bps INTEGER,bank_name TEXT,bank_account_last4 TEXT,bank_ifsc TEXT,store_description TEXT,return_address TEXT,logo_url TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE seller_documents(id TEXT PRIMARY KEY,seller_id TEXT NOT NULL REFERENCES sellers(id),doc_type TEXT NOT NULL,file_url TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'submitted',created_at TEXT NOT NULL);
CREATE TABLE categories(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES categories(id),name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT,image_url TEXT,seo_title TEXT,seo_description TEXT,sort_order INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,commission_bps INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE brands(id TEXT PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT,image_url TEXT,is_active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE products(id TEXT PRIMARY KEY,seller_id TEXT REFERENCES sellers(id),category_id TEXT REFERENCES categories(id),brand_id TEXT REFERENCES brands(id),name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT,specifications TEXT,mrp_paise INTEGER NOT NULL,price_paise INTEGER NOT NULL,gst_bps INTEGER NOT NULL DEFAULT 1800,gst_inclusive INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','active','rejected','inactive')),featured INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE INDEX idx_products_status ON products(status); CREATE INDEX idx_products_seller ON products(seller_id); CREATE INDEX idx_products_category ON products(category_id);
CREATE TABLE product_variants(id TEXT PRIMARY KEY,product_id TEXT NOT NULL REFERENCES products(id),sku TEXT NOT NULL UNIQUE,barcode TEXT,attributes_json TEXT NOT NULL DEFAULT '{}',price_paise INTEGER,mrp_paise INTEGER,is_active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX idx_variants_product ON product_variants(product_id);
CREATE TABLE product_images(id TEXT PRIMARY KEY,product_id TEXT NOT NULL REFERENCES products(id),variant_id TEXT REFERENCES product_variants(id),url TEXT NOT NULL,alt TEXT,sort_order INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
CREATE TABLE warehouses(id TEXT PRIMARY KEY,name TEXT NOT NULL,code TEXT NOT NULL UNIQUE,address TEXT,city TEXT,state TEXT,pincode TEXT,is_active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE inventory(id TEXT PRIMARY KEY,variant_id TEXT NOT NULL REFERENCES product_variants(id),warehouse_id TEXT NOT NULL REFERENCES warehouses(id),on_hand INTEGER NOT NULL DEFAULT 0,reserved INTEGER NOT NULL DEFAULT 0,reorder_level INTEGER NOT NULL DEFAULT 5,updated_at TEXT NOT NULL,UNIQUE(variant_id,warehouse_id));
CREATE TABLE inventory_movements(id TEXT PRIMARY KEY,variant_id TEXT NOT NULL,warehouse_id TEXT NOT NULL,type TEXT NOT NULL,qty_delta INTEGER NOT NULL DEFAULT 0,reserved_delta INTEGER NOT NULL DEFAULT 0,reason TEXT,ref_type TEXT,ref_id TEXT,actor_id TEXT,created_at TEXT NOT NULL);
CREATE INDEX idx_movements_variant ON inventory_movements(variant_id);
CREATE TABLE carts(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),guest_token_hash TEXT UNIQUE,abandoned_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE cart_items(id TEXT PRIMARY KEY,cart_id TEXT NOT NULL REFERENCES carts(id),variant_id TEXT NOT NULL REFERENCES product_variants(id),qty INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(cart_id,variant_id));
CREATE TABLE wishlists(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL DEFAULT 'My wishlist',created_at TEXT NOT NULL);
CREATE TABLE wishlist_items(id TEXT PRIMARY KEY,wishlist_id TEXT NOT NULL REFERENCES wishlists(id),variant_id TEXT NOT NULL REFERENCES product_variants(id),created_at TEXT NOT NULL,UNIQUE(wishlist_id,variant_id));
CREATE TABLE coupons(id TEXT PRIMARY KEY,code TEXT NOT NULL UNIQUE,type TEXT NOT NULL CHECK(type IN ('percent','fixed')),value INTEGER NOT NULL,min_order_paise INTEGER NOT NULL DEFAULT 0,max_discount_paise INTEGER,starts_at TEXT,ends_at TEXT,usage_limit INTEGER,used_count INTEGER NOT NULL DEFAULT 0,per_user_limit INTEGER,is_active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE orders(id TEXT PRIMARY KEY,order_number TEXT NOT NULL UNIQUE,customer_id TEXT REFERENCES users(id),status TEXT NOT NULL DEFAULT 'confirmed',payment_status TEXT NOT NULL DEFAULT 'pending',payment_method TEXT NOT NULL DEFAULT 'cod',subtotal_paise INTEGER NOT NULL,discount_paise INTEGER NOT NULL DEFAULT 0,tax_paise INTEGER NOT NULL DEFAULT 0,shipping_paise INTEGER NOT NULL DEFAULT 0,total_paise INTEGER NOT NULL,coupon_code TEXT,address_json TEXT NOT NULL,customer_name TEXT,email TEXT,phone TEXT,notes TEXT,delivered_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX idx_orders_customer ON orders(customer_id); CREATE INDEX idx_orders_status ON orders(status); CREATE INDEX idx_orders_created ON orders(created_at);
CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),seller_id TEXT,variant_id TEXT,product_id TEXT,product_name TEXT NOT NULL,sku TEXT,variant_attributes_json TEXT,qty INTEGER NOT NULL,unit_price_paise INTEGER NOT NULL,mrp_paise INTEGER,gst_bps INTEGER NOT NULL,gst_inclusive INTEGER NOT NULL,line_subtotal_paise INTEGER NOT NULL,line_discount_paise INTEGER NOT NULL DEFAULT 0,line_tax_paise INTEGER NOT NULL DEFAULT 0,line_total_paise INTEGER NOT NULL,commission_bps INTEGER NOT NULL DEFAULT 0,commission_paise INTEGER NOT NULL DEFAULT 0,fulfilment_status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL);
CREATE INDEX idx_order_items_order ON order_items(order_id); CREATE INDEX idx_order_items_seller ON order_items(seller_id);
CREATE TABLE order_events(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),status TEXT NOT NULL,message TEXT,actor_id TEXT,created_at TEXT NOT NULL);
CREATE TABLE payments(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),provider TEXT NOT NULL,provider_order_id TEXT,provider_payment_id TEXT,amount_paise INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',idempotency_key TEXT UNIQUE,raw_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),payment_id TEXT,return_id TEXT,amount_paise INTEGER NOT NULL,reason TEXT,status TEXT NOT NULL DEFAULT 'initiated',provider TEXT,provider_refund_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE settlements(id TEXT PRIMARY KEY,seller_id TEXT NOT NULL REFERENCES sellers(id),amount_paise INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reference TEXT,created_at TEXT NOT NULL,paid_at TEXT);
CREATE TABLE ledger_entries(id TEXT PRIMARY KEY,type TEXT NOT NULL,seller_id TEXT,order_id TEXT,amount_paise INTEGER NOT NULL,description TEXT,settlement_id TEXT REFERENCES settlements(id),created_at TEXT NOT NULL);
CREATE INDEX idx_ledger_seller ON ledger_entries(seller_id); CREATE INDEX idx_ledger_order ON ledger_entries(order_id);
CREATE TABLE coupon_redemptions(id TEXT PRIMARY KEY,coupon_id TEXT NOT NULL REFERENCES coupons(id),user_id TEXT,order_id TEXT,created_at TEXT NOT NULL);
CREATE TABLE webhook_events(id TEXT PRIMARY KEY,provider TEXT NOT NULL,event_id TEXT NOT NULL,event_type TEXT,payload_json TEXT,processed_at TEXT,created_at TEXT NOT NULL,UNIQUE(provider,event_id));
CREATE TABLE shipments(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),seller_id TEXT,carrier TEXT NOT NULL,awb TEXT,status TEXT NOT NULL DEFAULT 'created',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE shipment_events(id TEXT PRIMARY KEY,shipment_id TEXT NOT NULL REFERENCES shipments(id),status TEXT NOT NULL,location TEXT,message TEXT,created_at TEXT NOT NULL);
CREATE TABLE returns(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),order_item_id TEXT NOT NULL,customer_id TEXT,seller_id TEXT,reason TEXT NOT NULL,details TEXT,status TEXT NOT NULL DEFAULT 'requested',refund_amount_paise INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE support_tickets(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),order_id TEXT,category TEXT NOT NULL DEFAULT 'general',subject TEXT NOT NULL,priority TEXT NOT NULL DEFAULT 'normal',status TEXT NOT NULL DEFAULT 'open',assigned_to TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE ticket_messages(id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES support_tickets(id),author_id TEXT,is_internal INTEGER NOT NULL DEFAULT 0,body TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE notifications(id TEXT PRIMARY KEY,user_id TEXT,channel TEXT NOT NULL,event_type TEXT NOT NULL,title TEXT NOT NULL,body TEXT,status TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at TEXT,last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX idx_notifications_user ON notifications(user_id,status);
CREATE TABLE banners(id TEXT PRIMARY KEY,title TEXT NOT NULL,subtitle TEXT,image_url TEXT,link_url TEXT,section TEXT NOT NULL DEFAULT 'hero',sort_order INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,starts_at TEXT,ends_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE newsletter(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL);
CREATE TABLE settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL,updated_by TEXT);
CREATE TABLE reviews(id TEXT PRIMARY KEY,product_id TEXT NOT NULL REFERENCES products(id),user_id TEXT NOT NULL,order_item_id TEXT,rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),title TEXT,body TEXT,status TEXT NOT NULL DEFAULT 'published',created_at TEXT NOT NULL,UNIQUE(user_id,product_id));
CREATE TABLE faqs(id TEXT PRIMARY KEY,question TEXT NOT NULL,answer TEXT NOT NULL,category TEXT NOT NULL DEFAULT 'general',sort_order INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
`,
  },
];

export const DEFAULT_SETTINGS = {
  store_name: 'My Store', store_email: '', store_phone: '', store_address: '', gstin: '',
  currency: 'INR', shipping_fee_paise: 4900, free_shipping_above_paise: 49900,
  return_window_days: 7, commission_bps: 1000, cod_enabled: true,
  abandoned_cart_hours: 24, footer_text: '',
};

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT)');
  for (const m of MIGRATIONS) {
    if (!db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(m.version)) {
      db.exec('BEGIN');
      try {
        db.exec(m.sql);
        db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)').run(m.version, m.name, now());
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  }
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key,value_json,updated_at) VALUES(?,?,?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, JSON.stringify(v), now());
  return db;
}
export function getSettings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key,value_json FROM settings').all()) {
    try { out[r.key] = JSON.parse(r.value_json); } catch { out[r.key] = r.value_json; }
  }
  return out;
}
const txDepth = new WeakMap();
export function tx(db, fn) {
  const depth = txDepth.get(db) || 0;
  if (depth > 0) return fn(); // nested call joins the outer transaction
  db.exec('BEGIN IMMEDIATE');
  txDepth.set(db, 1);
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { txDepth.set(db, 0); }
}

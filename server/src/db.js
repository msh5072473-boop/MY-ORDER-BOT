import Database from 'libsql';
import { config, dbPath } from './config.js';

// Single SQLite database. ALL queries use prepared statements (parameterised)
// so user input can never become SQL (SQL-injection safe by construction).
//
// Storage modes:
// - TURSO_DATABASE_URL + TURSO_AUTH_TOKEN set (production on Render):
//   the local file is an embedded replica of the Turso cloud database.
//   Reads/writes are fast/local; changes sync to the cloud, so settings,
//   orders and keys SURVIVE Render restarts, spin-downs and redeploys
//   (Render free instances have an ephemeral disk - a plain local file
//   would be wiped on every restart).
// - Not set (local development): plain local SQLite file, no sync.
const syncUrl = config.tursoUrl || '';
const authToken = config.tursoAuthToken || '';

const rawDb = syncUrl
  ? new Database(dbPath, { syncUrl, authToken })
  : new Database(dbPath);

let syncDirty = false;
let syncInProgress = false;
export function syncDbNow() {
  if (!syncUrl || syncInProgress) return;
  syncInProgress = true;
  try {
    rawDb.sync();
    syncDirty = false;
  } catch (e) {
    // Never crash the server because of a sync problem: keep working on the
    // local replica and retry on the next interval / next write.
    console.error('Database sync failed (will retry):', e?.message || e);
  } finally {
    syncInProgress = false;
  }
}

// Pull the cloud state first (on Render the local file is fresh after a
// restart), then create tables if needed, then push them to the cloud.
if (syncUrl) {
  console.log('Cloud database (Turso) enabled: pulling latest data...');
  syncDbNow();
}
try { rawDb.pragma('journal_mode = WAL'); } catch { /* replica manages this itself */ }
try { rawDb.pragma('foreign_keys = ON'); } catch { /* non-fatal */ }

rawDb.exec(`
CREATE TABLE IF NOT EXISTS admin_user (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  setup_code_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL UNIQUE,
  game TEXT NOT NULL,
  player_id TEXT NOT NULL,
  package_name TEXT NOT NULL,
  customer_amount REAL NOT NULL,
  max_supplier_price REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending'
    CHECK (status IN ('Pending','Processing','Completed','Cancelled','Failed','Needs Review')),
  supplier_used TEXT,
  supplier_price REAL,
  supplier_order_ref TEXT,
  fail_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_orders_player ON orders(player_id);

CREATE TABLE IF NOT EXISTS order_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_order_logs_order ON order_logs(order_id, id);

CREATE TABLE IF NOT EXISTS test_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_slot INTEGER NOT NULL DEFAULT 1,
  game TEXT, player_id TEXT, package_name TEXT,
  customer_amount REAL, max_supplier_price REAL,
  status TEXT NOT NULL DEFAULT 'Running',
  reached_step TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(is_read, id);
`);

// Push first-time schema to the cloud (no-op if remote already has it).
if (syncUrl) syncDbNow();

// Thin wrapper over the libsql handle so the rest of the app keeps the exact
// same synchronous db.prepare(...).get()/all()/run() API it had with
// better-sqlite3. It also strips the internal `_metadata` field libsql adds
// to result rows, and tracks writes so they get synced to Turso promptly.
function cleanRow(row) {
  if (row && typeof row === 'object') delete row._metadata;
  return row;
}

export const db = {
  prepare(sql) {
    const stmt = rawDb.prepare(sql);
    return {
      get(...args) { return cleanRow(stmt.get(...args)); },
      all(...args) { return stmt.all(...args).map(cleanRow); },
      run(...args) {
        const result = stmt.run(...args);
        syncDirty = true;
        return result;
      },
    };
  },
  exec(sql) {
    syncDirty = true;
    return rawDb.exec(sql);
  },
  pragma(...args) {
    return rawDb.pragma(...args);
  },
  close() {
    syncDbNow();
    return rawDb.close();
  },
};

if (syncUrl) {
  // Background sync: push local writes to Turso within a few seconds.
  const timer = setInterval(() => {
    if (syncDirty) syncDbNow();
  }, 5000);
  timer.unref?.();
}

// ---------- settings helpers ----------
const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setSettingStmt = db.prepare(
  'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);
export function getSetting(keyName) {
  const row = getSettingStmt.get(keyName);
  return row ? row.value : null;
}
export function setSetting(keyName, value) {
  setSettingStmt.run(keyName, value === null || value === undefined ? null : String(value));
}
export function getBoolSetting(keyName, fallback = false) {
  const v = getSetting(keyName);
  if (v === null) return fallback;
  return v === '1' || v === 'true';
}

// ---------- order state machine ----------
// Completed is terminal: it can NEVER go back to Pending (or anything else).
const ALLOWED_TRANSITIONS = {
  'Pending': ['Processing', 'Cancelled', 'Needs Review', 'Failed'],
  'Processing': ['Completed', 'Failed', 'Needs Review', 'Cancelled', 'Pending'],
  'Failed': ['Pending', 'Cancelled'],
  'Needs Review': ['Pending', 'Cancelled'],
  'Cancelled': ['Pending'],
  'Completed': [],
};

export function transitionOrder(orderId, toStatus, extra = {}) {
  const row = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
  if (!row) return null;
  if (row.status === toStatus) return row;
  const allowed = ALLOWED_TRANSITIONS[row.status] || [];
  if (!allowed.includes(toStatus)) {
    throw new Error(`Order status change ${row.status} -> ${toStatus} is not allowed`);
  }
  const fields = ['status = ?', 'updated_at = datetime(\'now\')'];
  const params = [toStatus];
  if (extra.supplier_used !== undefined) { fields.push('supplier_used = ?'); params.push(extra.supplier_used); }
  if (extra.supplier_price !== undefined) { fields.push('supplier_price = ?'); params.push(extra.supplier_price); }
  if (extra.supplier_order_ref !== undefined) { fields.push('supplier_order_ref = ?'); params.push(extra.supplier_order_ref); }
  if (extra.fail_reason !== undefined) { fields.push('fail_reason = ?'); params.push(extra.fail_reason); }
  if (toStatus === 'Processing') fields.push("started_at = datetime('now')");
  if (['Completed', 'Failed', 'Cancelled', 'Needs Review'].includes(toStatus)) fields.push("finished_at = datetime('now')");
  if (toStatus === 'Pending') fields.push('finished_at = NULL');
  params.push(orderId);
  db.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE order_id = ?`).run(...params);
  return db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
}

export function logEvent(orderId, level, message) {
  const msg = String(message).slice(0, 2000);
  db.prepare('INSERT INTO order_logs(order_id, level, message) VALUES (?, ?, ?)').run(orderId || null, level || 'info', msg);
  // keep log table bounded
  db.prepare('DELETE FROM order_logs WHERE id IN (SELECT id FROM order_logs ORDER BY id DESC LIMIT -1 OFFSET 5000)').run();
}

export function notify(type, title, body) {
  db.prepare('INSERT INTO notifications(type, title, body) VALUES (?, ?, ?)').run(type, String(title).slice(0, 200), body ? String(body).slice(0, 1000) : null);
}

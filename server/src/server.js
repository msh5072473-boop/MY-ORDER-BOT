import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import {
  db, getSetting, setSetting, getBoolSetting, transitionOrder, logEvent, syncDbNow,
} from './db.js';
import {
  hashPassword, verifyPassword, encryptText, decryptText,
  createAuthToken, verifyAuthToken, generateApiKey, hashApiKey,
  randomSetupCode, hashSecret,
} from './crypto.js';
import { getSupplier, supplierPublicView, supplierOrigin } from './suppliers.js';
import { getAiConfig, testAiConnection } from './ai.js';
import { sendPhoneNotification } from './notify.js';
import { startWorker, stopWorker, workerStatus, automationEnabled, notifyQueueChanged } from './queue.js';
import { runSupplierAttempt } from './automation.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));

// Security headers on every response.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (config.isProduction || req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// ---------------------------------------------------------------------------
// First-run owner setup
// ---------------------------------------------------------------------------
function ensureSetupState() {
  const admin = db.prepare('SELECT id FROM admin_user WHERE id = 1').get();
  if (admin) return;
  let codeToShow = null;
  let codeHash;
  if (config.setupCode) {
    codeHash = hashSecret(config.setupCode);
  } else {
    const existingHash = getSetting('pending_setup_code_hash');
    if (!existingHash) {
      const generated = randomSetupCode();
      codeHash = hashSecret(generated);
      setSetting('pending_setup_code_hash', codeHash);
      setSetting('pending_setup_code_generated', '1');
      codeToShow = generated;
    } else {
      codeHash = existingHash;
    }
  }
  db.prepare('INSERT INTO admin_user(id, password_hash, setup_code_hash) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING')
    .run('__SETUP_PENDING__', codeHash);
  if (codeToShow) {
    // Printed once in the server log so the deployer (who has log access)
    // can create the first password. Never shown on any web page.
    console.log(`\n[BS Order Automation] First-run SETUP CODE (use it once on the setup page, then keep it for owner recovery): ${codeToShow}\n`);
  }
}
ensureSetupState();

function getAdmin() {
  return db.prepare('SELECT * FROM admin_user WHERE id = 1').get();
}
function setupRequired() {
  const admin = getAdmin();
  return !admin || admin.password_hash === '__SETUP_PENDING__';
}

// ---------------------------------------------------------------------------
// Rate limiting + brute-force lockout that cannot lock out the real owner:
// after repeated failures an IP is slowed/locked for a cooling-off window,
// and the owner can always unlock immediately with the setup code via
// POST /api/auth/unlock (knowledge of the setup code proves ownership).
// ---------------------------------------------------------------------------
const authAttempts = new Map(); // ip -> {fails, lockedUntil, lastFailAt}
const RATE_WINDOW_MS = 60_000;
const rateHits = new Map();

function rateLimited(req, key, limit, windowMs = RATE_WINDOW_MS) {
  const now = Date.now();
  const id = `${key}:${req.ip}`;
  const entry = rateHits.get(id) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + windowMs; }
  entry.count += 1;
  rateHits.set(id, entry);
  return entry.count > limit;
}

function authLocked(req) {
  const entry = authAttempts.get(req.ip);
  if (!entry) return false;
  if (entry.lockedUntil && Date.now() < entry.lockedUntil) return true;
  if (entry.lockedUntil && Date.now() >= entry.lockedUntil) authAttempts.delete(req.ip);
  return false;
}

function recordAuthFail(req) {
  const entry = authAttempts.get(req.ip) || { fails: 0, lockedUntil: 0 };
  entry.fails += 1;
  // Exponential cooling-off: 5 fails -> 1 min, then grows, capped at 30 min.
  if (entry.fails >= 5) {
    const minutes = Math.min(30, 2 ** (entry.fails - 4));
    entry.lockedUntil = Date.now() + minutes * 60_000;
  }
  authAttempts.set(req.ip, entry);
}

function recordAuthSuccess(req) {
  authAttempts.delete(req.ip);
}

// ---------------------------------------------------------------------------
// Auth middleware. Login page deliberately contains no technical details.
// ---------------------------------------------------------------------------
function requireAdmin(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.get('x-auth-token') || '');
  const payload = verifyAuthToken(token);
  if (!payload || payload.role !== 'admin') {
    return res.status(401).json({ error: 'Please log in.' });
  }
  req.admin = payload;
  return next();
}

function requireApiKey(req, res, next) {
  const keyRaw = req.get('x-api-key') || (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!keyRaw) return res.status(401).json({ error: 'API key is required (x-api-key header).' });
  const row = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1').get(hashApiKey(keyRaw));
  if (!row) return res.status(401).json({ error: 'Invalid or revoked API key.' });
  db.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(row.id);
  req.apiKeyRow = row;
  return next();
}

// ---------------------------------------------------------------------------
// Public / auth routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.get('/api/auth/status', (req, res) => {
  res.json({ setupRequired: setupRequired() });
});

app.post('/api/auth/setup', (req, res) => {
  if (rateLimited(req, 'setup', 20)) return res.status(429).json({ error: 'Too many attempts. Please wait a minute and try again.' });
  if (!setupRequired()) return res.status(409).json({ error: 'Setup is already complete. Please log in.' });
  const { setupCode, password } = req.body || {};
  const admin = getAdmin();
  const expectedHash = admin?.setup_code_hash || getSetting('pending_setup_code_hash');
  const givenHash = hashSecret(String(setupCode || ''));
  const ok = expectedHash && givenHash.length === expectedHash.length
    && crypto.timingSafeEqual(Buffer.from(givenHash), Buffer.from(expectedHash));
  if (!ok) {
    recordAuthFail(req);
    return res.status(401).json({ error: 'That setup code is not correct.' });
  }
  if (!password || String(password).length < 10) {
    return res.status(400).json({ error: 'Please choose a strong password of at least 10 characters.' });
  }
  db.prepare("UPDATE admin_user SET password_hash = ?, updated_at = datetime('now') WHERE id = 1")
    .run(hashPassword(String(password)));
  setSetting('pending_setup_code_hash', null);
  setSetting('pending_setup_code_generated', null);
  recordAuthSuccess(req);
  logEvent(null, 'success', 'Owner password was created through first-time setup.');
  const token = createAuthToken({ role: 'admin' });
  return res.json({ token });
});

app.post('/api/auth/login', (req, res) => {
  if (rateLimited(req, 'login', 30)) return res.status(429).json({ error: 'Too many attempts. Please wait a minute and try again.' });
  if (setupRequired()) return res.status(409).json({ error: 'First-time setup is required.' });
  if (authLocked(req)) {
    return res.status(429).json({ error: 'Too many incorrect attempts. This login is cooling down for a few minutes. The owner can unlock instantly with the setup code on this page.' });
  }
  const { password } = req.body || {};
  const admin = getAdmin();
  const ok = admin && verifyPassword(String(password || ''), admin.password_hash);
  // Small constant delay so responses do not leak timing information.
  setTimeout(() => {
    if (!ok) {
      recordAuthFail(req);
      return res.status(401).json({ error: 'Incorrect password.' });
    }
    recordAuthSuccess(req);
    const token = createAuthToken({ role: 'admin' });
    return res.json({ token });
  }, 250);
});

app.post('/api/auth/unlock', (req, res) => {
  if (rateLimited(req, 'unlock', 10)) return res.status(429).json({ error: 'Too many attempts. Please wait a minute.' });
  const { setupCode } = req.body || {};
  const admin = getAdmin();
  const expectedHash = admin?.setup_code_hash || (config.setupCode ? hashSecret(config.setupCode) : null) || getSetting('pending_setup_code_hash');
  const givenHash = hashSecret(String(setupCode || ''));
  const ok = expectedHash && givenHash.length === expectedHash.length
    && crypto.timingSafeEqual(Buffer.from(givenHash), Buffer.from(expectedHash));
  if (!ok) return res.status(401).json({ error: 'That setup code is not correct.' });
  authAttempts.delete(req.ip);
  return res.json({ unlocked: true });
});

app.post('/api/auth/change-password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const admin = getAdmin();
  if (!verifyPassword(String(currentPassword || ''), admin.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  if (!newPassword || String(newPassword).length < 10) {
    return res.status(400).json({ error: 'New password must be at least 10 characters.' });
  }
  db.prepare("UPDATE admin_user SET password_hash = ?, updated_at = datetime('now') WHERE id = 1")
    .run(hashPassword(String(newPassword)));
  logEvent(null, 'info', 'Owner password was changed.');
  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Order intake from the owner's website (API-key protected, idempotent)
// ---------------------------------------------------------------------------
app.post('/api/orders', requireApiKey, async (req, res) => {
  const body = req.body || {};
  const orderId = String(body.order_id || '').trim();
  const game = String(body.game || '').trim();
  const playerId = String(body.player_id ?? body.uid ?? '').trim();
  const packageName = String(body.package || body.package_name || '').trim();
  const customerAmount = Number(body.customer_amount);
  const maxSupplierPrice = Number(body.max_supplier_price);

  if (!orderId || !game || !playerId || !packageName
    || !Number.isFinite(customerAmount) || !Number.isFinite(maxSupplierPrice)) {
    return res.status(400).json({
      error: 'Required fields: order_id, game, player_id, package, customer_amount, max_supplier_price.',
    });
  }

  // Idempotency: the same order_id arriving twice keeps the FIRST order and
  // the second submission is cancelled (never queued twice). A new order with
  // the same player UID is a normal, separate order and is accepted.
  const existing = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
  if (existing) {
    logEvent(orderId, 'warn', 'Duplicate submission with the same order_id was received and cancelled; the first order is kept.');
    return res.json({ duplicate: true, cancelled: true, order: existing });
  }

  try {
    db.prepare(
      `INSERT INTO orders(order_id, game, player_id, package_name, customer_amount, max_supplier_price, status)
       VALUES (?, ?, ?, ?, ?, ?, 'Pending')`
    ).run(orderId, game, playerId, packageName, customerAmount, maxSupplierPrice);
  } catch (e) {
    const row = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
    if (row) return res.json({ duplicate: true, cancelled: true, order: row });
    return res.status(500).json({ error: 'Could not save the order.' });
  }

  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
  logEvent(orderId, 'info', `New order received from website API. Game: ${game}, UID: ${playerId}, Package: ${packageName}, customer amount ${customerAmount}, max supplier price ${maxSupplierPrice}.`);
  notifyQueueChanged();
  sendPhoneNotification(
    'new_order', '🛒 New order received',
    `Order ${orderId} • ${game} • UID ${playerId} • ${packageName}`,
    orderId
  ).catch(() => {});
  return res.status(201).json({ order });
});

app.get('/api/orders/:orderId', requireApiKey, (req, res) => {
  const row = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!row) return res.status(404).json({ error: 'Order not found.' });
  return res.json({ order: row });
});

// ---------------------------------------------------------------------------
// Admin API (dashboard / Android app)
// ---------------------------------------------------------------------------
app.get('/api/admin/status', requireAdmin, (req, res) => {
  const counts = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS c FROM orders GROUP BY status').all()) {
    counts[row.status] = row.c;
  }
  const ai = getAiConfig();
  const s1 = getSupplier(1);
  const s2 = getSupplier(2);
  const worker = workerStatus();
  db.prepare("INSERT INTO settings(key, value) VALUES ('worker_heartbeat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(String(Math.floor(Date.now() / 1000)));
  return res.json({
    automationEnabled: automationEnabled(),
    worker: { ...worker, alive: worker.running },
    apiKeysActive: db.prepare('SELECT COUNT(*) AS c FROM api_keys WHERE is_active = 1').get().c,
    ai: { configured: ai.configured, provider: ai.provider, model: ai.model },
    suppliers: [supplierPublicView(s1), supplierPublicView(s2)],
    telegramConfigured: Boolean(getSetting('telegram_chat_id') && getSetting('telegram_bot_token_enc')),
    ordersByStatus: counts,
    setupCodeAvailableForRecovery: Boolean(config.setupCode || getAdmin()?.setup_code_hash || getSetting('pending_setup_code_hash')),
  });
});

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const status = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim();
  let rows;
  if (status && q) {
    rows = db.prepare('SELECT * FROM orders WHERE status = ? AND (order_id LIKE ? OR player_id LIKE ?) ORDER BY id DESC LIMIT 200')
      .all(status, `%${q}%`, `%${q}%`);
  } else if (status) {
    rows = db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY id DESC LIMIT 200').all(status);
  } else if (q) {
    rows = db.prepare('SELECT * FROM orders WHERE (order_id LIKE ? OR player_id LIKE ?) ORDER BY id DESC LIMIT 200')
      .all(`%${q}%`, `%${q}%`);
  } else {
    rows = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 200').all();
  }
  return res.json({ orders: rows });
});

app.get('/api/admin/orders/:orderId', requireAdmin, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const logs = db.prepare('SELECT * FROM order_logs WHERE order_id = ? ORDER BY id ASC LIMIT 500').all(order.order_id);
  return res.json({ order, logs });
});

app.post('/api/admin/orders/:orderId/cancel', requireAdmin, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status === 'Completed') return res.status(409).json({ error: 'A completed order cannot be changed.' });
  if (order.status === 'Processing') return res.status(409).json({ error: 'This order is being processed right now.' });
  try {
    const updated = transitionOrder(order.order_id, 'Cancelled', { fail_reason: 'Cancelled by owner.' });
    logEvent(order.order_id, 'warn', 'Order was cancelled by the owner.');
    return res.json({ order: updated });
  } catch (e) {
    return res.status(409).json({ error: e.message });
  }
});

app.post('/api/admin/orders/:orderId/retry', requireAdmin, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status === 'Completed') return res.status(409).json({ error: 'A completed order will never be sent again.' });
  try {
    const updated = transitionOrder(order.order_id, 'Pending', { fail_reason: null });
    logEvent(order.order_id, 'info', 'Order was put back to Pending by the owner (retry).');
    notifyQueueChanged();
    return res.json({ order: updated });
  } catch (e) {
    return res.status(409).json({ error: e.message });
  }
});

// Manual order (dashboard testing convenience; goes through the same queue)
app.post('/api/admin/orders', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const orderId = String(body.order_id || '').trim() || `manual-${Date.now()}`;
  const game = String(body.game || '').trim();
  const playerId = String(body.player_id || '').trim();
  const packageName = String(body.package || body.package_name || '').trim();
  const customerAmount = Number(body.customer_amount);
  const maxSupplierPrice = Number(body.max_supplier_price ?? body.customer_amount);
  if (!game || !playerId || !packageName || !Number.isFinite(customerAmount)) {
    return res.status(400).json({ error: 'Game, player UID, package and customer amount are required.' });
  }
  if (db.prepare('SELECT id FROM orders WHERE order_id = ?').get(orderId)) {
    return res.status(409).json({ error: 'An order with this order_id already exists.' });
  }
  db.prepare(`INSERT INTO orders(order_id, game, player_id, package_name, customer_amount, max_supplier_price, status)
              VALUES (?, ?, ?, ?, ?, ?, 'Pending')`)
    .run(orderId, game, playerId, packageName, customerAmount, maxSupplierPrice);
  logEvent(orderId, 'info', 'Order was added manually from the dashboard.');
  notifyQueueChanged();
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
  return res.status(201).json({ order });
});

app.get('/api/admin/logs', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM order_logs ORDER BY id DESC LIMIT 200').all();
  return res.json({ logs: rows.reverse() });
});

app.get('/api/admin/notifications', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT 100').all();
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE is_read = 0').get().c;
  return res.json({ notifications: rows, unread });
});

app.post('/api/admin/notifications/read', requireAdmin, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
  return res.json({ ok: true });
});

// --- Settings -------------------------------------------------------------
app.get('/api/admin/settings', requireAdmin, (req, res) => {
  const s1 = getSupplier(1);
  const s2 = getSupplier(2);
  const ai = getAiConfig();
  return res.json({
    suppliers: [supplierPublicView(s1), supplierPublicView(s2)],
    ai: {
      provider: ai.provider, model: ai.model, baseUrl: ai.baseUrl,
      hasApiKey: ai.configured,
    },
    telegram: {
      hasBotToken: Boolean(getSetting('telegram_bot_token_enc')),
      chatId: getSetting('telegram_chat_id') || '',
    },
  });
});

function cleanUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  return supplierOrigin(url) ? url : null;
}

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  // Suppliers
  for (const slot of [1, 2]) {
    const s = body[`supplier${slot}`] || body.suppliers?.find((x) => x.slot === slot);
    if (!s) continue;
    if (s.name !== undefined) setSetting(`supplier${slot}_name`, String(s.name || '').trim());
    if (s.url !== undefined) {
      const cleaned = cleanUrl(s.url);
      if (cleaned === null) return res.status(400).json({ error: `Supplier ${slot} URL is not a valid http(s) address.` });
      setSetting(`supplier${slot}_url`, cleaned);
    }
    if (s.enabled !== undefined) setSetting(`supplier${slot}_enabled`, s.enabled ? '1' : '0');
    if (s.gmail !== undefined) setSetting(`supplier${slot}_gmail`, String(s.gmail || '').trim());
    // Password is write-only: empty/missing leaves the saved one untouched.
    if (typeof s.password === 'string' && s.password !== '') {
      setSetting(`supplier${slot}_password_enc`, encryptText(s.password));
    }
  }
  // AI (the API-key field starts empty; typing a key makes AI work)
  if (body.ai) {
    if (body.ai.provider !== undefined) setSetting('ai_provider', body.ai.provider === 'openai' ? 'openai' : 'Gemini');
    if (body.ai.model !== undefined) setSetting('ai_model', String(body.ai.model || '').trim());
    if (body.ai.baseUrl !== undefined) setSetting('ai_base_url', String(body.ai.baseUrl || '').trim());
    if (typeof body.ai.apiKey === 'string' && body.ai.apiKey !== '') {
      setSetting('ai_api_key_enc', encryptText(body.ai.apiKey.trim()));
    }
  }
  // Telegram
  if (body.telegram) {
    if (body.telegram.chatId !== undefined) setSetting('telegram_chat_id', String(body.telegram.chatId || '').trim());
    if (typeof body.telegram.botToken === 'string' && body.telegram.botToken !== '') {
      setSetting('telegram_bot_token_enc', encryptText(body.telegram.botToken.trim()));
    }
  }
  logEvent(null, 'info', 'Settings were updated by the owner.');
  return res.json({ ok: true });
});

app.post('/api/admin/ai/test', requireAdmin, async (req, res) => {
  const result = await testAiConnection();
  return res.json(result);
});

app.post('/api/admin/telegram/test', requireAdmin, async (req, res) => {
  const result = await sendPhoneNotification('test', '🔔 Test notification', 'Telegram notifications are working.', null);
  return res.json(result.sent ? { ok: true } : { ok: false, error: 'Telegram is not configured yet, or the message could not be sent. Check Settings.' });
});

// --- Website API keys -----------------------------------------------------
app.get('/api/admin/api-keys', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, name, is_active, created_at, last_used_at FROM api_keys ORDER BY id DESC').all();
  return res.json({ apiKeys: rows });
});

app.post('/api/admin/api-keys', requireAdmin, (req, res) => {
  const name = String(req.body?.name || 'Website').trim().slice(0, 80) || 'Website';
  const plain = generateApiKey();
  db.prepare('INSERT INTO api_keys(name, key_hash) VALUES (?, ?)').run(name, hashApiKey(plain));
  logEvent(null, 'info', `A new website API key was created (${name}).`);
  // The plain key is shown ONCE here so the owner can copy it into their website.
  return res.status(201).json({ apiKey: plain, name });
});

app.post('/api/admin/api-keys/:id/rotate', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'API key not found.' });
  const plain = generateApiKey();
  db.prepare('UPDATE api_keys SET key_hash = ?, is_active = 1 WHERE id = ?').run(hashApiKey(plain), row.id);
  logEvent(null, 'info', `Website API key "${row.name}" was rotated. The old key no longer works.`);
  return res.json({ apiKey: plain, name: row.name });
});

app.post('/api/admin/api-keys/:id/revoke', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'API key not found.' });
  db.prepare('UPDATE api_keys SET is_active = 0 WHERE id = ?').run(row.id);
  logEvent(null, 'info', `Website API key "${row.name}" was revoked.`);
  return res.json({ ok: true });
});

// --- Permanent automation toggle (separate page in the UI) ----------------
app.get('/api/admin/automation', requireAdmin, (req, res) => {
  return res.json({ enabled: automationEnabled(), worker: workerStatus() });
});

app.put('/api/admin/automation', requireAdmin, (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  setSetting('automation_enabled', enabled ? '1' : '0');
  logEvent(null, enabled ? 'success' : 'warn', enabled
    ? 'PERMANENT AUTOMATION turned ON by the owner. Real purchases will be made directly (no test/demo behaviour).'
    : 'Permanent automation turned OFF by the owner.');
  notifyQueueChanged();
  return res.json({ enabled });
});

// --- Test mode (separate page; never touches real customer orders) --------
const activeTestRuns = new Map();

app.post('/api/admin/test-runs', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const slot = Number(body.supplierSlot) === 2 ? 2 : 1;
  const supplier = getSupplier(slot);
  if (!supplier.origin) return res.status(400).json({ error: `Supplier ${slot} is not configured. Add its link in Settings first.` });
  const game = String(body.game || '').trim();
  const playerId = String(body.player_id || '').trim();
  const packageName = String(body.package || body.package_name || '').trim();
  const customerAmount = Number(body.customer_amount);
  const maxSupplierPrice = Number(body.max_supplier_price ?? body.customer_amount);
  if (!game || !playerId || !packageName || !Number.isFinite(customerAmount)) {
    return res.status(400).json({ error: 'Game, player UID, package and customer amount are required for a test.' });
  }

  const insert = db.prepare(
    `INSERT INTO test_runs(supplier_slot, game, player_id, package_name, customer_amount, max_supplier_price, status)
     VALUES (?, ?, ?, ?, ?, ?, 'Running')`
  ).run(slot, game, playerId, packageName, customerAmount, maxSupplierPrice);
  const runId = Number(insert.lastInsertRowid);
  const steps = [];
  const pushStep = (message, level = 'info') => {
    steps.push({ at: new Date().toISOString(), level, message });
    db.prepare("UPDATE test_runs SET updated_at = datetime('now') WHERE id = ?").run(runId);
  };
  activeTestRuns.set(runId, { steps, status: 'Running' });

  const orderLike = {
    order_id: `test-${runId}`, game, player_id: playerId, package_name: packageName,
    customer_amount: customerAmount, max_supplier_price: maxSupplierPrice,
  };

  // Run in the background so the dashboard can poll the step-by-step progress.
  runSupplierAttempt({ order: orderLike, supplier, mode: 'test', log: pushStep })
    .then((result) => {
      let detail = result.detail || '';
      let status = 'Finished';
      if (result.outcome === 'stopped_before_confirm') {
        status = 'Stopped before Confirm (as designed)';
        detail = `Reached: final Confirm step. Price verified: ${result.price ?? 'n/a'}. Nothing was confirmed.`;
      } else if (result.outcome === 'real_purchase_in_test') {
        status = 'REAL PURCHASE HAPPENED';
        detail = `Warning: on this site, Buy Now itself completed the purchase, so a real purchase happened during the test. ${detail}`;
      } else if (result.outcome === 'price_too_high') {
        status = 'Stopped: price too high';
      } else if (result.outcome === 'package_not_found') {
        status = 'Stopped: package not found';
      } else if (result.outcome === 'needs_review') {
        status = 'Stopped: needs attention';
      } else if (result.outcome === 'supplier_unusable') {
        status = 'Stopped: supplier unreachable';
      }
      pushStep(detail, result.outcome === 'stopped_before_confirm' ? 'success' : 'warn');
      db.prepare('UPDATE test_runs SET status = ?, reached_step = ?, detail = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(status, result.step || result.outcome, detail, runId);
      const entry = activeTestRuns.get(runId);
      if (entry) { entry.status = status; }
    })
    .catch((e) => {
      pushStep(`Test error: ${e.message}`, 'error');
      db.prepare('UPDATE test_runs SET status = ?, detail = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run('Stopped: error', e.message, runId);
    });

  const row = db.prepare('SELECT * FROM test_runs WHERE id = ?').get(runId);
  return res.status(201).json({ testRun: row });
});

app.get('/api/admin/test-runs/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM test_runs WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Test run not found.' });
  const live = activeTestRuns.get(row.id);
  return res.json({ testRun: row, steps: live?.steps || [] });
});

app.get('/api/admin/test-runs', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM test_runs ORDER BY id DESC LIMIT 20').all();
  return res.json({ testRuns: rows });
});

// ---------------------------------------------------------------------------
// Static dashboard + bundled virtual demo supplier (zero-real-money testing)
// ---------------------------------------------------------------------------
const publicDir = path.join(config.rootDir, 'public');
app.use(express.static(publicDir, { index: false }));

app.get('/demo-supplier', (req, res) => {
  res.sendFile(path.join(publicDir, 'demo-supplier.html'));
});
app.get('/demo-supplier/', (req, res) => {
  res.sendFile(path.join(publicDir, 'demo-supplier.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});
app.get('/app', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// JSON 404 / error handlers (no technical details leaked to browsers)
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid request data.' });
  console.error(err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ---------------------------------------------------------------------------
const server = app.listen(config.port, config.host, () => {
  console.log(`BS Order Automation server listening on http://${config.host}:${config.port}`);
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    console.log('Warning: dashboard files not found in public/.');
  }
});

startWorker().catch((e) => console.error('Worker failed:', e));

async function shutdown(signal) {
  console.log(`\n${signal} received, shutting down...`);
  server.close();
  await stopWorker().catch(() => {});
  // Push any unsynced database writes to Turso before exiting (no-op locally).
  try { syncDbNow(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export default app;

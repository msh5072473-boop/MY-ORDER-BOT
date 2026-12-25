import { db, getSetting, getBoolSetting, transitionOrder, logEvent } from './db.js';
import { getSupplier, getEnabledSuppliers } from './suppliers.js';
import { runSupplierAttempt, shutdownBrowser } from './automation.js';
import { sendPhoneNotification } from './notify.js';

// Order queue: strictly one order at a time, oldest first. A stuck order has
// its own timeout inside the automation layer and is marked Failed /
// Needs Review; the loop then continues with the next order automatically.

let workerRunning = false;
let currentOrderId = null;
let wakeResolver = null;
let startedAt = Date.now();

function wake() {
  if (wakeResolver) {
    const resolve = wakeResolver;
    wakeResolver = null;
    resolve();
  }
}

function waitForWakeOrTimeout(ms) {
  return new Promise((resolve) => {
    wakeResolver = resolve;
    setTimeout(() => {
      if (wakeResolver === resolve) wakeResolver = null;
      resolve();
    }, ms);
  });
}

export function automationEnabled() {
  return getBoolSetting('automation_enabled', false);
}

export function workerStatus() {
  return {
    running: workerRunning,
    currentOrderId,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    automationEnabled: automationEnabled(),
    queueLength: db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'Pending'").get().c,
  };
}

export function notifyQueueChanged() { wake(); }

function failOrder(order, status, reason, supplierName) {
  try {
    transitionOrder(order.order_id, status, {
      fail_reason: String(reason).slice(0, 500),
      supplier_used: supplierName || order.supplier_used || null,
    });
  } catch (e) {
    logEvent(order.order_id, 'error', e.message);
  }
}

async function processOrder(order) {
  currentOrderId = order.order_id;
  db.prepare('UPDATE orders SET attempts = attempts + 1, updated_at = datetime(\'now\') WHERE order_id = ?').run(order.order_id);
  transitionOrder(order.order_id, 'Processing', {});
  logEvent(order.order_id, 'info', `Processing started (attempt ${order.attempts + 1}). Game: ${order.game}, UID: ${order.player_id}, Package: ${order.package_name}.`);

  const suppliers = [];
  const s1 = getSupplier(1);
  const s2 = getSupplier(2);
  if (s1.enabled && s1.origin) suppliers.push(s1);
  if (s2.enabled && s2.origin) suppliers.push(s2);

  if (suppliers.length === 0) {
    failOrder(order, 'Failed', 'No supplier is enabled in Settings. Enable Supplier 1 or 2 with a valid URL.', null);
    logEvent(order.order_id, 'error', 'No enabled supplier configured.');
    await sendPhoneNotification('supplier_problem', '⚠️ Supplier problem', `Order ${order.order_id}: no supplier is enabled in Settings.`, order.order_id);
    currentOrderId = null;
    return;
  }

  const logger = (msg, level = 'info') => logEvent(order.order_id, level, msg);
  let lastResult = null;
  let lastSupplier = null;
  let sawPriceTooHigh = null;

  for (const supplier of suppliers) {
    if (!automationEnabled() && lastResult) break; // owner turned it OFF mid-queue
    logger(`Trying ${supplier.name} (${supplier.origin})...`);
    const result = await runSupplierAttempt({ order, supplier, mode: 'real', log: logger });
    lastResult = result;
    lastSupplier = supplier;
    logger(`Supplier ${supplier.name} result: ${result.outcome} — ${result.detail || ''}`, result.outcome === 'completed' ? 'success' : 'warn');

    if (result.outcome === 'completed') {
      const updated = transitionOrder(order.order_id, 'Completed', {
        supplier_used: supplier.name,
        supplier_price: result.price ?? null,
        supplier_order_ref: result.supplierOrderRef || null,
        fail_reason: null,
      });
      void updated;
      await sendPhoneNotification(
        'success',
        '✅ Purchase successful',
        `Order ${order.order_id} completed at ${supplier.name}${result.price != null ? ` • Price ${result.price}` : ''}${result.supplierOrderRef ? ` • Ref ${result.supplierOrderRef}` : ''}`,
        order.order_id
      );
      currentOrderId = null;
      return;
    }
    if (result.outcome === 'needs_review') break; // never try the other supplier: risk of double purchase
    if (result.outcome === 'price_too_high') sawPriceTooHigh = result;
    // package_not_found / supplier_unusable / stuck -> try the next supplier
  }

  // No supplier completed the purchase.
  if (lastResult && lastResult.outcome === 'needs_review') {
    failOrder(order, 'Needs Review', lastResult.detail, lastSupplier?.name);
    await sendPhoneNotification('needs_review', '🔍 Review needed', `Order ${order.order_id}: ${lastResult.detail}`, order.order_id);
  } else if (sawPriceTooHigh) {
    failOrder(order, 'Failed', sawPriceTooHigh.detail, lastSupplier?.name);
    await sendPhoneNotification('price_too_high', '💲 Price too high', `Order ${order.order_id}: ${sawPriceTooHigh.detail}`, order.order_id);
  } else if (lastResult && lastResult.outcome === 'package_not_found') {
    failOrder(order, 'Failed', `Package "${order.package_name}" could not be found exactly (same type and quantity) on any enabled supplier.`, lastSupplier?.name);
    await sendPhoneNotification('needs_review', '🔍 Review needed', `Order ${order.order_id}: package not found on any supplier.`, order.order_id);
  } else {
    failOrder(order, 'Failed', lastResult?.detail || 'All suppliers failed for this order.', lastSupplier?.name);
    await sendPhoneNotification('failed', '❌ Order failed', `Order ${order.order_id}: ${lastResult?.detail || 'all suppliers failed'}`, order.order_id);
  }
  currentOrderId = null;
}

export async function startWorker() {
  if (workerRunning) return;
  workerRunning = true;
  logEvent(null, 'info', 'Background purchase service started. Queue is watching for orders.');
  // Sequential loop: exactly one order at a time, oldest first.
  while (workerRunning) {
    try {
      if (!automationEnabled()) {
        await waitForWakeOrTimeout(3000);
        continue;
      }
      const next = db.prepare(
        "SELECT * FROM orders WHERE status = 'Pending' ORDER BY created_at ASC, id ASC LIMIT 1"
      ).get();
      if (!next) {
        await waitForWakeOrTimeout(3000);
        continue;
      }
      await processOrder(next);
    } catch (e) {
      // A broken order must never kill the queue.
      logEvent(currentOrderId, 'error', `Queue worker error (continuing with next order): ${e.message}`);
      currentOrderId = null;
      await waitForWakeOrTimeout(2000);
    }
  }
}

export async function stopWorker() {
  workerRunning = false;
  wake();
  await shutdownBrowser();
}

export { getSetting };

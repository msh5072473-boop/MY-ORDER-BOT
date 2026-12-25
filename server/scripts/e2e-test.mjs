// End-to-end test against the bundled VIRTUAL demo supplier.
// No real money is involved: the demo supplier only simulates purchases
// with demo balance. This proves the real automation flow (open site ->
// mid-flow login -> game -> UID -> package -> price check -> Buy Now ->
// Confirm -> success) exactly as it would run on a real supplier site.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const serverDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 3100;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-e2e-'));
const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = 'GET', token, apiKey, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['x-api-key'] = apiKey;
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch { /* keep waiting */ }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const child = spawn('node', ['src/server.js'], {
  cwd: serverDir,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATA_DIR: tmpData,
    SETUP_CODE: 'E2E-SETUP-CODE-42',
    ENCRYPTION_KEY: 'e2e-test-encryption-key-do-not-use-in-production',
    NODE_ENV: 'test',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

let exitCode = 0;
try {
  await waitFor(async () => {
    const r = await fetch(`${BASE}/api/health`);
    return r.ok;
  }, 30000, 'server health');

  // 1) first-time setup with the setup code (no default password exists)
  const setup = await api('/api/auth/setup', {
    method: 'POST',
    body: { setupCode: 'E2E-SETUP-CODE-42', password: 'E2eOwnerPassword!42' },
  });
  record('first-time setup with setup code creates owner password', setup.status === 200 && Boolean(setup.data?.token), `HTTP ${setup.status}`);
  const token = setup.data.token;

  // wrong password is rejected
  const wrong = await api('/api/auth/login', { method: 'POST', body: { password: 'wrong-password' } });
  record('wrong owner password is rejected', wrong.status === 401);

  // 2) configure the virtual demo supplier as Supplier 1 (Gmail/password encrypted at rest)
  const saved = await api('/api/admin/settings', {
    method: 'PUT', token,
    body: {
      supplier1: {
        name: 'Demo Supplier (virtual)', url: `${BASE}/demo-supplier`, enabled: true,
        gmail: 'demo@example.com', password: 'demo1234',
      },
      ai: { provider: 'Gemini', model: 'gemini-2.0-flash', apiKey: '' },
    },
  });
  record('supplier settings saved', saved.status === 200);
  const settingsView = await api('/api/admin/settings', { token });
  record('supplier password is never returned by the API', settingsView.data?.suppliers?.[0]?.password === undefined);

  // 3) website API key
  const keyRes = await api('/api/admin/api-keys', { method: 'POST', token, body: { name: 'E2E website' } });
  const apiKey = keyRes.data?.apiKey;
  record('website API key created', Boolean(apiKey));

  // 4) TEST MODE first: must stop BEFORE Confirm
  const testRun = await api('/api/admin/test-runs', {
    method: 'POST', token,
    body: {
      supplierSlot: 1, game: 'Free Fire', player_id: '512345678',
      package: '100 Diamonds', customer_amount: 100, max_supplier_price: 100,
    },
  });
  const testRunId = testRun.data?.testRun?.id;
  record('test run created', Boolean(testRunId));
  const testFinal = await waitFor(async () => {
    const r = await api(`/api/admin/test-runs/${testRunId}`, { token });
    return r.data?.testRun?.status !== 'Running' ? r : null;
  }, 240000, 'test run to finish');
  record(
    'TEST mode stopped before Confirm',
    String(testFinal.data.testRun.status).includes('before Confirm'),
    `${testFinal.data.testRun.status} | ${testFinal.data.testRun.detail || ''}`
  );
  const testSteps = testFinal.data.steps || [];
  record('TEST mode logged its steps', testSteps.length >= 3, `${testSteps.length} step log lines`);
  const orderCountAfterTest = await api('/api/admin/orders', { token });
  record('TEST mode did not create/change any real order', (orderCountAfterTest.data?.orders || []).length === 0);

  // 5) turn permanent automation ON and send a real (virtual-money) order via the website API
  await api('/api/admin/automation', { method: 'PUT', token, body: { enabled: true } });
  const orderBody = {
    order_id: 'e2e-order-1', game: 'Free Fire', player_id: '512345678',
    package: '100 Diamonds', customer_amount: 100, max_supplier_price: 100,
  };
  const sent = await api('/api/orders', { method: 'POST', apiKey, body: orderBody });
  record('order accepted from website API', sent.status === 201, `HTTP ${sent.status}`);

  const dup = await api('/api/orders', { method: 'POST', apiKey, body: orderBody });
  record('duplicate order_id is cancelled, first order kept',
    dup.data?.duplicate === true && dup.data?.order?.order_id === 'e2e-order-1');

  const completed = await waitFor(async () => {
    const r = await api('/api/admin/orders/e2e-order-1', { token });
    return r.data?.order?.status === 'Completed' ? r.data : null;
  }, 300000, 'order e2e-order-1 to complete');
  record('REAL flow completed on demo supplier (login mid-flow after Buy Now, history checked, Confirm pressed)',
    completed.order.status === 'Completed' && Number(completed.order.supplier_price) === 85,
    `supplier_price=${completed.order.supplier_price}, supplier_used=${completed.order.supplier_used}`);
  const completedLogs = (completed.logs || []).map((l) => l.message).join('\n');
  record('order log shows the purchase steps',
    /Buy Now/.test(completedLogs) && /Confirm/.test(completedLogs),
    `${(completed.logs || []).length} log lines`);

  // Completed can never go back
  const retryCompleted = await api('/api/admin/orders/e2e-order-1/retry', { method: 'POST', token, body: {} });
  record('Completed order can never return to Pending', retryCompleted.status === 409);

  // 6) price-too-high protection: 310 Diamonds costs 260 on the demo site, limit is 10
  const priceOrder = await api('/api/orders', {
    method: 'POST', apiKey,
    body: {
      order_id: 'e2e-price-high', game: 'Free Fire', player_id: '512345678',
      package: '310 Diamonds', customer_amount: 10, max_supplier_price: 10,
    },
  });
  record('price-limit order accepted into queue', priceOrder.status === 201);
  const priceFinal = await waitFor(async () => {
    const r = await api('/api/admin/orders/e2e-price-high', { token });
    return ['Failed', 'Needs Review'].includes(r.data?.order?.status) ? r.data : null;
  }, 300000, 'price-high order to finish');
  record('price above limit is NOT bought and owner is alerted in-app',
    priceFinal.order.status === 'Failed' && /above the allowed/.test(priceFinal.order.fail_reason || ''),
    `${priceFinal.order.status}: ${priceFinal.order.fail_reason}`);

  // 7) same UID, new order_id is a normal new order
  const sameUid = await api('/api/orders', {
    method: 'POST', apiKey,
    body: {
      order_id: 'e2e-order-2', game: 'Free Fire', player_id: '512345678',
      package: 'Weekly Membership', customer_amount: 200, max_supplier_price: 200,
    },
  });
  record('new order with the same UID is accepted normally', sameUid.status === 201);
  const secondDone = await waitFor(async () => {
    const r = await api('/api/admin/orders/e2e-order-2', { token });
    return r.data?.order?.status === 'Completed' ? r.data : null;
  }, 300000, 'second order (same UID) to complete — queue kept flowing after the failed order');
  record('queue continued after a failed order and completed the next order',
    secondDone.order.status === 'Completed', `supplier_price=${secondDone.order.supplier_price}`);
} catch (e) {
  exitCode = 1;
  record('E2E aborted', false, e.message);
  console.log('\n--- server log (tail) ---\n' + serverLog.slice(-4000));
} finally {
  child.kill('SIGTERM');
  await sleep(1500);
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  fs.rmSync(tmpData, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nE2E RESULT: ${passed}/${results.length} checks passed`);
process.exit(exitCode === 0 && passed === results.length ? 0 : 1);

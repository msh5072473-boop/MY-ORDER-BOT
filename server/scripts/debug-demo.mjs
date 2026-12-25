// Debug helper: boots a throwaway server, configures the virtual demo
// supplier, runs ONE test-mode run and prints every step the agent took.
// Usage: npm run debug:demo   (add to package.json scripts if desired)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const serverDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-debug-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

const child = spawn('node', ['src/server.js'], {
  cwd: serverDir,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: tmpData, SETUP_CODE: 'DEBUG-SETUP-CODE', ENCRYPTION_KEY: 'debug-key', NODE_ENV: 'test' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on('data', (d) => process.stderr.write(`[server-err] ${d}`));

try {
  for (let i = 0; i < 30; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) break; } catch { /* wait */ }
    await sleep(1000);
  }
  const setup = await api('/api/auth/setup', { method: 'POST', body: { setupCode: 'DEBUG-SETUP-CODE', password: 'DebugOwnerPassword!1' } });
  const token = setup.data.token;
  await api('/api/admin/settings', {
    method: 'PUT', token,
    body: { supplier1: { name: 'Demo Supplier (virtual)', url: `${BASE}/demo-supplier`, enabled: true, gmail: 'demo@example.com', password: 'demo1234' } },
  });
  const run = await api('/api/admin/test-runs', {
    method: 'POST', token,
    body: { supplierSlot: 1, game: 'Free Fire', player_id: '512345678', package: '100 Diamonds', customer_amount: 100, max_supplier_price: 100 },
  });
  const id = run.data.testRun.id;
  console.log('test run id', id);
  for (let i = 0; i < 90; i += 1) {
    const r = await api(`/api/admin/test-runs/${id}`, { token });
    const steps = r.data.steps || [];
    console.log(`--- poll ${i}: status=${r.data.testRun.status} steps=${steps.length}`);
    for (const s of steps.slice(-3)) console.log('   ', s.message);
    if (r.data.testRun.status !== 'Running') {
      console.log('\nFINAL:', r.data.testRun.status, '|', r.data.testRun.detail);
      console.log('\nALL STEPS:\n' + steps.map((s) => `${s.level}: ${s.message}`).join('\n'));
      break;
    }
    await sleep(3000);
  }
} catch (e) {
  console.error('debug failed', e);
} finally {
  child.kill('SIGTERM');
  await sleep(1000);
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  fs.rmSync(tmpData, { recursive: true, force: true });
}

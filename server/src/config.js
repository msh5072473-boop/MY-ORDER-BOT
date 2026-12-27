import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Minimal .env loader (no extra dependency): reads server/.env if present.
function loadDotEnv() {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  rootDir,
  dataDir: process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR.startsWith('.') ? path.join(rootDir, process.env.DATA_DIR) : process.env.DATA_DIR)
    : path.join(rootDir, 'data'),
  setupCode: (process.env.SETUP_CODE || '').trim(),
  encryptionKeyEnv: (process.env.ENCRYPTION_KEY || '').trim(),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  isProduction: process.env.NODE_ENV === 'production',
  // Turso cloud database (optional). When both are set, the SQLite database
  // is an embedded replica that syncs with Turso, so data survives Render
  // restarts/redeploys (Render free disk is ephemeral). When empty, the
  // database is a plain local file (local development).
  tursoUrl: (process.env.TURSO_DATABASE_URL || '').trim(),
  tursoAuthToken: (process.env.TURSO_AUTH_TOKEN || '').trim(),
};

fs.mkdirSync(config.dataDir, { recursive: true });
export const dbPath = path.join(config.dataDir, 'app.db');
export const encryptionKeyPath = path.join(config.dataDir, '.encryption-key');

export function getEncryptionKey() {
  if (config.encryptionKeyEnv) {
    return crypto.createHash('sha256').update(config.encryptionKeyEnv).digest();
  }
  if (fs.existsSync(encryptionKeyPath)) {
    const raw = fs.readFileSync(encryptionKeyPath, 'utf8').trim();
    return crypto.createHash('sha256').update(raw).digest();
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(encryptionKeyPath, generated, { mode: 0o600 });
  return crypto.createHash('sha256').update(generated).digest();
}

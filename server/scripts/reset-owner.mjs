// Owner recovery: reset the login password using the setup code.
// Usage:  npm run reset-owner -- --setup-code YOUR_SETUP_CODE --password NEW_STRONG_PASSWORD
// (Only the person who deployed the server has the setup code and server access.)
import { db } from '../src/db.js';
import { hashPassword, hashSecret } from '../src/crypto.js';
import { config } from '../src/config.js';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
}
const setupCode = arg('setup-code');
const password = arg('password');
if (!setupCode || !password || String(password).length < 10) {
  console.error('Usage: npm run reset-owner -- --setup-code <code> --password <new-password-min-10-chars>');
  process.exit(1);
}
const admin = db.prepare('SELECT * FROM admin_user WHERE id = 1').get();
const expected = admin?.setup_code_hash || (config.setupCode ? hashSecret(config.setupCode) : null);
const given = hashSecret(String(setupCode));
const ok = expected && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
if (!ok) {
  console.error('Setup code is not correct.');
  process.exit(1);
}
if (!admin) {
  db.prepare('INSERT INTO admin_user(id, password_hash) VALUES (1, ?)').run(hashPassword(String(password)));
} else {
  db.prepare("UPDATE admin_user SET password_hash = ?, updated_at = datetime('now') WHERE id = 1").run(hashPassword(String(password)));
}
console.log('Owner password reset successfully. You can now log in with the new password.');
process.exit(0);

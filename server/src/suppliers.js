import { getSetting, getBoolSetting } from './db.js';
import { decryptText } from './crypto.js';

// Supplier 1 & 2 configuration lives in Settings (owner-entered, encrypted
// passwords). Nothing about a specific supplier site is hard-coded here.

export function supplierOrigin(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function getSupplier(slot) {
  const n = slot === 2 ? 2 : 1;
  const url = (getSetting(`supplier${n}_url`) || '').trim();
  return {
    slot: n,
    name: (getSetting(`supplier${n}_name`) || '').trim() || `Supplier ${n}`,
    url,
    origin: supplierOrigin(url),
    enabled: getBoolSetting(`supplier${n}_enabled`, false),
    gmail: (getSetting(`supplier${n}_gmail`) || '').trim(),
    // Decrypted ONLY in server memory at purchase time; never sent to any UI.
    password: decryptText(getSetting(`supplier${n}_password_enc`)) || '',
    hasPassword: Boolean(getSetting(`supplier${n}_password_enc`)),
  };
}

export function getEnabledSuppliers() {
  return [getSupplier(1), getSupplier(2)]
    .filter((s) => s.enabled && s.origin);
}

export function supplierPublicView(s) {
  return {
    slot: s.slot, name: s.name, url: s.url, origin: s.origin,
    enabled: s.enabled, gmail: s.gmail,
    hasPassword: Boolean(s.hasPassword ?? s.password),
  };
}

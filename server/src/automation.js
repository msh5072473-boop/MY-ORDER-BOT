import { chromium } from 'playwright';
import { packageMatches, normalizePackage, parsePrice, normalizeGameMatch } from './packageMatch.js';
import { askAiForAction, getAiConfig } from './ai.js';

// ---------------------------------------------------------------------------
// Generic supplier-site purchase agent.
//
// Works on any top-up style supplier site that is configured in Settings:
//   1. opens the supplier site (falls back to supplier 2 by the queue layer)
//   2. logs in with the owner's Gmail/password ONLY on the exact configured
//      origin (never types credentials into a different domain)
//   3. selects the order's game
//   4. enters the order's player UID (a fresh value for every order)
//   5. selects the order's package (type + quantity must match exactly)
//   6. verifies the price: buys only when price <= customer_amount AND
//      price <= max_supplier_price, otherwise stops and reports price_too_high
//   7. clicks Buy Now and then Confirm (in test mode it stops before Confirm)
//   8. reports success only when the site actually shows a success state
//
// Deterministic DOM rules run first. The AI (Gemini by default) is consulted
// only when the rules cannot find the next step, and every AI suggestion is
// re-validated here before anything is clicked or typed.
// ---------------------------------------------------------------------------

const BUY_RE = /\b(buy now|buy|order now|purchase now|checkout|continue to payment)\b/i;
const CONFIRM_RE = /\b(confirm|pay now|pay|place order|submit order|complete order|payment)\b/i;
const LOGIN_BTN_RE = /\b(log ?in|sign ?in|submit|continue|proceed)\b/i;
const SUCCESS_RE = /(payment successful|order placed|order completed|purchase successful|top-?up successful|order confirmed|thank you for your (order|purchase)|successfully purchased)/i;
const BLOCKED_RE = /(enter (the )?(otp|verification code|code sent)|one-?time password|\botp\b|verification code|are you a human|i am not a robot|i'm not a robot|captcha|two-?factor|\b2fa\b|security verification)/i;
const UID_HINT_RE = /(player|uid|user ?id|game ?id|character|account ?id|ff id|in-?game)/i;
const EXCLUDE_INPUT_RE = /(coupon|promo|voucher code|search|find|email|password|phone|mobile|name)/i;

let browserPromise = null;

async function getBrowser() {
  if (browserPromise) {
    try {
      const b = await browserPromise;
      if (b.isConnected()) return b;
    } catch { /* relaunch below */ }
    browserPromise = null;
  }
  browserPromise = chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  return browserPromise;
}

export async function shutdownBrowser() {
  if (browserPromise) {
    try { await (await browserPromise).close(); } catch { /* ignore */ }
    browserPromise = null;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function originOf(urlStr) {
  try { return new URL(urlStr).origin; } catch { return null; }
}

// Remove price fragments so "৳85 100 Diamonds" is judged by its package words.
function stripPrices(text) {
  return String(text || '')
    .replace(/(?:৳|tk|bdt|usd|\$|rs\.?)\s*\d+(?:\.\d{1,2})?/gi, ' ')
    .replace(/\d+(?:\.\d{1,2})?\s*(?:৳|tk|bdt|usd|\$|rs\.?)/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

export function candidateMatchesPackage(requested, candidateText) {
  if (!candidateText) return false;
  const variants = new Set([String(candidateText), stripPrices(candidateText)]);
  for (const line of String(candidateText).split(/[\n|•·]/)) {
    variants.add(line.trim());
    variants.add(stripPrices(line));
  }
  for (const v of variants) {
    if (v && packageMatches(requested, v)) return true;
  }
  // Digit-set fallback: after price removal, the requested quantity is present
  // and the canonical token sets are identical.
  const req = normalizePackage(requested);
  if (req.quantity === null) return false;
  for (const v of variants) {
    const cand = normalizePackage(v);
    const numbers = (String(v).replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || []).map(Number);
    if (cand.tokens.length === req.tokens.length
      && req.tokens.every((t) => cand.tokens.includes(t))
      && numbers.length === 1 && numbers[0] === req.quantity) return true;
  }
  return false;
}

async function takeSnapshot(page) {
  return page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const st = window.getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0;
    };
    const selectedHint = (el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      return /(^|[-_\s])(active|selected|chosen|checked|current)([-_\s]|$)/i.test(cls)
        || el.getAttribute('aria-selected') === 'true'
        || el.getAttribute('aria-checked') === 'true'
        || el.getAttribute('data-selected') === 'true'
        || (el.checked === true);
    };
    const selector = 'button, a, input, select, textarea, [role="button"], [role="option"], [role="radio"], [onclick]';
    const pointerSel = [];
    const all = Array.from(document.querySelectorAll(selector));
    for (const el of document.querySelectorAll('div, li, span, label, article, section')) {
      try {
        if (window.getComputedStyle(el).cursor === 'pointer') pointerSel.push(el);
      } catch { /* ignore */ }
    }
    try { document.querySelectorAll('[data-auto-ref]').forEach((e) => e.removeAttribute('data-auto-ref')); } catch { /* ignore */ }
    const seen = new Set();
    const candidates = [];
    for (const el of [...all, ...pointerSel]) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      if (el.disabled) continue;
      const tag = el.tagName.toLowerCase();
      let text = clean(el.innerText || el.textContent || '');
      if (tag === 'input' || tag === 'textarea') {
        text = clean(el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.name || el.id || '');
      }
      if (tag === 'select') {
        text = clean(Array.from(el.options || []).map((o) => o.textContent).join(' | '));
      }
      if (!text && tag !== 'input') text = clean(el.getAttribute('alt') || el.getAttribute('aria-label') || el.value || '');
      if (text.length > 240) text = text.slice(0, 240);
      // Card text: nearest ancestor (max 3 levels) that looks like a product card.
      let cardText = text;
      let node = el;
      for (let i = 0; i < 3 && node && node.parentElement; i += 1) {
        node = node.parentElement;
        const t = clean(node.innerText || '');
        // Only accept an ancestor as "the card" when it still describes ONE
        // item (at most one price). A whole grid/section ancestor would mix
        // every package's price into this candidate and corrupt matching.
        const priceCount = (t.match(/(?:৳|tk|bdt|usd|\$)\s*\d/gi) || []).length;
        if (t && t.length <= 200 && t.length > cardText.length && priceCount <= 1) cardText = t;
        if (node.tagName === 'BUTTON' || node.tagName === 'A') break;
      }
      candidates.push({
        tag,
        type: (el.getAttribute('type') || '').toLowerCase(),
        text,
        cardText,
        placeholder: clean(el.getAttribute('placeholder') || ''),
        name: clean(el.name || el.id || ''),
        inputValue: tag === 'input' && el.type !== 'password' ? String(el.value || '') : '',
        selected: selectedHint(el),

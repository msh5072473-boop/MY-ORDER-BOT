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
    .replace(/(?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?)\s*\d+(?:\.\d{1,2})?/gi, ' ')
    .replace(/\d+(?:\.\d{1,2})?\s*(?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?)/gi, ' ')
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
    const hasCheckedControl = (host) => {
      try {
        return Boolean(host && host.querySelector
          && host.querySelector('input[type="radio"]:checked, input[type="checkbox"]:checked'));
      } catch { return false; }
    };
    const selectedHint = (el) => {
      let node = el;
      for (let i = 0; i < 3 && node; i += 1) {
        // For ancestors, only trust the hint when the ancestor still looks
        // like ONE product card (short text), never a whole grid section.
        if (i > 0 && clean(node.innerText || '').length > 200) break;
        const cls = typeof node.className === 'string' ? node.className : '';
        if (/(^|[-_\s])(active|selected|chosen|checked|current)([-_\s]|$)/i.test(cls)
          || node.getAttribute('aria-selected') === 'true'
          || node.getAttribute('aria-checked') === 'true'
          || node.getAttribute('data-selected') === 'true'
          || node.getAttribute('data-active') === 'true'
          || node.getAttribute('data-state') === 'selected'
          || node.getAttribute('data-state') === 'active'
          || hasCheckedControl(node)) return true;
        // Element inside a <label> whose radio/checkbox is checked (a very
        // common card pattern: a hidden radio inside the label carries the
        // real selection state while the visible card only changes colour).
        // Only trust it while the label still describes ONE card.
        const lbl = node.closest ? node.closest('label') : null;
        if (lbl && clean(lbl.innerText || '').length <= 200 && hasCheckedControl(lbl)) return true;
        node = node.parentElement;
      }
      return el.checked === true;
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
        selectedText: tag === 'select' ? clean((el.options && el.options[el.selectedIndex] ? el.options[el.selectedIndex].textContent : '') || '') : '',
        options: tag === 'select' ? Array.from(el.options || []).slice(0, 60).map((o) => clean(o.textContent || '')) : [],
        href: el.href ? (() => { try { return new URL(el.href).origin; } catch { return ''; } })() : '',
        ref: candidates.length + 1,
      });
      // Tag the live element with the same ref the snapshot reports, so the
      // Node side can click/fill exactly this element while it is unchanged.
      try { el.setAttribute('data-auto-ref', String(candidates.length)); } catch { /* ignore */ }
      if (candidates.length >= 400) break;
    }
    // Preserve line breaks: downstream logic reads labelled lines such as
    // "Total: ৳85", and collapsing everything into one line would mix prices.
    const bodyText = String(document.body ? document.body.innerText : '')
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim()
      .slice(0, 12000);
    const hasCaptchaWidget = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha'));
    return {
      url: location.href,
      title: document.title || '',
      text: bodyText,
      hasCaptchaWidget,
      elements: candidates,
    };
  }).catch(() => ({ url: page.url(), title: '', text: '', hasCaptchaWidget: false, elements: [] }));
}

async function clickRef(page, ref) {
  // Prefer a REAL mouse click (trusted pointer/mouse events): some supplier
  // sites only react to those, and ignore programmatic el.click() calls.
  // But first verify the element centre really hits THIS element (or another
  // part of the same control, e.g. the same <label>). Some layouts overlap
  // the card centre with an unrelated element (product image, sticky bar):
  // a blind real click would hit the wrong thing, and Playwright's own
  // click just times out waiting for the hit target. When the centre is
  // genuinely intercepted, skip straight to the DOM click below.
  let intercepted = false;
  try {
    const probe = await page.evaluate((r) => {
      const el = document.querySelector(`[data-auto-ref="${r}"]`);
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) return null;
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      const hit = document.elementFromPoint(x, y);
      const sameLabel = (a, c) => {
        const la = a && a.closest ? a.closest('label') : null;
        const lc = c && c.closest ? c.closest('label') : null;
        return Boolean(la && lc && la === lc);
      };
      const ok = hit === el || el.contains(hit) || (hit && hit.contains(el)) || sameLabel(el, hit);
      return { x, y, ok };
    }, ref).catch(() => null);
    if (probe && probe.ok) {
      await sleep(150);
      await page.mouse.click(probe.x, probe.y);
      return true;
    }
    if (probe && !probe.ok) intercepted = true;
  } catch { /* fall through */ }
  if (!intercepted) {
    // No usable centre point (e.g. a clipped/hidden control): let
    // Playwright try its own actionable click before the DOM fallback.
    try {
      await page.locator(`[data-auto-ref="${ref}"]`).first().click({ timeout: 3000 });
      return true;
    } catch { /* fall through to DOM click */ }
  }
  // DOM click: bubbles through card/label handlers and activates
  // label-associated radios even when an unrelated element visually
  // overlaps the card centre (proven pattern on real shop templates).
  const ok = await page.evaluate((r) => {
    const el = document.querySelector(`[data-auto-ref="${r}"]`);
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  }, ref).catch(() => false);
  return ok;
}

async function fillRef(page, ref, value) {
  try {
    await page.locator(`[data-auto-ref="${ref}"]`).first().fill(String(value), { timeout: 4000 });
    return true;
  } catch { /* fall through to DOM fill */ }
  return page.evaluate(([r, v]) => {
    const el = document.querySelector(`[data-auto-ref="${r}"]`);
    if (!el) return false;
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, [ref, String(value)]).catch(() => false);
}

// For a native <select> variant dropdown: pick the option whose text
// exactly matches the requested package (same strict matching as cards).
async function selectMatchingOption(page, ref, requested) {
  const options = await page.evaluate((r) => {
    const el = document.querySelector(`[data-auto-ref="${r}"]`);
    if (!el || el.tagName !== 'SELECT') return null;
    return Array.from(el.options || []).map((o) => ({
      value: o.value,
      text: String(o.textContent || '').trim(),
    }));
  }, ref).catch(() => null);
  if (!options) return false;
  const match = options.find((o) => candidateMatchesPackage(requested, o.text));
  if (!match) return false;
  return page.evaluate(([r, v]) => {
    const el = document.querySelector(`[data-auto-ref="${r}"]`);
    if (!el) return false;
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return String(el.value) === String(v);
  }, [ref, match.value]).catch(() => false);
}

function isClickable(el) {
  return ['button', 'a'].includes(el.tag) || el.type === 'button' || el.type === 'submit'
    || el.tag === 'input' && ['button', 'submit', 'radio'].includes(el.type);
}

function findElements(snapshot, predicate) {
  return snapshot.elements.filter(predicate);
}

function detectLogin(snapshot) {
  const passwordInput = snapshot.elements.find((e) => e.tag === 'input' && e.type === 'password');
  if (passwordInput) return passwordInput;
  return null;
}

function detectBlocked(snapshot) {
  if (snapshot.hasCaptchaWidget) return 'CAPTCHA / human verification widget is shown';
  const codeInput = snapshot.elements.find((e) =>
    e.tag === 'input' && /(one-time-code|otp|verification|code)/i.test(`${e.name} ${e.placeholder}`) && e.type !== 'password');
  if (BLOCKED_RE.test(snapshot.text) && codeInput) return 'OTP / verification code is required';
  if (BLOCKED_RE.test(snapshot.text) && /\b(otp|verification code|captcha)\b/i.test(snapshot.text.slice(0, 4000))) {
    // Text strongly indicates a verification wall.
    if (/(enter|input|type)[^.]{0,40}(otp|verification code)/i.test(snapshot.text)) return 'OTP / verification code is required';
    if (/captcha/i.test(snapshot.text)) return 'CAPTCHA is shown';
  }
  return null;
}

function extractSuccessRef(text) {
  const m = String(text).match(/(?:order\s*(?:id|no\.?|number)|transaction\s*id|reference|txn\.?[:#]?|order\s*#)[:\s#]*([A-Za-z0-9_-]{4,40})/i);
  return m ? m[1] : null;
}

function findGameState(snapshot, order) {
  const gameEls = snapshot.elements.filter((e) =>
    normalizeGameMatch(order.game, e.text || e.cardText)
    && (e.text || '').length <= 80
    && (isClickable(e) || e.tag === 'select'));
  const selected = gameEls.find((e) => e.selected);
  return { gameEls, selected: Boolean(selected) };
}

function findUidInput(snapshot) {
  const inputs = snapshot.elements.filter((e) => e.tag === 'input' && !['hidden', 'password', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(e.type));
  const hinted = inputs.filter((e) =>
    !EXCLUDE_INPUT_RE.test(`${e.placeholder} ${e.name} ${e.text}`)
    && !/search/i.test(`${e.placeholder} ${e.name}`)
    && (UID_HINT_RE.test(`${e.placeholder} ${e.name} ${e.text}`) || ['number', 'tel', 'text', ''].includes(e.type)));
  if (hinted.length === 0) return null;
  hinted.sort((a, b) => {
    const ah = UID_HINT_RE.test(`${a.placeholder} ${a.name}`) ? 0 : 1;
    const bh = UID_HINT_RE.test(`${b.placeholder} ${b.name}`) ? 0 : 1;
    return ah - bh;
  });
  // If there is exactly one plausible input, use it. If several, prefer hinted.
  return hinted[0];
}

function findPackageCandidates(snapshot, order) {
  return snapshot.elements.filter((e) => {
    // A native <select> matches when ANY single option exactly matches the
    // requested package (its snapshot text is all options joined together,
    // which would never match as a whole).
    if (e.tag === 'select') {
      return Array.isArray(e.options)
        && e.options.some((o) => candidateMatchesPackage(order.package_name, o));
    }
    return (isClickable(e) || e.type === 'radio'
      || ((e.tag === 'li' || e.tag === 'div' || e.tag === 'span' || e.tag === 'label')
        && (e.text || '').length <= 80))
    && (candidateMatchesPackage(order.package_name, e.cardText || e.text)
      || candidateMatchesPackage(order.package_name, e.text));
  });
}

function selectedPackageInfo(snapshot, order) {
  const cands = findPackageCandidates(snapshot, order);
  const selected = cands.find((e) => e.selected
    || (e.tag === 'select' && e.selectedText && candidateMatchesPackage(order.package_name, e.selectedText)));
  // Summary total ("Total: ৳85") is the amount that will actually be charged.
  // Anchor the search at the label itself so unrelated amounts elsewhere on
  // the page (e.g. an account balance in the header) are never taken as the price.
  let summaryPrice = null;
  const totalMatch = String(snapshot.text).match(/(?:total|subtotal|amount\s*to\s*pay|payable|grand\s*total|মোট|সর্বমোট)\D{0,24}((?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?)\s*\d+(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?))/i);
  if (totalMatch) {
    const p = parsePrice(totalMatch[0]);
    if (p !== null) summaryPrice = p;
  }
  const cardPrice = selected ? parsePrice(selected.cardText || selected.text) : null;
  const price = summaryPrice !== null && summaryPrice > 0 ? summaryPrice : cardPrice;
  // The package counts as selected via the summary only when a summary-style
  // line (Total/Selected/Cart/…) itself names this package — the shop grid
  // merely listing it does not count.
  // Many shop templates render the summary label and its value on SEPARATE
  // lines ("Selected" / "100 + 5 Golds" / "Subtotal" / "BDT. 104"), so a
  // keyword line's value is the NEXT line — not the same line. Build
  // label+value segments generically instead of assuming a one-line
  // summary. This works for every game/package/site layout, no hardcoding.
  const summaryHasPackage = (() => {
    const req = normalizePackage(order.package_name);
    if (req.tokens.length === 0) return false;
    const lines = String(snapshot.text).split(/\n|·|•/).map((l) => l.trim()).filter(Boolean);
    const valueLabelRe = /(selected|selection|chosen|total|subtotal|payable|amount to pay|grand total|মোট|সর্বমোট)/i;
    const anyLabelRe = /(total|subtotal|selected|selection|chosen|your order|cart|summary|মোট|সর্বমোট)/i;
    for (let i = 0; i < lines.length; i += 1) {
      // Same-line labelled value, e.g. "Selected: 100 + 5 Golds" — exact
      // package match on the label line itself is always safe to trust.
      if (anyLabelRe.test(lines[i]) && candidateMatchesPackage(order.package_name, lines[i])) return true;
      if (!valueLabelRe.test(lines[i])) continue;
      const valueLine = lines[i + 1] || '';
      // Value on the next line exactly names the requested package.
      if (valueLine && candidateMatchesPackage(order.package_name, valueLine)) return true;
      // Label+value segment: the quantity must match exactly (so a
      // different Gold/Diamond amount can never pass) and every requested
      // type token must be present. Extra label words are allowed.
      const segment = [lines[i], valueLine, lines[i + 2] || ''].join(' ');
      const segNorm = normalizePackage(stripPrices(segment));
      const qtyOk = req.quantity === null || segNorm.quantity === req.quantity;
      if (qtyOk && req.tokens.every((t) => segNorm.tokens.includes(t))) return true;
    }
    return false;
  })();
  return {
    candidates: cands,
    selectedElement: selected || null,
    isSelected: Boolean(selected) || (summaryHasPackage && summaryPrice !== null && summaryPrice > 0),
    price,
  };
}

function findButton(snapshot, re, excludeRe = null) {
  return snapshot.elements.find((e) => {
    const label = `${e.text} ${e.name}`.trim();
    if (!re.test(label)) return false;
    if (excludeRe && excludeRe.test(label)) return false;
    return isClickable(e) || e.tag === 'button' || e.tag === 'a';
  }) || null;
}

// ---------------------------------------------------------------------------
// One purchase attempt on one supplier. Returns a structured outcome; it
// never throws (errors become an outcome the queue layer can act on).
// ---------------------------------------------------------------------------
export async function runSupplierAttempt({ order, supplier, mode = 'real', log }) {
  const say = (msg, level = 'info') => { try { log(`[${supplier.name}] ${msg}`, level); } catch { /* ignore */ } };
  const deadline = Date.now() + 4 * 60 * 1000;
  let browser = null;
  let context = null;
  let page = null;
  let lastOutcome = { outcome: 'stuck', detail: '' };
  let buyClickedAt = null;
  let buyClicks = 0;
  let lastVerifiedPrice = null;
  let loginCount = 0;
  let historyCheckedAfterBuy = false;
  let reachedStep = 'open_supplier';

  const finish = (outcome, detail, extra = {}) => {
    lastOutcome = { outcome, detail: detail || '', step: reachedStep, ...extra };
    return lastOutcome;
  };

  try {
    say(`Opening supplier site (${mode === 'test' ? 'TEST mode' : 'real purchase mode'})...`);
    browser = await getBrowser();
    context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: 'en-US',
    });
    page = await context.newPage();
    page.setDefaultTimeout(20000);

    try {
      await page.goto(supplier.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      say(`Supplier site could not be opened: ${e.message}`, 'warn');
      return finish('supplier_unusable', `Site did not open: ${e.message}`);
    }
    await sleep(1200);

    const seenSignatures = new Map();
    let aiTriedForSignature = null;
    let variantOpenTried = false;
    const packageClickAttempts = new Map();

    for (let step = 0; step < 45; step += 1) {
      if (Date.now() > deadline) {
        say('Attempt timed out; moving on so the queue keeps flowing.', 'warn');
        return finish(buyClickedAt ? 'needs_review' : 'stuck', 'Attempt timed out before completion');
      }
      let snapshot = await takeSnapshot(page);
      const signature = `${snapshot.url}|${snapshot.elements.map((e) => e.ref + ':' + (e.text || '')).join(',').slice(0, 600)}`;

      // --- success? ---
      if (SUCCESS_RE.test(snapshot.text) || /success|complete|thankyou|thank-you/i.test(snapshot.url)) {
        const ref = extractSuccessRef(snapshot.text);
        say(`Supplier shows a successful purchase${ref ? ` (ref ${ref})` : ''}.`);
        const successPrice = lastVerifiedPrice ?? selectedPackageInfo(snapshot, order).price;
        if (mode === 'test') return finish('real_purchase_in_test', 'Buy Now itself completed the purchase on this site.', { supplierOrderRef: ref, price: successPrice });
        return finish('completed', 'Purchase successful on supplier site.', { supplierOrderRef: ref, price: successPrice });
      }

      // --- OTP / CAPTCHA wall? ---
      const blocked = detectBlocked(snapshot);
      if (blocked) {
        say(`${blocked}. Stopping so the owner can handle it.`, 'warn');
        return finish('needs_review', blocked);
      }

      // --- login wall? (checked on EVERY step: start, after Buy, anywhere) ---
      const passwordInput = detectLogin(snapshot);
      if (passwordInput) {
        if (originOf(snapshot.url) !== supplier.origin) {
          say('A login form appeared on a DIFFERENT domain than the configured supplier. Refusing to enter credentials there.', 'error');
          return finish('needs_review', 'Login form appeared on an unexpected domain; credentials were not entered.');
        }
        if (loginCount >= 3) {
          return finish('needs_review', 'Login was requested repeatedly and did not complete.');
        }
        if (!supplier.gmail || !supplier.password) {
          say('Supplier login is required but Gmail/password are not set in Settings.', 'warn');
          return finish('needs_review', 'Supplier login required, but credentials are not configured in Settings.');
        }
        // If we already clicked Buy Now before this login appeared, check the
        // purchase history BEFORE buying again (avoid a double purchase).
        if (buyClickedAt && !historyCheckedAfterBuy) {
          say('Login appeared after Buy Now. Checking purchase history before doing anything else...');
          const hist = await checkHistory(page, order, supplier, buyClickedAt, say);
          if (hist === 'purchased') {
            if (mode === 'test') return finish('real_purchase_in_test', 'History shows the purchase already went through.', { price: lastVerifiedPrice });
            return finish('completed', 'Purchase found in supplier history after login.', { price: lastVerifiedPrice });
          }
          if (hist === 'ambiguous') {
            say('History is ambiguous. Will NOT buy again.', 'error');
            return finish('needs_review', 'Login appeared after Buy Now and history could not prove whether the purchase happened. Not buying twice.');
          }
          historyCheckedAfterBuy = true;
          say('History shows no such purchase yet. Continuing safely.');
          await page.goto(supplier.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await sleep(1000);
          continue;
        }
        say('Login form detected on the correct supplier domain. Logging in with the configured account...');
        reachedStep = 'login';
        const did = await performLogin(page, snapshot, supplier, passwordInput);
        loginCount += 1;
        if (!did) return finish('needs_review', 'Supplier login failed with the configured credentials.');
        await sleep(1500);
        // After login the site may have reset selections: the loop simply
        // re-evaluates and re-selects game / UID / package as needed.
        continue;
      }

      const gameState = findGameState(snapshot, order);
      const uidInput = findUidInput(snapshot);
      const uidFilled = Boolean(uidInput && String(uidInput.inputValue).trim() === String(order.player_id).trim());
      const pkg = selectedPackageInfo(snapshot, order);
      if (pkg.price !== null && pkg.price !== undefined) lastVerifiedPrice = pkg.price;
      const hasGameCandidates = gameState.gameEls.length > 0;
      const gameDone = gameState.selected || !hasGameCandidates;
      const packageDone = pkg.isSelected;
      const price = pkg.price;
      // Only positive limits count: a missing/null max price must never
      // silently become a limit of 0 (Number(null) === 0).
      const limits = [Number(order.customer_amount), Number(order.max_supplier_price)].filter((n) => Number.isFinite(n) && n > 0);
      const priceLimit = limits.length ? Math.min(...limits) : null;

      const confirmBtn = findButton(snapshot, CONFIRM_RE, /buy/i);
      const buyBtn = findButton(snapshot, BUY_RE, CONFIRM_RE) || findButton(snapshot, BUY_RE);

      // --- final confirm step ---
      if (confirmBtn && packageDone && uidFilled) {
        reachedStep = 'confirm';
        if (price === null) {
          say('A Confirm button is shown but the price could not be verified. Not confirming.', 'error');
          return finish('needs_review', 'Final price could not be verified before Confirm; nothing was bought.');
        }
        if (priceLimit !== null && price > priceLimit) {
          say(`Price ${price} is above the allowed limit ${priceLimit}. Not confirming.`, 'warn');
          return finish('price_too_high', `Supplier price ${price} is above the allowed maximum ${priceLimit}.`, { price });
        }
        if (mode === 'test') {
          say(`TEST mode: reached Confirm with an exactly matching package at price ${price}. Stopping BEFORE Confirm, as required.`, 'success');
          return finish('stopped_before_confirm', `Reached the final Confirm step (price ${price}). TEST mode stopped here without confirming.`, { price });
        }
        say(`Clicking Confirm (verified price ${price}).`);
        await clickRef(page, confirmBtn.ref);
        buyClickedAt = Date.now();
        await settle(page);
        continue;
      }

      // --- Buy Now step (price is verified BEFORE clicking) ---
      if (buyBtn && packageDone && uidFilled && gameDone) {
        reachedStep = 'buy_now';
        if (buyClickedAt && !historyCheckedAfterBuy) {
          // We clicked Buy before and saw neither success nor confirm:
          // check history first so we never double-buy.
          say('Buy Now was already clicked once without a clear result. Checking history before any further click...');
          const hist = await checkHistory(page, order, supplier, buyClickedAt, say);
          if (hist === 'purchased') {
            if (mode === 'test') return finish('real_purchase_in_test', 'History shows the purchase already went through.', { price });
            return finish('completed', 'Purchase found in supplier history.', { price });
          }
          if (hist === 'ambiguous') return finish('needs_review', 'Could not prove from history whether the first Buy Now purchased. Not buying again.', { price });
          historyCheckedAfterBuy = true;
        }
        if (price === null) {
          say('Buy Now is visible but the exact price cannot be verified yet. Trying the AI reader...');
          const aiPrice = await tryReadPriceWithAi(page, snapshot, order, say);
          if (aiPrice === null) {
            say('Price still unverified. Refusing to buy blind.', 'error');
            return finish('needs_review', 'Supplier price could not be verified, so nothing was bought.', {});
          }
          if (priceLimit !== null && aiPrice > priceLimit) {
            return finish('price_too_high', `Supplier price ${aiPrice} is above the allowed maximum ${priceLimit}.`, { price: aiPrice });
          }
        } else if (priceLimit !== null && price > priceLimit) {
          say(`Verified supplier price ${price} is above the allowed limit ${priceLimit}. Not buying; owner will be notified.`, 'warn');
          return finish('price_too_high', `Supplier price ${price} is above the allowed maximum ${priceLimit}.`, { price });
        }
        if (buyClicks >= 2) {
          return finish(buyClickedAt ? 'needs_review' : 'stuck', 'Buy Now was clicked repeatedly without a clear supplier result.');
        }
        say(`Clicking Buy Now with verified price ${price ?? '(AI-verified)'}...`);
        await clickRef(page, buyBtn.ref);
        buyClickedAt = Date.now();
        buyClicks += 1;
        await settle(page);
        continue;
      }

      // --- game selection (select element first) ---
      const gameSelect = snapshot.elements.find((e) => e.tag === 'select' && normalizeGameMatch(order.game, e.text));
      if (gameSelect && !gameState.selected) {
        reachedStep = 'select_game';
        say(`Selecting game "${order.game}"...`);
        const done = await selectByText(page, gameSelect.ref, order.game);
        if (done) { await settle(page); continue; }
      }
      if (!gameDone && gameState.gameEls.length) {
        reachedStep = 'select_game';
        say(`Selecting game "${order.game}"...`);
        const target = gameState.gameEls[0];
        if (await clickRef(page, target.ref)) { await settle(page); continue; }
      }

      // --- UID entry (fresh value for every order) ---
      if (!uidFilled && uidInput) {
        reachedStep = 'enter_uid';
        say(`Entering player UID for this order...`);
        if (await fillRef(page, uidInput.ref, order.player_id)) { await sleep(600); continue; }
      }

      // --- package selection ---
      if (!packageDone) {
        // Anti-loop guard: never click the same matching candidate more than
        // twice. If clicking it does not register as "selected", move on to
        // the next candidate (and eventually to the AI / stop) instead of
        // clicking it dozens of times until the step limit.
        // Include the card text in the key: radio options on many sites
        // all share the same short text (their group name, e.g. "variant")
        // while belonging to DIFFERENT cards — they must not share one
        // click-attempt counter.
        const candKey = (c) => `${c.tag}|${String(c.text || '').trim().slice(0, 80)}|${String(c.cardText || '').trim().slice(0, 80)}`;
        const freshCands = pkg.candidates.filter((c) => (packageClickAttempts.get(candKey(c)) || 0) < 2);
        if (freshCands.length) {
          reachedStep = 'select_package';
          // Prefer the cheapest matching card when duplicates exist.
          const priced = freshCands.map((c) => ({ c, p: parsePrice(c.cardText || c.text) }));
          priced.sort((a, b) => {
            if (a.p === null && b.p === null) return 0;
            if (a.p === null) return 1;
            if (b.p === null) return -1;
            return a.p - b.p;
          });
          const target = priced[0].c;
          packageClickAttempts.set(candKey(target), (packageClickAttempts.get(candKey(target)) || 0) + 1);
          say(`Selecting package "${order.package_name}"...`);
          if (target.tag === 'select') {
            if (await selectMatchingOption(page, target.ref, order.package_name)) { await settle(page); continue; }
          } else if (await clickRef(page, target.ref)) { await settle(page); continue; }
          if (await fillRef(page, target.ref, '').catch(() => false)) { /* radio handled by click usually */ }
          await settle(page);
          continue;
        } else if (!variantOpenTried && snapshot.elements.some((e) => /\bvariant\b/i.test(e.text || ''))) {
          // Some supplier shops hide packages behind a "Variant" selector:
          // open it once (deterministically), then the loop can pick the
          // exact option that appears, without needing an AI call.
          const variantEl = snapshot.elements.find((e) =>
            // A radio/checkbox whose group is named e.g. "variant" IS a
            // package option itself, not a selector opener — clicking it
            // here could select an arbitrary package. Never treat it as
            // the variant selector.
            e.type !== 'radio' && e.type !== 'checkbox'
            && /\bvariant\b/i.test(e.text || '')
            && (e.text || '').length <= 80
            && (isClickable(e) || ['select', 'li', 'div', 'span', 'label'].includes(e.tag)));
          if (variantEl) {
            variantOpenTried = true;
            reachedStep = 'select_package';
            if (variantEl.tag === 'select') {
              say(`Selecting package "${order.package_name}" from the variant list...`);
              if (await selectMatchingOption(page, variantEl.ref, order.package_name)) { await settle(page); continue; }
            } else {
              say('Opening the package variant selector...');
              if (await clickRef(page, variantEl.ref)) { await settle(page); continue; }
            }
          }
        } else if (buyBtn || snapshot.elements.some((e) => /\bdiamond|membership|pass\b|\bgold\b/i.test(e.text))) {
          // Page looks like a shop page but no exact package card is present.
          // Give the AI ONE validated chance per page state (guarded by
          // signature, so a failing/rate-limited AI is not hammered in a loop).
          if (aiTriedForSignature !== signature) {
            aiTriedForSignature = signature;
            const aiActed = await tryAiStep(page, snapshot, order, supplier, say, { packageDone, uidFilled, priceVerified: false });
            if (aiActed === 'acted') continue;
            if (aiActed === 'not_found') {
              say(`Package "${order.package_name}" was not found on this supplier for this game.`, 'warn');
              return finish('package_not_found', `Exact package "${order.package_name}" not found (type and quantity must both match).`, {});
            }
          }
        }
      }

      // --- nothing deterministic matched: one validated AI step per state ---
      const repeatCount = (seenSignatures.get(signature) || 0) + 1;
      seenSignatures.set(signature, repeatCount);
      if (repeatCount < 3) {
        // Give the page a moment (some sites reveal controls after a short delay),
        // then re-snapshot once before involving the AI.
        await sleep(700);
        continue;
      }
      if (aiTriedForSignature !== signature) {
        aiTriedForSignature = signature;
        const aiResult = await tryAiStep(page, snapshot, order, supplier, say, { packageDone, uidFilled, priceVerified: price !== null });
        if (aiResult === 'acted') continue;
        if (aiResult === 'blocked') return finish('needs_review', 'Supplier page requires OTP / verification; owner action needed.');
        if (aiResult === 'not_found') return finish('package_not_found', 'The requested package/game could not be found on this supplier.', {});
      }
      say('No safe next step could be found on this supplier page. Stopping this supplier attempt.', 'warn');
      return finish(buyClickedAt ? 'needs_review' : 'stuck', buyClickedAt
        ? 'The purchase state is unclear after Buy Now; owner review required (nothing will be bought twice).'
        : 'The agent could not find a safe next step on this supplier site.', {});
    }

    return finish(buyClickedAt ? 'needs_review' : 'stuck', 'Step limit reached without a confirmed purchase.');
  } catch (e) {
    say(`Automation error: ${e.message}`, 'error');
    return finish(buyClickedAt ? 'needs_review' : 'stuck', `Automation error: ${e.message}`);
  } finally {
    try { if (context) await context.close(); } catch { /* ignore */ }
  }
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  await sleep(700);
}

async function performLogin(page, snapshot, supplier, passwordInput) {
  const inputs = snapshot.elements.filter((e) => e.tag === 'input' && e.type !== 'password');
  const emailInput = inputs.find((e) => e.type === 'email')
    || inputs.find((e) => /(email|user|gmail|login|phone|mobile)/i.test(`${e.placeholder} ${e.name} ${e.text}`))
    || inputs[0];
  if (!emailInput) return false;
  await fillRef(page, emailInput.ref, supplier.gmail);
  await sleep(300);
  await fillRef(page, passwordInput.ref, supplier.password);
  await sleep(300);
  // Prefer the submit button that comes AFTER the password field in the form.
  // (A "Login" button earlier in the page usually only OPENS the login form;
  // pressing that one would never submit the credentials.)
  const loginButtons = snapshot.elements.filter((e) => LOGIN_BTN_RE.test(e.text) && (isClickable(e) || e.tag === 'button'));
  const btn = loginButtons.find((e) => e.ref > passwordInput.ref)
    || loginButtons.find((e) => e.type === 'submit')
    || loginButtons[loginButtons.length - 1];
  if (btn) await clickRef(page, btn.ref);
  else await page.keyboard.press('Enter');
  await settle(page);
  return true;
}

async function selectByText(page, ref, wanted) {
  try {
    const loc = page.locator(`[data-auto-ref="${ref}"]`).first();
    const options = await loc.locator('option').allTextContents();
    const match = options.find((o) => normalizeGameMatch(wanted, o)) || options.find((o) => o.toLowerCase().includes(String(wanted).toLowerCase()));
    if (!match) return false;
    await loc.selectOption({ label: match }, { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

async function checkHistory(page, order, supplier, sinceTs, say) {
  try {
    let snapshot = await takeSnapshot(page);
    const histEl = snapshot.elements.find((e) =>
      /(my orders|order history|purchase history|transactions|my purchases|history)/i.test(e.text)
      && (isClickable(e) || e.tag === 'a' || e.tag === 'button'));
    if (!histEl) {
      say('No purchase-history link could be found to verify the earlier Buy Now.', 'warn');
      return 'ambiguous';
    }
    await clickRef(page, histEl.ref);
    await settle(page);
    snapshot = await takeSnapshot(page);
    const body = snapshot.text;
    const looksLikeHistory = /(history|transaction|my orders|purchases)/i.test(`${snapshot.title} ${body.slice(0, 500)}`);
    if (!looksLikeHistory) return 'ambiguous';
    const req = normalizePackage(order.package_name);
    const lines = body.split(/\n|•|·|\|/).map((s) => s.trim()).filter(Boolean);
    let sawCandidate = false;
    for (const line of lines) {
      const hasUid = line.includes(String(order.player_id));
      const hasPkg = candidateMatchesPackage(order.package_name, line)
        || req.tokens.some((t) => line.toUpperCase().includes(t));
      if (!hasUid && !hasPkg) continue;
      if (hasUid || hasPkg) sawCandidate = true;
      if (/(success|completed|delivered|complete)/i.test(line) && (hasUid && hasPkg)) return 'purchased';
      if (hasUid && hasPkg) sawCandidate = true;
    }
    // Blocks can span lines: also scan whole text windows around the UID.
    const uidIdx = body.indexOf(String(order.player_id));
    if (uidIdx !== -1) {
      const windowText = body.slice(Math.max(0, uidIdx - 120), uidIdx + 300);
      if (/(success|completed|delivered)/i.test(windowText)
        && req.tokens.some((t) => windowText.toUpperCase().includes(t))) return 'purchased';
      return 'ambiguous';
    }
    if (sawCandidate) return 'ambiguous';
    return 'none';
  } catch (e) {
    say(`History check failed: ${e.message}`, 'warn');
    return 'ambiguous';
  }
}

async function tryReadPriceWithAi(page, snapshot, order, say) {
  const cfg = getAiConfig();
  if (!cfg.configured) return null;
  try {
    const action = await askAiForAction({
      url: snapshot.url,
      goal: { game: order.game, playerId: order.player_id, packageName: order.package_name, task: 'Report the exact numeric price shown for the selected package only.' },
      text: snapshot.text.slice(0, 5000),
      elements: snapshot.elements.map((e) => ({ ref: e.ref, tag: e.tag, text: (e.cardText || e.text).slice(0, 160) })),
    });
    if (action && typeof action.price === 'number' && Number.isFinite(action.price)) {
      // The price must appear verbatim on the page, otherwise do not trust it.
      if (snapshot.text.replace(/,/g, '').includes(String(action.price))) {
        say(`AI read the selected package price as ${action.price} (also present on the page).`);
        return action.price;
      }
    }
  } catch (e) {
    say(`AI price reading failed: ${e.message}`, 'warn');
  }
  return null;
}

// Returns 'acted' | 'not_found' | 'blocked' | 'none'
// Shared AI cooldown: after a rate-limit (429) / overloaded (503) / timeout
// reply from the AI provider, do not call it again for a minute. Hammering a
// rate-limited free-tier key only burns quota and makes later steps fail too.
let aiRetryAfter = 0;

async function tryAiStep(page, snapshot, order, supplier, say, state) {
  const cfg = getAiConfig();
  if (!cfg.configured) return 'none';
  if (Date.now() < aiRetryAfter) return 'none';
  let action;
  try {
    action = await askAiForAction({
      url: snapshot.url,
      goal: {
        game: order.game,
        playerId: order.player_id,
        packageName: order.package_name,
        customerAmount: order.customer_amount,
        maxSupplierPrice: order.max_supplier_price,
        packageAlreadySelected: state.packageDone,
        uidAlreadyFilled: state.uidFilled,
        priceAlreadyVerified: state.priceVerified,
      },
      text: snapshot.text.slice(0, 6000),
      elements: snapshot.elements.map((e) => ({
        ref: e.ref, tag: e.tag, type: e.type,
        // Give the AI the whole card text, not just the element's own short
        // label (an option radio's own text is often just its group name,
        // e.g. "variant", which tells the AI nothing about the package).
        text: e.tag === 'select' && Array.isArray(e.options) && e.options.length
          ? ('select options: ' + e.options.join(' | ')).slice(0, 240)
          : (e.cardText || e.text).slice(0, 160),
        placeholder: e.placeholder, selected: e.selected,
      })),
    });
  } catch (e) {
    say(`AI step failed: ${e.message}`, 'warn');
    if (/429|503|timeout|aborted|rate/i.test(String(e.message || ''))) {
      aiRetryAfter = Date.now() + 60000;
    }
    return 'none';
  }
  if (!action || typeof action.action !== 'string') return 'none';
  if (action.action === 'blocked') return 'blocked';
  if (action.action === 'not_found') return 'not_found';
  if (action.action === 'login_needed') return 'none'; // deterministic login handles it next loop
  if (action.action === 'success') return SUCCESS_RE.test(snapshot.text) ? 'none' : 'none';

  const el = snapshot.elements.find((e) => e.ref === Number(action.ref));
  if (!el) { say('AI suggested an element that no longer exists; ignoring it.', 'warn'); return 'none'; }

  if (action.action === 'click') {
    // Clicking a <select> itself only opens its popup and selects nothing:
    // pick the matching option directly instead.
    if (el.tag === 'select') {
      if (await selectMatchingOption(page, el.ref, order.package_name)) { await settle(page); return 'acted'; }
      return 'none';
    }
    const label = el.text || '';
    // Safety re-validation: AI may never trigger Buy/Confirm unless the host
    // program itself has verified game, UID, package and price.
    if ((BUY_RE.test(label) || CONFIRM_RE.test(label)) && !(state.packageDone && state.uidFilled && state.priceVerified)) {
      say('AI tried to press a buy/confirm button before host-side verification. Ignoring that action.', 'warn');
      return 'none';
    }
    if (candidateMatchesPackage(order.package_name, el.cardText || el.text) === false
      && /diamond|membership|pass|gold|coin/i.test(label)) {
      say('AI suggested a package element that does not exactly match the requested package. Ignoring it.', 'warn');
      return 'none';
    }
    say(`AI suggests clicking "${label.slice(0, 60)}" (${action.reason || 'no reason given'}).`);
    if (await clickRef(page, el.ref)) { await settle(page); return 'acted'; }
    return 'none';
  }
  if (action.action === 'fill') {
    // The AI may only ever fill the player UID, and only into a non-credential field.
    if (el.type === 'password' || /password|email/i.test(`${el.placeholder} ${el.name}`)) return 'none';
    if (String(action.value) !== String(order.player_id)) return 'none';
    say('AI suggests entering the player UID; filling it.');
    if (await fillRef(page, el.ref, order.player_id)) { await sleep(500); return 'acted'; }
    return 'none';
  }
  return 'none';
}

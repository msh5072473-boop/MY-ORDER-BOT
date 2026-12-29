// Package name normalisation and matching.
//
// Rule (from specification): a package may only be bought when BOTH the
// type AND the quantity match. Slightly different wording for the same
// thing must still match, e.g. "100 💎", "100 Diamonds", "100 Diamond".
// Different type or different quantity must NEVER match.

// Canonical synonyms: any of these words (or the emoji) means the same type token.
const SYNONYMS = [
  ['DIAMOND', ['diamond', 'diamonds', 'dm', '💎', '♦', '◆']],
  ['GOLD', ['gold', 'golds']],
  ['COIN', ['coin', 'coins']],
  ['CREDIT', ['credit', 'credits']],
  ['UC', ['uc']],
  ['VOUTCHER', ['voutcher', 'voucher']],
  ['GEMS', ['gem', 'gems', '💎']],
  ['STAR', ['star', 'stars']],
  ['MEMBERSHIP', ['membership', 'member']],
  ['WEEKLY', ['weekly']],
  ['MONTHLY', ['monthly']],
  ['PASS', ['pass', 'passes']],
  ['SUBSCRIPTION', ['subscription', 'subscribe']],
  ['SUPPLY', ['supply']],
  ['LEVEL', ['level', 'lv', 'lvl']],
  ['PACK', ['pack', 'package', 'bundle']],
  ['PLUS', ['plus', '+']],
  ['PRO', ['pro']],
  ['ELITE', ['elite']],
  ['ROYAL', ['royal']],
  ['STARLIGHT', ['starlight']],
  ['TWILIGHT', ['twilight']],
  ['WEEK', ['week', 'weeks']],
  ['MONTH', ['month', 'months']],
  ['DAY', ['day', 'days']],
  ['DAILY', ['daily']],
  ['BONUS', ['bonus']],
];

const WORD_TO_CANONICAL = new Map();
for (const [canonical, words] of SYNONYMS) {
  for (const w of words) WORD_TO_CANONICAL.set(w, canonical);
}

// Words that describe price/currency/marketing and carry no package identity.
const IGNORED_WORDS = new Set([
  'bdt', 'tk', 'taka', 'usd', 'dollar', 'dollars', '$', '৳', 'rs', 'inr',
  'price', 'cost', 'only', 'best', 'hot', 'sale', 'offer', 'deal', 'buy',
  'get', 'instant', 'delivery', 'fast', 'cheap', 'discount', 'off',
  'the', 'a', 'an', 'for', 'of', 'and', '&', 'x', '×', 'pcs', 'pc', 'piece', 'pieces',
]);

function extractQuantity(text) {
  // "90+10" style bonus packs mean a total of 100.
  const plusMatch = String(text).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)/);
  if (plusMatch) return Math.round(parseFloat(plusMatch[1]) + parseFloat(plusMatch[2]));
  const m = String(text).replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Math.round(parseFloat(m[1]));
}

export function normalizePackage(input) {
  const raw = String(input || '');
  const quantity = extractQuantity(raw);
  const tokens = new Set();
  const lowered = raw.toLowerCase();
  // Emoji / symbol synonyms first (they have no word boundaries).
  for (const [canonical, words] of SYNONYMS) {
    for (const w of words) {
      if (/^[^\w\s]+$/u.test(w) && lowered.includes(w)) tokens.add(canonical);
    }
  }
  const words = lowered.replace(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)/g, ' ').split(/[^\p{L}\p{N}💎♦◆]+/u).filter(Boolean);
  for (const w of words) {
    if (/^\d+(\.\d+)?$/.test(w)) continue;
    if (IGNORED_WORDS.has(w)) continue;
    const canonical = WORD_TO_CANONICAL.get(w);
    if (canonical) tokens.add(canonical);
    else tokens.add(w.toUpperCase());
  }
  // "DIAMOND" and "GEMS" from the same 💎 should not double-count.
  if (tokens.has('DIAMOND')) tokens.delete('GEMS');
  tokens.delete('PACK'); // "100 Diamond Pack" == "100 Diamonds"
  tokens.delete('PLUS'); // "90+10" is a quantity, already handled by extractQuantity
  return { quantity, tokens: [...tokens].sort(), raw };
}

export function packageMatches(requested, candidateText) {
  const req = normalizePackage(requested);
  const cand = normalizePackage(candidateText);
  // Packages such as "Weekly Membership" carry no number: then the type
  // tokens alone must match exactly. If only one side has a quantity, the
  // packages are different by definition.
  if (req.quantity === null && cand.quantity === null) {
    // fall through to the token check below
  } else if (req.quantity === null || cand.quantity === null) {
    return false;
  } else if (req.quantity !== cand.quantity) {
    return false;
  }
  // Token sets must be identical: same type, nothing extra, nothing missing.
  if (req.tokens.length !== cand.tokens.length) return false;
  return req.tokens.every((t) => cand.tokens.includes(t));
}

// Explainable similarity used only to rank candidates for the AI-check step.
// It never authorises a purchase on its own: packageMatches() above decides.
export function packageSimilarity(requested, candidateText) {
  const req = normalizePackage(requested);
  const cand = normalizePackage(candidateText);
  if ((req.quantity === null) !== (cand.quantity === null)) return 0;
  let score = 0;
  if (req.quantity === cand.quantity) score += 0.5;
  const union = new Set([...req.tokens, ...cand.tokens]);
  const inter = req.tokens.filter((t) => cand.tokens.includes(t));
  if (union.size) score += 0.5 * (inter.length / union.size);
  return score;
}

// Parse a supplier price out of text such as "৳85", "Tk 85", "85 BDT", "$1.20".
export function parsePrice(text) {
  if (!text) return null;
  const s = String(text).replace(/,/g, '');
  const patterns = [
    /(?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?)\s*(\d+(?:\.\d{1,2})?)/i,
    /(\d+(?:\.\d{1,2})?)\s*(?:৳|tk\.?|bdt\.?|usd\.?|\$|rs\.?)/i,
  ];
  for (const p of patterns) {
    const m = s.match(p);
    if (m) return parseFloat(m[1]);
  }
  return null;
}

// Find a price that appears on its own line / small chunk (package cards
// usually show the price separately from the package name).
export function extractPriceFromCard(cardText) {
  const direct = parsePrice(cardText);
  if (direct !== null) return direct;
  return null;
}

export function normalizeGameMatch(requestedGame, candidateText) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const a = norm(requestedGame);
  const b = norm(candidateText);
  if (!a || !b) return false;
  if (b === a || b.includes(a) || a.includes(b)) return true;
  const aTokens = a.split(' ').filter(Boolean);
  const bTokens = new Set(b.split(' ').filter(Boolean));
  return aTokens.length > 0 && aTokens.every((t) => bTokens.has(t));
}

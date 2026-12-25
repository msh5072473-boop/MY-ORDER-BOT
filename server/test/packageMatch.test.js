import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePackage, packageMatches, parsePrice } from '../src/packageMatch.js';
import { candidateMatchesPackage } from '../src/automation.js';

test('100 💎 and 100 Diamonds are the same package', () => {
  assert.equal(packageMatches('100 Diamonds', '100 💎'), true);
  assert.equal(packageMatches('100 💎', '100 Diamonds'), true);
  assert.equal(packageMatches('100 Diamond', '100 diamonds pack'), true);
});

test('different quantity never matches', () => {
  assert.equal(packageMatches('100 Diamonds', '310 Diamonds'), false);
  assert.equal(packageMatches('310 Diamonds', '100 Diamonds'), false);
});

test('different type never matches', () => {
  assert.equal(packageMatches('100 Diamonds', '100 Gold'), false);
  assert.equal(packageMatches('Weekly Membership', '100 Diamonds'), false);
});

test('membership packages match by type words', () => {
  assert.equal(packageMatches('Weekly Membership', 'Weekly Membership'), true);
  assert.equal(packageMatches('Monthly Membership', 'Monthly Membership'), true);
  assert.equal(packageMatches('Weekly Membership', 'Monthly Membership'), false);
});

test('bonus packs 90+10 mean 100', () => {
  assert.equal(normalizePackage('90+10 Diamonds').quantity, 100);
  assert.equal(packageMatches('100 Diamonds', '90+10 Diamonds'), true);
});

test('price fragments inside a card do not break matching', () => {
  assert.equal(candidateMatchesPackage('100 Diamonds', '100 💎 ৳85'), true);
  assert.equal(candidateMatchesPackage('100 Diamonds', '৳85 • 100 Diamonds'), true);
  assert.equal(candidateMatchesPackage('100 Diamonds', '310 Diamonds ৳260'), false);
});

test('parsePrice reads common currency formats', () => {
  assert.equal(parsePrice('৳85'), 85);
  assert.equal(parsePrice('Tk 1,250'), 1250);
  assert.equal(parsePrice('85 BDT'), 85);
  assert.equal(parsePrice('$1.20'), 1.2);
  assert.equal(parsePrice('no price here'), null);
});

/**
 * The supplier item master: a repeat line is recognised, a close one is
 * suggested, and the numbers search relies on are read the same way every time.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { nameKey, perKg, parseGsm } from '../models/item-master.js';
import { buildMatcher, classifyLine, quoteDate, lineMatch, matchStatus } from '../services/item-master.js';

const product = (id, genericName, manufacturer, category, sub = '') => ({
  _id: id, genericName, manufacturer, group: 'Paper & Board', category, sub, key: nameKey(genericName),
});
const rate = (productId, supplier, name) => ({ productId, supplier, supplierItemKey: nameKey(name) });

const matcher = buildMatcher(
  [
    product('p1', 'ITC PEARL XL PAC', 'ITC', 'FBB', 'Bulk 1.4 to 1.5'),
    product('p2', 'CENTURY PRIMA FOLD', 'Century', 'FBB', 'Bulk 1.55 to 1.65'),
    product('p3', 'EMAMI SOLITAIRE', 'Emami Paper Mills', 'Uncoated Paper', 'Brightness 89-90'),
  ],
  [
    rate('p1', 'SUDARSHAN PAPER AND BOARD PRIVATE LIMITED', 'ITC PEARL XL PAC'),
    rate('p2', 'SUDARSHAN PAPER AND BOARD PRIVATE LIMITED', 'CENTURY PRIMA FOLD'),
    rate('p3', 'Ganpati Enterprises', 'EMAMI SOLIITAIRE'),
  ],
);

test('a name the master holds is known, with its categories', () => {
  const r = classifyLine(matcher, { supplier: 'Sudarshan Paper and Board Private Limited', productName: 'itc  pearl xl-pac' });
  assert.equal(r.status, 'KNOWN');
  assert.equal(r.product.category, 'FBB');
  assert.equal(r.product.sub, 'Bulk 1.4 to 1.5');
});

test('the supplier\'s own misspelling is known from the last time they used it', () => {
  const r = classifyLine(matcher, { supplier: 'Ganpati Enterprises', productName: 'EMAMI SOLIITAIRE' });
  assert.equal(r.status, 'KNOWN');
  assert.equal(r.product.genericName, 'EMAMI SOLITAIRE');
});

test('a close name is suggested, not taken', () => {
  const r = classifyLine(matcher, { supplier: 'New Trader', productName: 'Century Prima Fold Board' });
  assert.equal(r.status, 'SUGGESTED');
  assert.equal(r.product.genericName, 'CENTURY PRIMA FOLD');
});

test('nothing close is new, and asks', () => {
  const r = classifyLine(matcher, { supplier: 'X', productName: 'Hot melt glue stick' });
  assert.equal(r.status, 'NEW');
  assert.equal(r.product, null);
});

test('GSM as printed becomes numbers', () => {
  assert.deepEqual(parseGsm('190-400'), { gsmFrom: 190, gsmTo: 400 });
  assert.deepEqual(parseGsm('54/57'), { gsmFrom: 54, gsmTo: 57 });
  assert.deepEqual(parseGsm('90/89'), { gsmFrom: 89, gsmTo: 90 });
  assert.deepEqual(parseGsm('100 & ABOVE'), { gsmFrom: 100, gsmTo: null });
  assert.deepEqual(parseGsm('90+AB'), { gsmFrom: 90, gsmTo: null });
  assert.deepEqual(parseGsm('ALL GSM'), { gsmFrom: null, gsmTo: null });
});

test('a rate per KG only where the unit allows it', () => {
  assert.equal(perKg(74.5, 'KG'), 74.5);
  assert.equal(perKg(74750, 'MT'), 74.75);
  assert.equal(perKg(12, 'SHEET'), null);
  assert.equal(perKg(null, 'KG'), null);
});

test('a quote\'s printed date, day first', () => {
  assert.equal(quoteDate('04/07/2026').toISOString().slice(0, 10), '2026-07-04');
  assert.equal(quoteDate('14/07/26').toISOString().slice(0, 10), '2026-07-14');
  assert.equal(quoteDate('19th August, 2026').toISOString().slice(0, 10), '2026-08-19');
  // As emails print it: weekday, month first.
  assert.equal(quoteDate('Sat, Dec 12, 2026').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(quoteDate('December 3rd, 2026').toISOString().slice(0, 10), '2026-12-03');
  assert.equal(quoteDate('Monday, 7 December 2026').toISOString().slice(0, 10), '2026-12-07');
  assert.equal(quoteDate('12-Dec-2026').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(quoteDate('2026-12-12').toISOString().slice(0, 10), '2026-12-12');
  // Email dates carry the time after them (Shailja, Shring, Dec 2026).
  assert.equal(quoteDate('Sat, Dec 12, 2026 at 12:38 PM').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(quoteDate('Thu, Aug 20, 2026 at 7:03 PM').toISOString().slice(0, 10), '2026-08-20');
  assert.equal(quoteDate('12/12/2026 10:30').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(quoteDate('12-Dec-2026, 18:05:22 hrs').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(quoteDate('12:38 PM'), null);
  assert.equal(quoteDate('Effective Dec 2026'), null);
  assert.equal(quoteDate(null), null);
  assert.equal(quoteDate('soon'), null);
});

test('a corrected rate stands in for the one it replaces; a withdrawn one leaves', async () => {
  const { currentRates } = await import('../models/item-master.js');
  const rates = [
    { _id: 'r1' }, { _id: 'r2' }, { _id: 'r3' },
    { _id: 'c1', replaces: 'r1' },
    { _id: 'c2', replaces: 'r2', withdrawn: true },
  ];
  assert.deepEqual(currentRates(rates).map((r) => r._id), ['r3', 'c1']);
});

test('the run\'s proposal is shown, held to the master as it is', async () => {
  const { lineMatch } = await import('../services/item-master.js');
  const quote = { supplier: { name: 'New Trader' } };
  const p = (master, productName = 'Prima fold board') => ({ supplier: quote.supplier, line: { productName }, master });
  assert.equal(lineMatch(matcher, p({ status: 'SUGGESTED', productId: 'p2', rationale: 'same board' }), quote).product.genericName, 'CENTURY PRIMA FOLD');
  const np = { genericName: 'NEW BOARD', manufacturer: 'X', group: 'Paper & Board', category: 'FBB', sub: '' };
  const n = lineMatch(matcher, p({ status: 'NEW', newProduct: np, rationale: 'not in the master' }), quote);
  assert.equal(n.status, 'NEW');
  assert.equal(n.newProduct.genericName, 'NEW BOARD');
  assert.equal(lineMatch(matcher, p({ status: 'SUGGESTED', productId: 'gone', rationale: 'x' }), quote).status, 'QUESTION',
    'a product no longer in the master becomes a question');
  assert.equal(lineMatch(matcher, p(null, 'ITC PEARL XL PAC'), { supplier: { name: 'SUDARSHAN PAPER AND BOARD PRIVATE LIMITED' } }).status, 'KNOWN',
    'no proposal: the matcher decides');
});

test('the product list: each product\'s suppliers and lowest current rate per KG, for the plant', async () => {
  const { productOverview } = await import('../services/item-master.js');
  const prods = [
    { _id: 'a', genericName: 'ITC PEARL XL PAC', manufacturer: 'ITC', group: 'Paper & Board', category: 'FBB', sub: 'Bulk 1.4 to 1.5' },
    { _id: 'b', genericName: 'TECHNOMELT Q 970', manufacturer: 'Henkel', group: 'Adhesive', category: 'Book Binding', sub: 'Main Glue - Uncoated Paper' },
    { _id: 'c', genericName: 'AHM ONLY INK', manufacturer: 'X', group: 'Ink', category: 'UV', sub: 'Process' },
  ];
  const rates = [
    { _id: 'r1', productId: 'a', supplier: 'Sudarshan', ratePerKg: 75.5, plant: 'KOL', quoteDate: new Date('2026-08-10'), supplierItemName: 'ITC PEARL XL PAC' },
    { _id: 'r2', productId: 'a', supplier: 'Krishna Vanijya', ratePerKg: 79, plant: 'NOT_STATED', supplierItemName: 'PEARL XL' },
    { _id: 'r3', productId: 'a', supplier: 'Sudarshan', ratePerKg: 70, plant: 'KOL' },
    { _id: 'r4', productId: 'a', supplier: 'Sudarshan', ratePerKg: 76, plant: 'KOL', replaces: 'r3' },
    { _id: 'r5', productId: 'b', supplier: 'Impel', ratePerKg: 422.4, plant: 'KOL' },
    { _id: 'r6', productId: 'c', supplier: 'Printac', ratePerKg: 220, plant: 'AHM' },
  ];
  const kol = productOverview(prods, rates, { site: 'KOL' });
  assert.deepEqual(kol.map((r) => r.genericName), ['ITC PEARL XL PAC', 'TECHNOMELT Q 970'], 'paper first; an Ahmedabad-only product is not listed');
  assert.equal(kol[0].suppliers, 2);
  assert.equal(kol[0].lowestPerKg, 75.5, 'a replaced rate does not count');
  assert.equal(kol[0].newestQuote.toISOString().slice(0, 10), '2026-08-10');
  assert.equal(productOverview(prods, rates, {}).length, 3);
  assert.deepEqual(productOverview(prods, rates, { q: 'pearl xl' }).map((r) => r._id), ['a']);
  assert.deepEqual(productOverview(prods, rates, { group: 'Adhesive' }).map((r) => r._id), ['b']);
});

test('the quote list counts each line as the quote page shows it', () => {
  const quote = { supplier: { name: 'New Trader' } };
  const lines = [
    { line: { productName: 'ITC PEARL XL PAC' } }, // no run decision: the matcher's
    { line: { productName: 'Century Prima Fold Board' } },
    { line: { productName: 'Hot melt glue stick' } },
    { line: { productName: 'x' }, master: { status: 'KNOWN', productId: 'p3' } }, // the run's
    { line: { productName: 'x' }, master: { status: 'SUGGESTED', productId: 'p2' } },
    { line: { productName: 'x' }, master: { status: 'KNOWN', productId: 'gone' } }, // product no longer there
    { line: { productName: 'x' }, master: { status: 'NEW', newProduct: { genericName: 'GLUE' } } },
    { line: { productName: 'x' }, master: { status: 'NEW' } },
  ];
  const got = lines.map((p) => matchStatus(matcher, p, quote));
  assert.deepEqual(got, lines.map((p) => lineMatch(matcher, p, quote).status));
  assert.deepEqual(got, ['KNOWN', 'SUGGESTED', 'NEW', 'KNOWN', 'SUGGESTED', 'QUESTION', 'NEW', 'QUESTION']);
});

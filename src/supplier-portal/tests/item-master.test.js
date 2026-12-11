/**
 * The supplier item master: a repeat line is recognised, a close one is
 * suggested, and the numbers search relies on are read the same way every time.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { nameKey, perKg, parseGsm } from '../models/item-master.js';
import { buildMatcher, classifyLine, quoteDate } from '../services/item-master.js';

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
  assert.equal(quoteDate('soon'), null);
});

/**
 * Searching the item master: plain words find the rates, a GSM must fall in
 * the quoted range, a plant keeps the rates with no plant stated, and each
 * supplier shows its newest rate.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readQuery, searchRates, coversGsm, plantFrom, formFrom } from '../services/master-search.js';

const P = (id, genericName, group, category, sub, manufacturer = 'M') => ({ _id: id, genericName, group, category, sub, manufacturer });
const R = (productId, supplier, extra = {}) => ({
  _id: `${productId}-${supplier}-${extra.quoteDate || ''}`, productId, supplier, supplierItemName: extra.name || 'X', form: 'Not stated', supply: 'Not stated',
  gsmFrom: null, gsmTo: null, uom: 'KG', rate: 70, ratePerKg: 70, plant: 'KOL', quoteDate: null, ...extra,
});

const products = [
  P('fbb1', 'ITC PEARL XL PAC', 'Paper & Board', 'FBB', 'Bulk 1.4 to 1.5', 'ITC'),
  P('fbb2', 'CENTURY PRIMA FOLD', 'Paper & Board', 'FBB', 'Bulk 1.55 to 1.65', 'Century'),
  P('glue', 'TECHNOMELT Q 970', 'Adhesive', 'Book Binding', 'Main Glue - Uncoated Paper', 'Henkel'),
  P('glue2', 'TECHNOMELT Q 718', 'Adhesive', 'Book Binding', 'Main Glue - Coated Paper', 'Henkel'),
  P('bopp', 'BOPP GLOSS', 'Lamination Film', 'BOPP', 'Gloss'),
  P('kk', 'KK 60', 'Adhesive', 'Pasting', 'Back-to-Back Pasting'),
];
const rates = [
  R('fbb1', 'Sudarshan', { gsmFrom: 190, gsmTo: 400, ratePerKg: 75.5, rate: 75.5 }),
  R('fbb2', 'Sudarshan', { gsmFrom: 190, gsmTo: 400, ratePerKg: 74.5, rate: 74.5, plant: 'AHM' }),
  R('fbb2', 'Radha', { gsmFrom: 300, gsmTo: 400, ratePerKg: 73 }),
  R('fbb2', 'Emami', { gsmText: null, uom: 'MT', rate: 74750, ratePerKg: 74.75, plant: 'NOT_STATED' }),
  R('glue', 'Impel', { ratePerKg: 422.4, quoteDate: new Date('2026-08-11') }),
  R('glue', 'Impel', { ratePerKg: 400, quoteDate: new Date('2026-05-01') }),
  R('glue2', 'Impel', { ratePerKg: 380 }),
  R('bopp', 'Himani', { ratePerKg: 226, name: '10 micron. Glosss' }),
  R('kk', 'KK Emulsions', { ratePerKg: 150 }),
];

test('the search box: GSM only with "gsm", plant and form words, the rest to match', () => {
  assert.deepEqual(readQuery('fbb 280 gsm bulk not specified kolkata'), { gsm: 280, plant: 'KOL', form: null, words: ['FBB'] });
  assert.deepEqual(readQuery('KK 60').words, ['KK', '60']);
  assert.equal(readQuery('KK 60').gsm, null);
  assert.equal(readQuery('maplitho 70gsm reel').form, 'Reel');
  assert.deepEqual(readQuery('bopp glossy matte film').words, ['BOPP', 'GLOSS', 'MATT', 'FILM']);
});

test('FBB 280 gsm Kolkata: every FBB covering 280, Kolkata or no plant, cheapest per KG first', () => {
  const r = searchRates(products, rates, { q: 'fbb 280 gsm kolkata' });
  assert.deepEqual(r.rows.map((x) => `${x.supplier}:${x.product.genericName}`), [
    'Emami:CENTURY PRIMA FOLD', 'Sudarshan:ITC PEARL XL PAC',
  ], 'Radha quotes 300-400 only; the Sudarshan Prima Fold rate is for Ahmedabad');
  assert.equal(r.rows.find((x) => x.supplier === 'Emami').gsmUnknown, true, 'no GSM on the quote: kept, and marked');
  assert.equal(r.summary.perKg.min, 74.75);
});

test('main glue for uncoated: only that grade, each supplier\'s newest rate', () => {
  const r = searchRates(products, rates, { q: 'main glue for uncoated' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].ratePerKg, 422.4);
  assert.equal(r.summary.olderHidden, 1);
  assert.equal(searchRates(products, rates, { q: 'main glue for uncoated', latest: false }).rows.length, 2);
});

test('words people spell differently still find it; a picked category narrows it', () => {
  assert.equal(searchRates(products, rates, { q: 'bopp glossy lamination film' }).rows.length, 1);
  assert.equal(searchRates(products, rates, { group: 'Adhesive' }).rows.length, 3);
  assert.equal(searchRates(products, rates, { q: 'kk 60' }).rows[0].product.genericName, 'KK 60');
  assert.equal(searchRates(products, rates, { q: 'nothing like this' }).rows.length, 0);
});

test('a GSM falls in the range; "and above" has no top; "all GSM" covers any', () => {
  assert.equal(coversGsm({ gsmFrom: 190, gsmTo: 400 }, 280), true);
  assert.equal(coversGsm({ gsmFrom: 300, gsmTo: 400 }, 280), false);
  assert.equal(coversGsm({ gsmFrom: 100, gsmTo: null }, 280), true);
  assert.equal(coversGsm({ gsmFrom: null, gsmText: 'ALL GSM' }, 280), true);
  assert.equal(coversGsm({ gsmFrom: null }, 280), 'UNKNOWN');
});

test('the filter boxes are typed or picked, each on its own', () => {
  const ids = (p) => searchRates(products, rates, p).rows.map((x) => x.product._id).sort();
  // A sub category alone, no group or category.
  assert.deepEqual(ids({ sub: 'Gloss' }), ['bopp']);
  // Any case; an exact name finds only itself, not the names containing it.
  assert.deepEqual(ids({ sub: 'main glue - uncoated paper' }), ['glue']);
  // Part of a name finds every name containing it.
  assert.deepEqual(ids({ sub: 'main glue' }), ['glue', 'glue2']);
  assert.deepEqual(ids({ group: 'lamin' }), ['bopp']);
  assert.deepEqual(ids({ category: 'fbb', sub: '1.55' }), ['fbb2', 'fbb2', 'fbb2']);
  // A name that is no name finds nothing.
  assert.deepEqual(ids({ group: 'Toner' }), []);
});

test('the plant and reel/sheet boxes take names or codes', () => {
  assert.equal(plantFrom('Kolkata'), 'KOL');
  assert.equal(plantFrom('kol'), 'KOL');
  assert.equal(plantFrom('AHM'), 'AHM');
  assert.equal(plantFrom('ahmedabad'), 'AHM');
  assert.equal(plantFrom('Both'), null);
  assert.equal(plantFrom(''), null);
  assert.equal(formFrom('reels'), 'Reel');
  assert.equal(formFrom('Sheet'), 'Sheet');
  assert.equal(formFrom('Any'), null);
});

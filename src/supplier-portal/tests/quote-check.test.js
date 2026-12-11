/**
 * Checking an uploaded quote: what Claude read becomes the quote's lines -
 * the price as a number, the plant, reel or sheet and supply only where the
 * quote said - and a worksheet goes as text, never as a picture.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { toReading, rateNumber, readable } from '../services/quote-check.js';

const line = (extra) => ({ lineNo: 1, productName: 'ITC Pearl XL Pac', rate: '75.50', uom: 'KG', gsmFrom: '190', gsmTo: '400', ...extra });

test('the first number printed is the rate', () => {
  assert.equal(rateNumber('₹ 1,250.00/-'), 1250);
  assert.equal(rateNumber('1,25,000'), 125000);
  assert.equal(rateNumber('77.50 + GST'), 77.5);
  assert.equal(rateNumber('on request'), null);
});

test('a reading becomes lines numbered in order, with what the quote said', () => {
  const r = toReading({
    supplier: { name: '  Sudarshan  Paper ', gstin: '19AAHCS1241F1ZJ' }, documentDate: '10/12/2026', effectiveTo: 'valid 15 days',
    lines: [
      line({ lineNo: 4, productForm: 'RLS (reel)', supplyMode: 'Ex-stock (DO based)', plant: 'Ahmedabad' }),
      line({ lineNo: 4, productName: 'ITC Cyber XL Pac', productForm: null, supplyMode: 'Mill order' }),
      line({ productName: '   ' }),
      line({ productName: 'Century Prima Fold', productForm: 'RBD' }),
    ],
  }, { plantScope: ['KOLKATA'] });
  assert.equal(r.supplier.name, 'Sudarshan Paper');
  assert.equal(r.validTill, 'valid 15 days');
  assert.equal(r.lines.length, 3, 'a line with no name is dropped');
  assert.deepEqual(r.lines.map((l) => l.lineNo), [1, 2, 3], 'printed numbers can repeat; ours do not');
  assert.equal(r.lines[2].line.form, 'Sheet', 'RBD, the mills\' code for sheet');
  assert.equal(r.lines[0].site, 'AHM', 'the line\'s own plant');
  assert.equal(r.lines[1].site, 'KOL', 'else the plant it was uploaded for');
  assert.equal(r.lines[0].line.form, 'Reel');
  assert.equal(r.lines[0].line.supply, 'Ex-stock');
  assert.equal(r.lines[1].line.form, null);
  assert.equal(r.lines[1].line.supply, 'Mill order');
  assert.equal(r.lines[0].rate.rate, 75.5);
  assert.equal(r.lines[0].line.gsmFrom, 190);
});

test('the uploader\'s supplier stands in when the quote names none', () => {
  assert.equal(toReading({ lines: [line()] }, {}, 'A K Trading').supplier.name, 'A K Trading');
  assert.equal(toReading({ supplierName: 'Emami', lines: [line()] }, {}, 'A K Trading').supplier.name, 'Emami', 'the document wins');
});

test('a worksheet goes to Claude as text; a photo as an image', async () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Product', 'Old rate', 'New rate'], ['Sakata NL Text Black', 207, 220]]), 'Rates');
  const sheet = await readable(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), { originalFilename: 'Sakata.xlsx' });
  assert.equal(sheet.pages.length, 0);
  assert.match(sheet.textLayer.text, /Sakata NL Text Black,207,220/);
  assert.match(sheet.textLayer.text, /new price is the rate/);
  const photo = await readable(Buffer.from('x'), { originalFilename: 'quote.jpeg', mimeType: 'image/jpeg' });
  assert.equal(photo.pages[0].mimeType, 'image/jpeg');
  assert.equal(photo.textLayer, null);
});

/**
 * The PO tool's buffer: half the ERP's tolerances (Manu, 3 Dec 2026).
 * Kolkata's CompanyMaster: GSM -10% / +10%, size -4% / +18%.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withinBuffer, BUFFER_TOLERANCE_SHARE } from '../services/po.js';

const KOLKATA = { gsmMinus: 10, gsmPlus: 10, sizeMinus: 4, sizePlus: 18 };
const SHEET = { ItemID: 3830, GSM: 128, SizeW: 585, SizeL: 915 }; // Gloss Art 128, 585 x 915
const sheet = (id, gsm, w, l) => ({ ItemID: id, ItemGroupID: 14, GSM: gsm, SizeW: w, SizeL: l });
const reel = (id, gsm, w) => ({ ItemID: id, ItemGroupID: 2, GSM: gsm, SizeW: w, SizeL: 0 });

test('half the tolerances', () => {
  assert.equal(BUFFER_TOLERANCE_SHARE, 0.5);
});

test('GSM: within 5% kept, beyond it dropped (the proc alone keeps up to 10%)', () => {
  assert.equal(withinBuffer(sheet(1, 134, 585, 915), SHEET, KOLKATA), true, '128 + 4.7%');
  assert.equal(withinBuffer(sheet(2, 135, 585, 915), SHEET, KOLKATA), false, '128 + 5.5%');
  assert.equal(withinBuffer(sheet(3, 122, 585, 915), SHEET, KOLKATA), true, '128 - 4.7%');
  assert.equal(withinBuffer(sheet(4, 120, 585, 915), SHEET, KOLKATA), false, '128 - 6.3%');
  assert.equal(withinBuffer(sheet(2, 135, 585, 915), SHEET, KOLKATA, 1), true, 'full tolerance, as the proc');
});

test('sheet size: -2% / +9% either way round', () => {
  assert.equal(withinBuffer(sheet(5, 128, 635, 915), SHEET, KOLKATA), true, '585 + 8.5%');
  assert.equal(withinBuffer(sheet(6, 128, 640, 915), SHEET, KOLKATA), false, '585 + 9.4%');
  assert.equal(withinBuffer(sheet(7, 128, 585, 1000), SHEET, KOLKATA), false, '915 + 9.3%');
  assert.equal(withinBuffer(sheet(8, 128, 572, 915), SHEET, KOLKATA), false, '585 - 2.2%');
  assert.equal(withinBuffer(sheet(9, 128, 915, 585), SHEET, KOLKATA), true, 'turned round');
  assert.equal(withinBuffer(sheet(10, 128, 640, 915), SHEET, KOLKATA, 1), true, 'full tolerance, as the proc');
});

test('reel width at 1, 1/2 or 2 times the width ordered', () => {
  const REEL = { ItemID: 10787, GSM: 300, SizeW: 800, SizeL: 0 };
  assert.equal(withinBuffer(reel(11, 300, 860), REEL, KOLKATA), true, '800 + 7.5%');
  assert.equal(withinBuffer(reel(12, 300, 900), REEL, KOLKATA), false, '800 + 12.5%');
  assert.equal(withinBuffer(reel(13, 300, 420), REEL, KOLKATA), true, 'half: 400 + 5%');
  assert.equal(withinBuffer(reel(14, 300, 1640), REEL, KOLKATA), true, 'double: 1600 + 2.5%');
});

test('the item itself always counts; no size ordered means any size', () => {
  assert.equal(withinBuffer(sheet(3830, 200, 1, 1), SHEET, KOLKATA), true);
  assert.equal(withinBuffer(sheet(15, 128, 1000, 1400), { ItemID: 1, GSM: 128, SizeW: 0, SizeL: 0 }, KOLKATA), true);
});

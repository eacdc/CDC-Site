/**
 * The PO tool's buffer (Manu, 3 Dec 2026): GSM half the ERP's tolerance;
 * length and width -1% / +5%, in both plants.
 * Kolkata's CompanyMaster: GSM -10% / +10%, size -4% / +18%.
 * Ahmedabad's: GSM -10% / +10%, size -3% / +10%.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withinBuffer, poTolerances, GSM_TOLERANCE_SHARE, SIZE_TOLERANCE_PCT } from '../services/po.js';

const KOLKATA = { gsmMinus: 10, gsmPlus: 10, sizeMinus: 4, sizePlus: 18 };
const AHMEDABAD = { gsmMinus: 10, gsmPlus: 10, sizeMinus: 3, sizePlus: 10 };
const TOL = poTolerances(KOLKATA);
const SHEET = { ItemID: 3830, GSM: 128, SizeW: 585, SizeL: 915 }; // Gloss Art 128, 585 x 915
const sheet = (id, gsm, w, l) => ({ ItemID: id, ItemGroupID: 14, GSM: gsm, SizeW: w, SizeL: l });
const reel = (id, gsm, w) => ({ ItemID: id, ItemGroupID: 2, GSM: gsm, SizeW: w, SizeL: 0 });

test('GSM half the ERP\'s, size -1% / +5% in both plants', () => {
  assert.equal(GSM_TOLERANCE_SHARE, 0.5);
  assert.deepEqual(SIZE_TOLERANCE_PCT, { minus: 1, plus: 5 });
  assert.deepEqual(TOL, { gsmMinus: 5, gsmPlus: 5, sizeMinus: 1, sizePlus: 5 });
  assert.deepEqual(poTolerances(AHMEDABAD), TOL);
});

test('GSM: within 5% kept, beyond it dropped (the proc alone keeps up to 10%)', () => {
  assert.equal(withinBuffer(sheet(1, 134, 585, 915), SHEET, TOL), true, '128 + 4.7%');
  assert.equal(withinBuffer(sheet(2, 135, 585, 915), SHEET, TOL), false, '128 + 5.5%');
  assert.equal(withinBuffer(sheet(3, 122, 585, 915), SHEET, TOL), true, '128 - 4.7%');
  assert.equal(withinBuffer(sheet(4, 120, 585, 915), SHEET, TOL), false, '128 - 6.3%');
  assert.equal(withinBuffer(sheet(2, 135, 585, 915), SHEET, KOLKATA), true, 'full tolerance, as the proc');
});

test('sheet size: -1% / +5% on each side, either way round', () => {
  assert.equal(withinBuffer(sheet(5, 128, 614, 915), SHEET, TOL), true, '585 + 4.96%');
  assert.equal(withinBuffer(sheet(6, 128, 615, 915), SHEET, TOL), false, '585 + 5.1%');
  assert.equal(withinBuffer(sheet(7, 128, 580, 915), SHEET, TOL), true, '585 - 0.85%');
  assert.equal(withinBuffer(sheet(8, 128, 579, 915), SHEET, TOL), false, '585 - 1.03%');
  assert.equal(withinBuffer(sheet(9, 128, 585, 960), SHEET, TOL), true, '915 + 4.9%');
  assert.equal(withinBuffer(sheet(10, 128, 585, 961), SHEET, TOL), false, '915 + 5.03%');
  assert.equal(withinBuffer(sheet(11, 128, 915, 585), SHEET, TOL), true, 'turned round');
  assert.equal(withinBuffer(sheet(12, 128, 635, 915), SHEET, TOL), false, '585 + 8.5%: kept before, at half the ERP\'s +18%');
  assert.equal(withinBuffer(sheet(12, 128, 635, 915), SHEET, KOLKATA), true, 'full tolerance, as the proc');
});

test('reel width -1% / +5% at 1, 1/2 or 2 times the width ordered', () => {
  const REEL = { ItemID: 10787, GSM: 300, SizeW: 800, SizeL: 0 };
  assert.equal(withinBuffer(reel(11, 300, 840), REEL, TOL), true, '800 + 5%');
  assert.equal(withinBuffer(reel(12, 300, 841), REEL, TOL), false, '800 + 5.1%');
  assert.equal(withinBuffer(reel(13, 300, 792), REEL, TOL), true, '800 - 1%');
  assert.equal(withinBuffer(reel(14, 300, 790), REEL, TOL), false, '800 - 1.25%');
  assert.equal(withinBuffer(reel(15, 300, 420), REEL, TOL), true, 'half: 400 + 5%');
  assert.equal(withinBuffer(reel(16, 300, 1640), REEL, TOL), true, 'double: 1600 + 2.5%');
  assert.equal(withinBuffer(reel(17, 300, 1690), REEL, TOL), false, 'double: 1600 + 5.6%');
});

test('the item itself always counts; no size ordered means any size', () => {
  assert.equal(withinBuffer(sheet(3830, 200, 1, 1), SHEET, TOL), true);
  assert.equal(withinBuffer(sheet(15, 128, 1000, 1400), { ItemID: 1, GSM: 128, SizeW: 0, SizeL: 0 }, TOL), true);
});

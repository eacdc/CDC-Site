/**
 * The PO tool's buffer (Manu, 3 Dec 2026): GSM half the ERP's tolerance;
 * length and width -1% / +5%, in both plants. Stock over 100 days old: up to
 * +100 mm on each side (Manu, 31 Dec 2026).
 * Kolkata's CompanyMaster: GSM -10% / +10%, size -4% / +18%.
 * Ahmedabad's: GSM -10% / +10%, size -3% / +10%.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  withinBuffer, similarStock, poTolerances, GSM_TOLERANCE_SHARE, SIZE_TOLERANCE_PCT, OLD_STOCK_DAYS, OLD_STOCK_PLUS_MM,
} from '../services/po.js';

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

// -- old stock: over 100 days on the floor, up to +100 mm ----------------------

const floor = (item, stockKg, oldKg, freeKg = stockKg) => ({
  ...item, Section: 'ON FLOOR', StockType: 'Free Stock', MatchType: 'Similar', ItemName: `Item ${item.ItemID}`,
  StockKG: stockKg, BookedKG: stockKg - freeKg, FreeKG: freeKg, OldStockKG: oldKg, OldestDays: oldKg > 0 ? 143 : 20,
});
const ids = (rows, ordered = SHEET) => similarStock(rows, ordered, TOL).map((r) => r.itemId);

test('old stock counts up to +100 mm on both sides, either way round; newer stock does not', () => {
  assert.equal(OLD_STOCK_DAYS, 100);
  assert.equal(OLD_STOCK_PLUS_MM, 100);
  assert.deepEqual(ids([
    floor(sheet(1, 128, 685, 1015), 900, 900), // both sides +100
    floor(sheet(2, 128, 1015, 685), 900, 900), // turned round
    floor(sheet(3, 128, 686, 915), 900, 900), // +101
    floor(sheet(4, 128, 685, 1016), 900, 900), // +100 and +101
    floor(sheet(5, 128, 685, 1015), 900, 0), // nothing over 100 days
    floor(sheet(6, 128, 600, 915), 900, 0), // new, but within the usual +5%
  ]), [1, 2, 6]);
});

test('old stock keeps the usual minus side and GSM', () => {
  assert.deepEqual(ids([
    floor(sheet(1, 128, 580, 1000), 900, 900), // 585 - 0.85%
    floor(sheet(2, 128, 579, 1000), 900, 900), // 585 - 1.03%
    floor(sheet(3, 134, 650, 1000), 900, 900), // 128 + 4.7%
    floor(sheet(4, 135, 650, 1000), 900, 900), // 128 + 5.5%
  ]), [1, 3]);
});

test('at the bigger size only the old lots count, less what is booked beyond the newer ones', () => {
  const at = (stock, old, free) => similarStock([floor(sheet(1, 128, 650, 1000), stock, old, free)], SHEET, TOL)[0];
  assert.deepEqual([at(1000, 300).stockKg, at(1000, 300).freeKg, at(1000, 300).bookedKg], [300, 300, 0]);
  assert.equal(at(1000, 300, 200).freeKg, 200, 'only 200 free in all');
  assert.equal(at(1000, 300, 200).bookedKg, 100);
  assert.equal(at(1000, 300, -50).freeKg, -50, 'more booked than there is');
  assert.equal(at(1000, 300, -50).stockType, 'Fully Booked');
  assert.equal(at(1000, 300).oldStock, true);
  assert.equal(at(1000, 300).ageDays, 143);
});

test('within the usual size all of the stock counts, old or new, as before', () => {
  const [r] = similarStock([floor(sheet(1, 128, 600, 915), 1000, 300)], SHEET, TOL);
  assert.equal(r.freeKg, 1000);
  assert.equal(r.oldStock, undefined);
});

test('stock on order never counts at the bigger size', () => {
  const onOrder = { ...floor(sheet(1, 128, 650, 1000), 900, 900), Section: 'ON ORDER', OldStockKG: null };
  assert.deepEqual(ids([onOrder]), []);
  assert.deepEqual(ids([{ ...onOrder, SizeW: 600, SizeL: 915 }]), [1]);
});

test('old reels: +100 mm at 1, 1/2 and 2 times the width ordered', () => {
  const REEL = { ItemID: 10787, GSM: 300, SizeW: 800, SizeL: 0 };
  assert.deepEqual(ids([
    floor(reel(1, 300, 900), 900, 900), floor(reel(2, 300, 901), 900, 900),
    floor(reel(3, 300, 500), 900, 900), floor(reel(4, 300, 1700), 900, 900), floor(reel(5, 300, 1701), 900, 900),
  ], REEL), [1, 3, 4]);
});

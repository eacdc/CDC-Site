/**
 * The same PO twice (Manu, 5 Dec 2026): PO04290_26_27 and PO04291_26_27 went
 * into Kolkata 8 minutes apart, same supplier, item 4148 x 700 kg. A new PO
 * repeating a live one of the last 7 days is refused until the buyer
 * confirms it is a second order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchingPos, duplicatePos, refuseDuplicate, DuplicatePo, DUPLICATE_PO_DAYS } from '../services/po-save.js';

const row = (tid, vno, itemId, qty) => ({
  TransactionID: tid, VoucherNo: vno, VoucherDate: new Date('2026-12-05T00:00:00Z'),
  CreatedDate: new Date('2026-12-05T13:11:34.523Z'), ItemID: String(itemId), PurchaseOrderQuantity: qty,
});
const PO04290 = [row('76777', 'PO04290_26_27', 4148, 700)];
const prepared = (lines, allow = []) => ({ supplier: { ledgerId: 7888 }, lines, allowDuplicateOf: allow });

test('the same items and quantities, in any order, match', () => {
  assert.deepEqual(matchingPos([{ itemId: 4148, poQty: 700 }], PO04290), [{
    transactionId: '76777', voucherNo: 'PO04290_26_27', voucherDate: '2026-12-05', savedAt: '2026-12-05 13:11',
  }]);
  const two = [row('1', 'PO1', 10, 5.5), row('1', 'PO1', 20, 80)];
  assert.equal(matchingPos([{ itemId: 20, poQty: 80.001 }, { itemId: 10, poQty: 5.5 }], two).length, 1);
});

test('another quantity, a line more or a line fewer is a different PO', () => {
  assert.equal(matchingPos([{ itemId: 4148, poQty: 750 }], PO04290).length, 0);
  assert.equal(matchingPos([{ itemId: 4148, poQty: 700 }, { itemId: 9, poQty: 1 }], PO04290).length, 0);
  const two = [row('1', 'PO1', 4148, 700), row('1', 'PO1', 20, 80)];
  assert.equal(matchingPos([{ itemId: 4148, poQty: 700 }], two).length, 0);
});

test('looked for in the last 7 days, same supplier; a PO the buyer confirmed is let through', async () => {
  assert.equal(DUPLICATE_PO_DAYS, 7);
  let seen;
  const run = async (text, params) => { seen = { text, params }; return PO04290; };
  const dups = await duplicatePos(run, prepared([{ itemId: 4148, poQty: 700 }]));
  assert.equal(dups[0].voucherNo, 'PO04290_26_27');
  assert.equal(seen.params.ledgerId.value, 7888);
  assert.match(seen.text, /IsDeletedTransaction,0\) = 0/);
  assert.deepEqual(await duplicatePos(run, prepared([{ itemId: 4148, poQty: 700 }], ['PO04290_26_27'])), []);
});

test('refused with a 409 naming the PO it repeats', async () => {
  const run = async () => PO04290;
  await assert.rejects(refuseDuplicate(run, prepared([{ itemId: 4148, poQty: 700 }])), (err) => {
    assert.ok(err instanceof DuplicatePo);
    assert.equal(err.status, 409);
    assert.equal(err.code, 'DUPLICATE_PO');
    assert.match(err.message, /PO04290_26_27 \(saved 2026-12-05 13:11\)/);
    return true;
  });
});

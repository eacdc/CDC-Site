/**
 * A remark per PO line (Manu, 14 Dec 2026), on a new PO and an edit: stored
 * where the ERP's own PO screen keeps one, ItemTransactionDetail.Remark
 * (nvarchar 512; "SAKATA PRIME" on PO04483_26_27).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { erpRows, lineRemark, LINE_REMARK_MAX } from '../services/po-save.js';
import { editSummary } from '../services/po-edit.js';

const prepared = (remark) => ({
  supplier: { ledgerId: 6846, name: 'Supplier', gstin: '19AAAAA0000A1Z5' },
  deliveryAddress: 'Tangra',
  header: { paymentTerms: 'Payment in 30 Days', transport: 'By Road', division: 'COM', currency: 'INR', purchaseReference: '' },
  lines: [{
    itemId: 4266, itemGroupId: 14, stockUnit: 'Sheet', purchaseUnit: 'Sheet', qty: 231, stockQty: 231, poQty: 231,
    qtyPerPack: 100, packs: 2, rate: 42, amount: 9702, gstPct: 18, cgst: 873.18, sgst: 873.18, igst: 0, net: 11448.36,
    productHsnId: 172, expectedDate: '2026-12-20', remark, reqRefs: [],
  }],
  totals: { basic: 9702, cgst: 873.18, sgst: 873.18, igst: 0, tax: 1746.36, net: 11448.36, wordsErp: 'x' },
});
const at = { userId: 9, voucherDate: new Date('2026-12-14T00:00:00Z'), fYear: '2026-2027', now: new Date() };

test('the remark goes to the line\'s Remark column; none leaves it empty, as before', () => {
  assert.equal(erpRows(prepared('SAKATA PRIME'), at).details[0].Remark, 'SAKATA PRIME');
  assert.equal(erpRows(prepared(''), at).details[0].Remark, '');
  assert.equal(erpRows(prepared(undefined), at).details[0].Remark, '');
  assert.equal(erpRows(prepared('x'), at).details[0].ItemNarration, '', 'ItemNarration stays empty, as on the ERP\'s POs');
});

test('one line of text, at most what the column holds', () => {
  assert.equal(lineRemark('  printed carton\n  colour black  '), 'printed carton colour black');
  assert.equal(lineRemark(null), '');
  assert.equal(LINE_REMARK_MAX, 512);
  assert.equal(lineRemark('a'.repeat(600)).length, 512);
});

test('an edit records a changed remark', () => {
  const before = { supplierLedgerId: 1, lines: [{ itemId: 4266, qty: 231, rate: 42, expectedDate: '2026-12-20', remark: 'UNITED' }] };
  assert.deepEqual(editSummary(before, { lines: [{ itemId: 4266, itemCode: 'P00797', qty: 231, rate: 42, expectedDate: '2026-12-20', remark: 'SAKATA NEO' }] }),
    ['P00797 remark "UNITED" -> "SAKATA NEO"']);
  assert.deepEqual(editSummary(before, { lines: [{ itemId: 4266, itemCode: 'P00797', qty: 231, rate: 42, expectedDate: '2026-12-20', remark: 'UNITED' }] }), []);
});

test('editing reads each line\'s remark, the PDF reads it, and an old screen sending none keeps it', () => {
  const edit = readFileSync(new URL('../services/po-edit.js', import.meta.url), 'utf8');
  assert.equal((edit.match(/D\.Remark/g) || []).length, 2, 'loadPoForEdit and poForPrint');
  const save = readFileSync(new URL('../services/po-save.js', import.meta.url), 'utf8');
  assert.match(save, /lineRemark\(l\.remark === undefined && kept \? kept\.remark : l\.remark\)/);
});

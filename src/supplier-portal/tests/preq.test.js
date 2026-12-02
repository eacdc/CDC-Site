/**
 * What a Create PO purchase requisition writes to the ERP, set against
 * PREQ00668_26_27 - saved by the ERP's own screen on 2 Dec 2026 from six
 * indents of J09452_26_27 - and PREQ00660_26_27, whose line 2 merges two jobs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { preqRows, stockInPurchaseUnit } from '../services/preq.js';
import { VOUCHER_PREFIX, VOUCHER, formatVoucherNo } from '../config/constants.js';

const now = new Date('2026-12-02T16:39:40.423Z');
const voucherDate = new Date('2026-12-02T00:00:00Z');

function prepared() {
  return {
    remark: '',
    lines: [
      {
        itemId: 3830, itemGroupId: 14, itemCode: 'P00018', itemName: 'Gloss Art, 128 GSM', stockUnit: 'Sheet',
        qty: 663, indentQty: 663, expectedDate: '2026-12-02', stock: 28725,
        stockInPurchaseUnit: stockInPurchaseUnit(28725, { stockUnit: 'Sheet', purchaseUnit: 'Kg', sizeL: 915, sizeW: 585, gsm: 128 }),
        indents: [{ indentLineId: '131023', indentNo: 'IND02258_26_27', jobContentsId: '27720', jobRef: 'J09452_26_27[3_7]', qty: 663 }],
      },
      {
        itemId: 3838, itemGroupId: 14, itemCode: 'P00026', itemName: 'Gloss Art, 170 GSM', stockUnit: 'Sheet',
        qty: 3987, indentQty: 3987, expectedDate: '2026-12-02', stock: 0, stockInPurchaseUnit: 0,
        indents: [
          { indentLineId: '1', indentNo: 'IND1', jobContentsId: '27863', jobRef: 'J09535_26_27[1_1]', qty: 2000 },
          { indentLineId: '2', indentNo: 'IND2', jobContentsId: '27864', jobRef: 'J09536_26_27[1_1]', qty: 1987 },
        ],
      },
    ],
  };
}

test('the PREQ number has the ERP form', () => {
  assert.equal(VOUCHER_PREFIX[VOUCHER.PURCHASE_REQUISITION], 'PREQ');
  assert.equal(formatVoucherNo(VOUCHER.PURCHASE_REQUISITION, 669, '_26_27'), 'PREQ00669_26_27');
});

test('stock in the purchase unit is copied as PREQ00668 has it', () => {
  assert.equal(prepared().lines[0].stockInPurchaseUnit, 1968.099);
  assert.equal(stockInPurchaseUnit(10850, { stockUnit: 'Sheet', purchaseUnit: 'Kg', sizeL: 915, sizeW: 635, gsm: 80 }), 504.33);
  assert.equal(stockInPurchaseUnit(120, { stockUnit: 'Kg', purchaseUnit: 'Kg' }), 120);
});

test('the header is written as PREQ00668', () => {
  const { header } = preqRows(prepared(), { userId: 9, voucherDate, fYear: '2026-2027', now });
  assert.equal(header.VoucherID, -9);
  assert.equal(header.VoucherPrefix, 'PREQ');
  assert.equal(header.LedgerID, 0);
  assert.equal(header.TotalQuantity, 663 + 3987);
  assert.equal(header.NetAmount, 0);
  assert.equal(header.TermsOfPayment, ' ');
  assert.equal(header.Narration, '');
  assert.equal(header.FYear, '2026-2027');
  assert.equal(header.CreatedBy, 9);
  assert.equal(header.VoucherDate, voucherDate);
});

test('a line is written as PREQ00668 line 6', () => {
  const d = preqRows(prepared(), { userId: 9, voucherDate, fYear: '2026-2027', now }).details[0];
  assert.equal(d.TransID, 1);
  assert.equal(d.ItemGroupID, 14);
  assert.equal(d.ItemID, 3830);
  assert.equal(d.RequiredQuantity, 663);
  assert.equal(d.StockUnit, 'Sheet');
  assert.equal(d.PurchaseUnit, ' ');
  assert.equal(d.RefJobBookingJobCardContentsID, '27720');
  assert.equal(d.RefJobCardContentNo, 'J09452_26_27[3_7]');
  assert.equal(d.CurrentStockInStockUnit, 28725);
  assert.equal(d.CurrentStockInPurchaseUnit, 1968.099);
  assert.equal(d.IsVoucherItemApproved, 1);
  assert.equal(d.VoucherItemApprovedBy, 2);
  assert.equal(d.IsAuditApproved, 1);
  assert.equal(d.RequisitionTransactionID, 0);
  assert.equal(d.JobBookingJobCardContentsID, 0);
  assert.deepEqual(d.ExpectedDeliveryDate, new Date('2026-12-02T00:00:00Z'));
});

test('two jobs on one line: IDs glued, numbers with commas, as PREQ00660 line 2', () => {
  const d = preqRows(prepared(), { userId: 9, voucherDate, fYear: '2026-2027', now }).details[1];
  assert.equal(d.TransID, 2);
  assert.equal(d.RefJobBookingJobCardContentsID, '2786327864');
  assert.equal(d.RefJobCardContentNo, 'J09535_26_27[1_1],J09536_26_27[1_1]');
  assert.equal(d.RequiredQuantity, 3987);
});

test('the remark goes to Narration', () => {
  const p = { ...prepared(), remark: 'Urgent for J09452' };
  assert.equal(preqRows(p, { userId: 9, voucherDate, fYear: '2026-2027', now }).header.Narration, 'Urgent for J09452');
});

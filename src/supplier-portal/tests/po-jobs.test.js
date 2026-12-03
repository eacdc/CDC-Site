/**
 * The job and client of a PO line typed without a requisition (Manu,
 * 3 Dec 2026): optional; a job sets the client. Set against PO04232_26_27,
 * whose line 3 the ERP's own screen wrote for J09200_26_27[8_8], Wavelength
 * Communications.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { erpRows, lineJobAndClient } from '../services/po-save.js';

const GIFT_BOX = {
  jobContentsId: 27373, jobRef: 'J09200_26_27[8_8]', jobNo: 'J09200_26_27', jobName: 'Gift Box',
  contentName: 'Fitment 1', clientId: 8493, clientName: 'Wavelength Communications', open: true, deleted: false,
};
const jobs = new Map([[27373, GIFT_BOX], [27000, { ...GIFT_BOX, jobContentsId: 27000, jobRef: 'J08000_26_27[1_1]', open: false }]]);
const clients = new Map([[8493, { clientId: 8493, name: 'Wavelength Communications' }], [6467, { clientId: 6467, name: 'Laborate' }]]);

test('a job sets the client, whatever client the screen sent', () => {
  const r = lineJobAndClient({ jobContentsId: 27373, clientId: 6467 }, { jobs, clients });
  assert.deepEqual(r, {
    job: { jobContentsId: 27373, jobRef: 'J09200_26_27[8_8]', jobName: 'Gift Box' },
    clientId: 8493, clientName: 'Wavelength Communications',
  });
});

test('a client alone; neither is fine too', () => {
  assert.deepEqual(lineJobAndClient({ clientId: 6467 }, { jobs, clients }), { job: null, clientId: 6467, clientName: 'Laborate' });
  assert.deepEqual(lineJobAndClient({}, { jobs, clients }), { job: null, clientId: null, clientName: null });
});

test('an unknown or closed job, or a ledger that is not a client, is refused', () => {
  assert.match(lineJobAndClient({ jobContentsId: 1 }, { jobs, clients, label: 'P03217' }).problem, /^P03217: the job chosen is not in the ERP/);
  assert.match(lineJobAndClient({ jobContentsId: 27000 }, { jobs, clients }).problem, /J08000_26_27\[1_1\] is closed/);
  assert.match(lineJobAndClient({ clientId: 6846 }, { jobs, clients }).problem, /not a client ledger/);
});

test('an edited PO keeps a job closed since, and a client no longer listed', () => {
  const kept = { job: { jobContentsId: 27000 }, clientId: 999, clientName: 'Old client' };
  assert.equal(lineJobAndClient({ jobContentsId: 27000 }, { jobs, clients, kept }).job.jobRef, 'J08000_26_27[1_1]');
  assert.deepEqual(lineJobAndClient({ clientId: 999 }, { jobs, clients, kept: { clientId: 999, clientName: 'Old client' } }),
    { job: null, clientId: 999, clientName: 'Old client' });
});

test('the job is written on the line as PO04232 line 3', () => {
  const p = {
    supplier: { ledgerId: 6846 }, deliveryAddress: 'x',
    header: { paymentTerms: 'Payment in 30 Days', transport: 'By Road', division: 'COM', currency: 'INR' },
    lines: [{
      itemId: 3828, itemGroupId: 14, stockUnit: 'Sheet', purchaseUnit: 'Kg', qty: 500, stockQty: 500, poQty: 74.32,
      qtyPerPack: 100, packs: 5, rate: 80, amount: 5945.6, gstPct: 18, cgst: 535.1, sgst: 535.1, igst: 0, net: 7015.8,
      expectedDate: '2026-12-05', clientId: 8493, reqRefs: [],
      job: { jobContentsId: 27373, jobRef: 'J09200_26_27[8_8]' },
    }],
    totals: { basic: 5945.6, cgst: 535.1, sgst: 535.1, igst: 0, tax: 1070.2, net: 7015.8, wordsErp: 'x' },
  };
  const d = erpRows(p, { userId: 9, voucherDate: new Date(), fYear: '2026-2027', now: new Date() }).details[0];
  assert.equal(d.ClientID, 8493);
  assert.equal(d.RefJobBookingJobCardContentsID, '27373');
  assert.equal(d.RefJobCardContentNo, 'J09200_26_27[8_8]');
  assert.equal(d.RequisitionTransactionID, 0);
  assert.equal(d.RequiredQuantity, 0);
  assert.equal(d.JobBookingID, 0, 'the ERP leaves JobBookingID 0 on every PO line');
});

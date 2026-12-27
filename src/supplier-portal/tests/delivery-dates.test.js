/** From Claude's answers to records, the promise history, and what goes to a group. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { toReadings, buildPrompt } from '../services/delivery-dates/read.js';
import { currentPromises, promiseSummary, validDate, groupPos } from '../services/delivery-dates/promised.js';
import { planMessages, mayHaveGone } from '../services/delivery-dates/send.js';
import { buildPoPdf, poPdfName } from '../services/delivery-dates/po-pdf.js';
import { MaytapiError } from '../services/delivery-dates/whatsapp.js';

const group = { _id: 'g@g.us', name: 'CDC x A K Trading', people: [{ id: 's', role: 'SUPPLIER' }, { id: 'c', role: 'CDC' }] };
const pos = [
  { site: 'KOL', transactionId: 1, voucherNo: 'PO04321_26_27', poDate: '2026-12-20', lines: [{ itemId: 11, itemName: 'FBB 230', qty: 1000, unit: 'KG' }] },
  { site: 'KOL', transactionId: 2, voucherNo: 'PO04322_26_27', poDate: '2026-12-20', lines: [{ itemId: 21, itemName: 'Art 130', qty: 5, unit: 'KG' }, { itemId: 22, itemName: 'Art 150', qty: 5, unit: 'KG' }] },
];
const msg = (msgId, text, extra = {}) => ({ msgId, text, ts: new Date('2026-12-26T06:00:00Z'), type: 'text', senderId: 's', senderName: 'Rajesh', fromMe: false, ...extra });
const answer = (a) => ({ message: 1, po: 1, items: [], coversWholePo: false, date: '2026-12-28', meaning: 'DELIVERY', partial: false, ...a });
const read = (fresh, answers, quoted = []) => toReadings({ group, pos, fresh, answers, quotedById: new Map(quoted.map((q) => [q.msgId, q])) });

test('a clear promise has no reason to stop it', () => {
  const [r] = read([msg('a', 'PO04321 28 Dec')], [answer()]);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.po, { site: 'KOL', transactionId: 1, voucherNo: 'PO04321_26_27', itemIds: [11] });
});

test('CDC\'s own message is never a promise, whatever Claude says', () => {
  assert.equal(read([msg('a', 'PO04321 28 Dec', { senderId: 'c' })], [answer()]).length, 0);
  assert.equal(read([msg('a', 'PO04321 28 Dec', { fromMe: true })], [answer()]).length, 0);
});

test('a message Claude passed over is not lost when it names a PO and a date', () => {
  const [r] = read([msg('a', 'PO04321 28 Dec')], []);
  assert.equal(r.date, '2026-12-28');
  assert.match(r.reasons[0], /may not be a delivery promise/);
  assert.equal(read([msg('a', 'Good morning')], []).length, 0);
});

test('voice messages go to a person, with no date', () => {
  const [r] = read([msg('v', '[voice message]', { type: 'ptt' })], []);
  assert.equal(r.date, null);
  assert.match(r.reasons[0], /listen/);
});

test('a promise with no workable date still reaches the list', () => {
  const [r] = read([msg('a', 'PO04321 next week')], [answer({ date: null })]);
  assert.equal(r.date, null);
  assert.equal(r.po.transactionId, 1);
});

test('answers about messages or POs that do not exist are harmless', () => {
  assert.equal(read([msg('a', 'hello')], [answer({ message: 9 })]).length, 0);
  const [r] = read([msg('a', '28 Dec')], [answer({ po: 77 })]);
  assert.equal(r.po, undefined);
  assert.ok(r.reasons.length);
});

test('two POs without a clear match stay two readings; the same one twice is one', () => {
  const two = read([msg('a', 'both 28 Dec')], [answer({ po: null }), answer({ po: null })]);
  assert.equal(new Set(two.map((r) => r.key)).size, 2);
  assert.equal(read([msg('a', 'PO04321 28 Dec')], [answer(), answer()]).length, 1);
});

test('the prompt carries the POs, who spoke and what was replied to', () => {
  const text = buildPrompt({ group, pos, earlier: [msg('q', 'Date for PO04321?', { senderId: 'c', senderName: 'Bikram' })], fresh: [msg('a', '28 Dec', { quotedMsgId: 'q' })], quotedById: new Map([['q', msg('q', 'Date for PO04321?')]]) });
  assert.match(text, /P1\. PO04321_26_27 \(Kolkata\)/);
  assert.match(text, /Bikram \(CDC\)/);
  assert.match(text, /#1 .*Rajesh \(supplier\), replying to "Date for PO04321\?": 28 Dec/);
});

test('the newest promise counts, and moves are counted', () => {
  const row = (itemId, date, saidAt) => ({ transactionId: 1, itemId, date, source: 'TYPED', saidAt, createdAt: saidAt });
  const now = currentPromises([row(1, '2026-12-30', '2026-12-22'), row(1, '2026-12-28', '2026-12-20'), row(2, '2026-12-28', '2026-12-20'), row(1, '2026-12-30', '2026-12-23')]);
  assert.equal(now.get('1:1').date, '2026-12-30');
  assert.equal(now.get('1:1').changes, 1);
  assert.equal(now.get('1:1').first, '2026-12-28');
  assert.deepEqual(promiseSummary(now, 1), { from: '2026-12-28', to: '2026-12-30', items: 2, changes: 1 });
  assert.equal(promiseSummary(now, 11), null);
  assert.equal(validDate('2026-02-30'), false);
});

test('an item on two ERP lines is one, open while either is', () => {
  const r = (extra) => ({ TransactionID: 5, PoVoucherNo: 'PO1', PoDate: '2026-12-01T00:00:00Z', ItemID: 9, PurchaseOrderQuantity: 10, LedgerID: 1, IsCompleted: true, ...extra });
  const [po] = groupPos('KOL', [r(), r({ IsCompleted: false })]);
  assert.equal(po.lines.length, 1);
  assert.equal(po.lines[0].qty, 20);
  assert.equal(po.lines[0].closed, false);
});

test('what a group is sent', () => {
  const sent = (groupId, kind, status = 'SENT') => ({ groupId, kind, status });
  assert.deepEqual(planMessages('SAVED', 'A', []), [{ groupId: 'A', kind: 'PO' }]);
  assert.deepEqual(planMessages('SAVED', null, []), []);
  assert.deepEqual(planMessages('EDITED', 'A', [sent('A', 'PO')]), [{ groupId: 'A', kind: 'REVISED' }]);
  assert.deepEqual(planMessages('EDITED', 'A', [sent('A', 'PO', 'DROPPED')]), [{ groupId: 'A', kind: 'PO' }], 'never reached them, so not a revision');
  assert.deepEqual(planMessages('DELETED', null, []), [], 'nothing to cancel');
  assert.deepEqual(planMessages('DELETED', null, [sent('A', 'PO')]), [{ groupId: 'A', kind: 'CANCELLED' }]);
  assert.deepEqual(planMessages('EDITED', 'B', [sent('A', 'PO')]), [{ groupId: 'A', kind: 'CANCELLED' }, { groupId: 'B', kind: 'PO' }], 'supplier changed');
  assert.deepEqual(planMessages('EDITED', null, [sent('A', 'PO')]), [{ groupId: 'A', kind: 'CANCELLED' }], 'moved to a supplier with no group');
  assert.deepEqual(planMessages('RESEND', 'A', [sent('A', 'PO')]), [{ groupId: 'A', kind: 'PO' }]);
  assert.deepEqual(planMessages('RESEND', 'A', [sent('A', 'PO'), sent('A', 'REVISED')]), [{ groupId: 'A', kind: 'REVISED' }]);
});

test('silence is not taken for a failure, so a PO is not sent twice', () => {
  assert.equal(mayHaveGone(new Error('aborted')), true);
  assert.equal(mayHaveGone(new MaytapiError('x', 500)), true);
  assert.equal(mayHaveGone(new MaytapiError('x', 400)), false);
  assert.equal(mayHaveGone(new MaytapiError('x', 429)), false);
});

export const samplePo = (n) => ({
  voucherNo: 'PO04321_26_27', voucherDate: '2026-12-26', deliveryAddress: 'M.J. Industrial Park, Nh-6 Bombay Road, Howrah - 711322',
  supplier: { name: 'A K Trading Paper Pvt Ltd', gstin: '19ABCDE1234F1Z5', state: 'West Bengal' },
  paymentTerms: 'Payment in 30 Days', transport: 'By Road', purchaseReference: '', preparedBy: 'Bikram', intraState: true,
  totals: { quantity: 1000 * n, basic: 80000 * n, cgst: 4800 * n, sgst: 4800 * n, igst: 0, net: 89600.4 * n },
  lines: Array.from({ length: n }, (_, i) => ({
    itemCode: `PB${i + 100}`, itemName: `FBB Cyber XL 230 GSM 635 x 915 MM – ITC`, hsnCode: '48109200', poQty: 1000, stockQty: i % 2 ? null : 7480, stockUnit: 'SHEET',
    purchaseUnit: 'KG', rate: 80, amount: 80000, expectedDate: '2026-12-30', remark: i ? '' : 'Grain direction must be along 915 ₹',
    cgstPct: 6, sgstPct: 6, igstPct: 0, cgst: 4800, sgst: 4800, igst: 0, net: 89600,
  })),
});

test('the PDF is made, long POs run over pages, and odd characters do not break it', async () => {
  const ref = { company: { name: 'CDC Printers Pvt. Ltd.', lines: ['45, Radhanath Chowdhury Road, Kolkata', 'Phone 1 · a@b.c'], state: 'West Bengal', gstin: 'X' }, terms: ['1. Terms “quoted” — long. '.repeat(12)] };
  const one = await PDFDocument.load(await buildPoPdf(samplePo(2), ref));
  assert.equal(one.getPageCount(), 1);
  assert.ok((await PDFDocument.load(await buildPoPdf(samplePo(40), ref, { revised: true }))).getPageCount() > 1);
  assert.equal(poPdfName('PO04321_26_27', 'REVISED'), 'PO04321_26_27-revised.pdf');
});

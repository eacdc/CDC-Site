/**
 * The Purchase orders tab offers each PO's signed approval page(s) for
 * download (Manu, 7 Dec 2026), named after the PO.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { signedPageFileName, signedPagesByPo } from '../services/po-orders.js';

const image = (contentType, fileName = 'IMG_2041.JPG') => ({ key: 'supplier-portal/po-approvals/KOL/x', contentType, fileName });

test('the file is named after the PO, with the type it was uploaded as', () => {
  const doc = { _id: 'a1b2c3d4e5f6', erp: { voucherNo: 'PO04290_26_27' }, approval: { signedImage: image('image/jpeg') } };
  assert.equal(signedPageFileName(doc), 'PO04290_26_27-signed-approval.jpg');
  doc.approval.signedImage = image('application/pdf', 'scan.pdf');
  assert.equal(signedPageFileName(doc), 'PO04290_26_27-signed-approval.pdf');
  doc.approval.signedImage = image('', 'photo.PNG');
  assert.equal(signedPageFileName(doc), 'PO04290_26_27-signed-approval.png', 'from the uploaded name when the type is missing');
});

test('an edit\'s page says so, with the day; a PO not numbered yet goes by its reference', () => {
  const edit = {
    _id: 'x', kind: 'EDIT', editOf: { voucherNo: 'PO04100_26_27' },
    approval: { approvedAt: new Date('2026-12-05T09:30:00Z'), signedImage: image('image/png') },
  };
  assert.equal(signedPageFileName(edit), 'PO04100_26_27-signed-approval-edit-2026-12-05.png');
  const waiting = { _id: '6650f00ddeadbeef00abc123', approval: { signedImage: image('image/webp') } };
  assert.equal(signedPageFileName(waiting), 'ref-ABC123-signed-approval.webp');
});

test('pages grouped by PO, the PO\'s own and its edits\', oldest first; none without a stored file', () => {
  const byTid = signedPagesByPo([
    { _id: 'e2', kind: 'EDIT', erp: { transactionId: 501 }, approval: { approvedAt: '2026-12-06T10:00:00Z', signedImage: { key: 'k2' } } },
    { _id: 'c1', erp: { transactionId: 501 }, approval: { approvedAt: '2026-12-01T10:00:00Z', signedImage: { key: 'k1' } } },
    { _id: 'c3', erp: { transactionId: 502 }, approval: { approvedAt: '2026-12-02T10:00:00Z', signedImage: {} } },
    { _id: 'c4', erp: {}, approval: { signedImage: { key: 'k4' } } },
  ]);
  assert.deepEqual(byTid.get(501).map((p) => [p.id, p.edit]), [['c1', false], ['e2', true]]);
  assert.equal(byTid.has(502), false);
  assert.equal(byTid.size, 1);
});

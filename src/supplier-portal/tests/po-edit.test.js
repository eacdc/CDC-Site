/**
 * Editing a PO in the ERP: what the audit records, and what the checks keep.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { editSummary, editBasis } from '../services/po-edit.js';
import { rateIsKept } from '../services/po-save.js';

const before = {
  supplierLedgerId: 6846,
  lines: [
    { itemId: 4266, qty: 231, rate: 42, expectedDate: '2026-11-21', clientId: 8729, requisition: { requisitionTransactionId: 74093 } },
    { itemId: 4089, qty: 617, rate: 16.32, expectedDate: '2026-11-21', clientId: 9891, requisition: null },
  ],
};

test('the audit lists every change, line by line', () => {
  const changes = editSummary(before, {
    lines: [
      { itemId: 4266, itemCode: 'P00797', qty: 300, rate: 42, expectedDate: '2026-11-25' },
      { itemId: 3830, itemCode: 'P00018', qty: 1000, rate: 79.5, expectedDate: '2026-11-25' },
    ],
  });
  assert.deepEqual(changes, [
    'P00797 qty 231 -> 300',
    'P00797 expected 2026-11-21 -> 2026-11-25',
    'added P00018: 1000 at 79.5',
    'removed item 4089',
  ]);
});

test('an unchanged line records no change', () => {
  assert.deepEqual(editSummary(before, { lines: [{ itemId: 4266, itemCode: 'P00797', qty: 231, rate: 42, expectedDate: '2026-11-21' }, { itemId: 4089, itemCode: 'X', qty: 617, rate: 16.32, expectedDate: '2026-11-21' }] }), []);
});

test('a new supplier is the first change recorded (Manu, 10 Dec 2026)', () => {
  const was = { ...before, supplier: { name: 'Krishna Vanijya Pvt Ltd' } };
  const changes = editSummary(was, {
    supplier: { ledgerId: 7001, name: 'Paramount Papers' },
    lines: [{ itemId: 4266, itemCode: 'P00797', qty: 231, rate: 40, expectedDate: '2026-11-21' }, { itemId: 4089, itemCode: 'X', qty: 617, rate: 16.32, expectedDate: '2026-11-21' }],
  });
  assert.deepEqual(changes, ['supplier Krishna Vanijya Pvt Ltd -> Paramount Papers', 'P00797 rate 42 -> 40']);
  assert.deepEqual(editSummary(was, { supplier: { ledgerId: 6846, name: 'same' }, lines: [] }).filter((c) => c.startsWith('supplier')), []);
});

test('a line left at its rate keeps it only while the PO keeps its supplier', () => {
  const kept = before.lines[0];
  assert.equal(rateIsKept({ kept, rate: 42, supplierChanged: false }), true);
  assert.equal(rateIsKept({ kept, rate: 42, supplierChanged: true }), false, 'the rate was agreed with the old supplier');
  assert.equal(rateIsKept({ kept, rate: 43, supplierChanged: false }), false);
  assert.equal(rateIsKept({ kept: null, rate: 42, supplierChanged: false }), false, 'a new line');
});

test('the edit writes the supplier to the PO header', () => {
  const source = readFileSync(new URL('../services/po-edit.js', import.meta.url), 'utf8');
  assert.match(source, /UPDATE ItemTransactionMain SET\s+LedgerID = @ledgerId,/);
  assert.doesNotMatch(source, /supplier of a PO cannot be changed/);
});

test('the checks see each line as it stands, by item', () => {
  const basis = editBasis(before);
  assert.equal(basis.supplierLedgerId, 6846);
  assert.equal(basis.linesByItem.get(4266).rate, 42);
  assert.equal(basis.linesByItem.get(4266).requisition.requisitionTransactionId, 74093);
  assert.equal(basis.linesByItem.get(1), undefined);
});

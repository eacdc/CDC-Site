/**
 * 7 Dec 2026: Bikram's edits of PO04320 needed approval; after the signed
 * page was uploaded each failed with "PO04320_26_27 cannot be changed any
 * more. An edit of it is waiting for approval." - the edit being saved was
 * the one waiting. An edit must not lock its own PO; any other pending edit
 * still does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pendingEditsFilter } from '../services/po-edit.js';

test('the edit being saved is left out of the pending edits that lock its PO', () => {
  const filter = pendingEditsFilter('KOL', [77030], 'edit-being-saved');
  assert.deepEqual(filter._id, { $ne: 'edit-being-saved' });
  assert.deepEqual(filter.status, { $in: ['AWAITING_APPROVAL', 'SAVE_FAILED'] });
  assert.equal(filter.kind, 'EDIT');
  assert.deepEqual(filter['erp.transactionId'], { $in: [77030] });
});

test('a new edit or a delete still sees every pending edit', () => {
  assert.equal('_id' in pendingEditsFilter('KOL', [77030]), false);
});

test('saving an approved edit loads its PO without counting itself', () => {
  const source = readFileSync(new URL('../services/po-orders.js', import.meta.url), 'utf8');
  assert.match(source, /loadPoForEdit\(site, doc\.erp\.transactionId, \{ exceptEdit: doc\._id \}\)/);
});

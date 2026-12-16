/**
 * Deleting quote lines from the Item master list: a new record, never a change
 * to the quote, and a line counts as deleted when it or its whole quote was.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { quoteRemovalSchema, lockModel, removalsByQuote, isRemoved } from '../models/proposals.js';

const conn = mongoose.createConnection();
conn.set('bufferCommands', false);
const Removal = lockModel(conn.model('TestQuoteRemoval', quoteRemovalSchema.clone()));
const REFUSED = /only takes new records/;
const id = new mongoose.Types.ObjectId();

test('a deletion record cannot be changed or taken back by deleting it', async () => {
  await assert.rejects(Removal.updateOne({ _id: id }, { $set: { lineNo: 3 } }), REFUSED);
  await assert.rejects(Removal.deleteOne({ _id: id }), REFUSED);
  assert.throws(() => Removal.deleteMany({}), REFUSED);
});

test('a line is deleted on its own or with its whole quote', () => {
  const q1 = new mongoose.Types.ObjectId();
  const q2 = new mongoose.Types.ObjectId();
  const q3 = new mongoose.Types.ObjectId();
  const r = removalsByQuote([
    { autoQuoteId: q1, lineNo: 4 },
    { autoQuoteId: q1, lineNo: 7 },
    { autoQuoteId: q2, lineNo: null },
  ]);
  assert.equal(isRemoved(r, q1, 4), true);
  assert.equal(isRemoved(r, String(q1), 7), true, 'an id as text is the same quote');
  assert.equal(isRemoved(r, q1, 5), false);
  assert.equal(isRemoved(r, q2, 1), true, 'the whole quote');
  assert.equal(r.get(String(q2)).all, true);
  assert.equal(isRemoved(r, q3, 1), false, 'nothing deleted');
});

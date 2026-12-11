/**
 * Quote files uploaded on the review page (routes/quotes.js): their hash, and
 * whether the same file is already waiting or read.
 */

import crypto from 'node:crypto';
import { ensureSupplierPortalReady, QuoteDocument } from '../db/mongo.js';

export function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** An earlier upload of the same file that still stands, or null. A rejected or failed one does not. */
export async function sameFileUploaded(sha256) {
  await ensureSupplierPortalReady();
  const earlier = await QuoteDocument.findOne({ sha256 }).sort({ createdAt: -1 }).lean();
  if (!earlier || earlier.status === 'REJECTED' || earlier.extraction?.error) return null;
  return earlier;
}

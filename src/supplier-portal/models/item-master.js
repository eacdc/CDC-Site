/**
 * The supplier item master: what CDC buys, how it is classified, and every
 * rate a supplier has quoted for it.
 *
 *   sp_masterCategories  the allowed Group > Category > Sub Category. Only an
 *                        approver adds one; everyone else picks from it, so a
 *                        search by category finds every rate.
 *   sp_masterProducts    one product (generic name + manufacturer) and where
 *                        it sits in the categories.
 *   sp_masterRates       one quoted line: who quoted it, for which product, at
 *                        what rate, GSM, plant and date.
 *
 * Seeded once from the team's sheet (scripts/item-master/seed.mjs); quotes
 * read on Check are added on the review page's Item master tab,
 * and an approver corrects a rate by adding its replacement.
 *
 * APPEND-ONLY, like the proposals (models/proposals.js): inserts, nothing
 * else.
 */

import mongoose from 'mongoose';
import { appendOnly } from './proposals.js';

const { Schema } = mongoose;

export const PLANT_VALUES = ['KOL', 'AHM', 'NOT_STATED'];
export const FORMS = ['Reel', 'Sheet', 'Not stated'];
export const SUPPLY = ['Mill order', 'Ex-stock', 'Not stated'];

export const masterCategorySchema = new Schema({
  group: { type: String, required: true, trim: true },
  category: { type: String, required: true, trim: true },
  sub: { type: String, default: '', trim: true },
  addedBy: { type: String, required: true },
  note: String,
}, { collection: 'sp_masterCategories', timestamps: true });
masterCategorySchema.index({ group: 1, category: 1, sub: 1 }, { unique: true });
appendOnly(masterCategorySchema);

export const masterProductSchema = new Schema({
  genericName: { type: String, required: true, trim: true },
  manufacturer: { type: String, required: true, trim: true },
  group: { type: String, required: true },
  category: { type: String, required: true },
  sub: { type: String, default: '' },
  /** Upper-cased, spaces and punctuation folded: what a repeat line is matched on. */
  key: { type: String, required: true },
  addedBy: { type: String, required: true },
}, { collection: 'sp_masterProducts', timestamps: true });
masterProductSchema.index({ key: 1, manufacturer: 1, group: 1, category: 1, sub: 1 }, { unique: true });
masterProductSchema.index({ group: 1, category: 1, sub: 1 });
appendOnly(masterProductSchema);

export const masterRateSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: 'SpMasterProduct', required: true, index: true },
  supplier: { type: String, required: true, trim: true },
  supplierItemName: { type: String, required: true, trim: true },
  /** `key` of the supplier's own name for it, so the same line next time is recognised. */
  supplierItemKey: { type: String, required: true, index: true },
  description: String,
  form: { type: String, enum: FORMS, default: 'Not stated' },
  supply: { type: String, enum: SUPPLY, default: 'Not stated' },
  gsmText: String,
  gsmFrom: { type: Number, default: null },
  gsmTo: { type: Number, default: null }, // null with gsmFrom set: "and above"
  uom: { type: String, default: null },
  rate: { type: Number, default: null },
  /** The rate per KG: the KG rate itself, or a per-MT rate / 1000. Null for anything else. */
  ratePerKg: { type: Number, default: null },
  rateText: String,
  plant: { type: String, enum: PLANT_VALUES, required: true },
  quoteDate: { type: Date, default: null },
  validTill: { type: Date, default: null },
  sourceFile: String,
  /** The quote the run read, when it came through the portal; with lineNo, one rate per quote line. */
  autoQuoteId: { type: Schema.Types.ObjectId, default: null },
  lineNo: { type: Number, default: null },
  source: { type: String, enum: ['SHEET', 'QUOTE', 'CORRECTION'], required: true },
  /**
   * A correction: an approver's replacement for a rate that was wrong. The
   * rate it replaces stays as it was; `currentRates` leaves it out. A
   * withdrawn correction takes the rate out of search altogether.
   */
  replaces: { type: Schema.Types.ObjectId, default: null, index: true },
  withdrawn: { type: Boolean, default: false },
  note: String,
  sheetLineId: { type: Number, default: null },
  addedBy: { type: String, required: true },
}, { collection: 'sp_masterRates', timestamps: true });
masterRateSchema.index({ autoQuoteId: 1, lineNo: 1 }, { unique: true, partialFilterExpression: { source: 'QUOTE' } });
masterRateSchema.index({ plant: 1, gsmFrom: 1 });
appendOnly(masterRateSchema);

/** The rates that stand: none an approver replaced, and no withdrawal. */
export function currentRates(rates) {
  const replaced = new Set(rates.filter((r) => r.replaces).map((r) => String(r.replaces)));
  return rates.filter((r) => !replaced.has(String(r._id)) && !r.withdrawn);
}

/** One spelling for matching: upper case, anything but letters and digits as one space. */
export function nameKey(s) {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

/**
 * A group, category or sub category, typed or picked, as a test on a name.
 * When it is one of the names (any case) only that name passes; otherwise any
 * name containing it does, so "gloss" finds "Gloss" and "Matt Gold / Silver"
 * finds itself, while "coat" finds every coating.
 */
export function levelFilter(value, names) {
  const v = nameKey(value);
  if (!v) return () => true;
  const exact = [...names].some((n) => nameKey(n) === v);
  return (name) => (exact ? nameKey(name) === v : nameKey(name).includes(v));
}

/** The rate per KG, where the unit allows it. */
export function perKg(rate, uom) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  const u = String(uom || '').toUpperCase();
  if (u === 'KG' || u === 'KGS') return rate;
  if (u === 'MT' || u === 'TON' || u === 'TONNE') return Math.round((rate / 1000) * 100) / 100;
  return null;
}

/**
 * GSM as printed -> numbers. "190-400", "54/57", "100 & ABOVE", "90+AB",
 * "ALL GSM". A range is its lowest and highest number; "and above" has no top.
 */
export function parseGsm(text) {
  const t = String(text ?? '').toUpperCase().replace(/\s+/g, '');
  if (!t || t === 'NONE' || t === 'ALLGSM') return { gsmFrom: null, gsmTo: null };
  const above = t.match(/^(\d+)(?:&|\+)(?:ABOVE|ABV|AB)$/);
  if (above) return { gsmFrom: Number(above[1]), gsmTo: null };
  if (/^\d+(?:[-/]\d+)*$/.test(t)) {
    const n = t.split(/[-/]/).map(Number);
    return { gsmFrom: Math.min(...n), gsmTo: Math.max(...n) };
  }
  return { gsmFrom: null, gsmTo: null };
}

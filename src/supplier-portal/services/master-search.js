/**
 * Searching the supplier item master: every rate any supplier quoted for
 * what was asked, cheapest first.
 *
 * A search is plain words - "fbb 280 gsm kolkata", "main glue for uncoated",
 * "bopp gloss lamination film" - and, optionally, the same things picked from
 * lists. The words are read as:
 *
 *   280 gsm / 280gsm         a GSM: rates whose range covers it
 *   kolkata / ahmedabad      a plant: that plant's rates, and those with no plant stated
 *   reel / sheet             that form, and those not stated
 *   anything else            must appear in the category, product, maker,
 *                            supplier's item name or description (every word)
 *
 * The master is a few thousand rates at most, so this reads them all and
 * filters in memory.
 */

import { ensureSupplierPortalReady, MasterProduct, MasterRate, SupplierCorrection } from '../db/mongo.js';
import { nameKey, currentRates, levelFilter } from '../models/item-master.js';
import { latestCorrections } from '../models/proposals.js';

/** Words that say nothing about the item ("bulk not specified" means: any bulk). */
const STOP = new Set(['FOR', 'THE', 'AND', 'OF', 'IN', 'WITH', 'A', 'AN', 'ANY', 'ALL', 'RATE', 'RATES', 'PRICE', 'PRICES',
  'QUOTE', 'QUOTES', 'GSM', 'BULK', 'NOT', 'SPECIFIED', 'STATED', 'PLANT', 'FROM', 'TO', 'ME', 'SHOW', 'FIND', 'GRADE', 'GRADES']);
/** One spelling for the words people use differently. */
const SAME = {
  MATTE: 'MATT', MAT: 'MATT', GLOSSY: 'GLOSS', GLOSSS: 'GLOSS', METALLIZED: 'METALLISED', METALIZED: 'METALLISED', METALISED: 'METALLISED',
  MET: 'METALLISED', PET: 'POLYESTER', POLY: 'POLYESTER', GUM: 'GLUE', ADHESIVES: 'ADHESIVE', COLOR: 'COLOUR', GRAY: 'GREY',
  GREYBACK: 'GREY BACK', WHITEBACK: 'WHITE BACK', GUMMING: 'GUMMING', HOLOGRAPHIC: 'HOLOGRAPHIC', HOLOGRAM: 'HOLOGRAPHIC',
  HOLOGRAMS: 'HOLOGRAPHIC', PROCESSFREE: 'PROCESS FREE', CTP: 'CTP', VARNISH: 'COATING',
};
const PLANT_WORDS = { KOLKATA: 'KOL', KOL: 'KOL', CALCUTTA: 'KOL', PANCHLA: 'KOL', AHMEDABAD: 'AHM', AHM: 'AHM', AMDAVAD: 'AHM' };
const FORM_WORDS = { REEL: 'Reel', REELS: 'Reel', SHEET: 'Sheet', SHEETS: 'Sheet' };

const singular = (w) => (w.length > 3 && w.endsWith('S') && !w.endsWith('SS') ? w.slice(0, -1) : w);
const words = (s) => nameKey(s).split(' ').filter(Boolean)
  .flatMap((w) => (SAME[w] || w).split(' ')).map(singular);

/**
 * What a search box says: the GSM, plant and form it names, and the words left
 * to match. A number only counts as a GSM when "gsm" follows it, so "KK 60" or
 * "Q 970" still find their products.
 */
export function readQuery(q) {
  const raw = String(q ?? '').toUpperCase();
  const out = { gsm: null, plant: null, form: null, words: [] };
  const g = raw.match(/\b(\d{2,4})\s*(?:GSM|G\/M2|GM|G)\b/);
  let rest = raw;
  if (g) { out.gsm = Number(g[1]); rest = rest.replace(g[0], ' '); }
  for (const w of words(rest)) {
    if (PLANT_WORDS[w] && !out.plant) out.plant = PLANT_WORDS[w];
    else if (FORM_WORDS[w] && !out.form) out.form = FORM_WORDS[w];
    else if (!STOP.has(w)) out.words.push(w);
  }
  out.words = [...new Set(out.words)];
  return out;
}

/** A plant box as typed or picked - "KOL", "Kolkata", "ahmedabad" - or null for both. */
export function plantFrom(text) {
  for (const w of words(text)) if (PLANT_WORDS[w]) return PLANT_WORDS[w];
  return null;
}
/** A reel/sheet box as typed or picked, or null for any. */
export function formFrom(text) {
  for (const w of words(text)) if (FORM_WORDS[w]) return FORM_WORDS[w];
  return null;
}

/** The words a rate can be found by, prefixes allowed: "uncoat" finds "uncoated". */
function haystack(rate, product) {
  return new Set(words([
    product.group, product.category, product.sub, product.genericName, product.manufacturer,
    rate.supplierItemName, rate.description,
  ].join(' ')));
}
const hasWord = (hay, w) => hay.has(w) || [...hay].some((h) => h.length > w.length && h.startsWith(w));

/**
 * Does a rate's GSM range cover this GSM? "All GSM" does. A rate whose quote
 * gives no GSM may well cover it, so it is kept and marked ('UNKNOWN').
 */
export function coversGsm(rate, gsm) {
  if (gsm == null) return true;
  if (rate.gsmFrom == null) return /ALL/i.test(rate.gsmText || '') ? true : 'UNKNOWN';
  return rate.gsmFrom <= gsm && (rate.gsmTo == null || rate.gsmTo >= gsm);
}

const when = (r) => new Date(r.quoteDate || r.createdAt || 0).getTime();

/**
 * The rates for a search, cheapest first.
 *
 * @param {object} p
 * @param {string} [p.q]          the search box
 * @param {string} [p.group]      picked from the lists; override the words
 * @param {string} [p.category]
 * @param {string} [p.sub]
 * @param {number} [p.gsm]
 * @param {string} [p.plant]      KOL | AHM
 * @param {string} [p.form]       Reel | Sheet
 * @param {boolean} [p.latest]    only each supplier's newest rate for a product (default true)
 */
export function searchRates(products, rates, p = {}) {
  const read = readQuery(p.q);
  const gsm = p.gsm != null && p.gsm !== '' ? Number(p.gsm) : read.gsm;
  const plant = p.plant || read.plant;
  const form = p.form || read.form;
  const latest = p.latest !== false;
  const byId = new Map(products.map((x) => [String(x._id), x]));
  const now = Date.now();
  const inGroup = levelFilter(p.group, products.map((x) => x.group));
  const inCategory = levelFilter(p.category, products.map((x) => x.category));
  const inSub = levelFilter(p.sub, products.map((x) => x.sub || ''));

  let hits = [];
  for (const r of rates) {
    const prod = byId.get(String(r.productId));
    if (!prod) continue;
    if (!inGroup(prod.group) || !inCategory(prod.category) || !inSub(prod.sub || '')) continue;
    if (plant && r.plant !== plant && r.plant !== 'NOT_STATED') continue;
    if (form && r.form !== form && r.form !== 'Not stated') continue;
    const covers = coversGsm(r, gsm);
    if (!covers) continue;
    if (read.words.length) {
      const hay = haystack(r, prod);
      if (!read.words.every((w) => hasWord(hay, w))) continue;
    }
    hits.push({ r, prod, gsmUnknown: covers === 'UNKNOWN' });
  }

  // Each supplier's newest rate for the same product, form, GSM range and plant.
  let older = 0;
  if (latest) {
    const best = new Map();
    for (const h of hits) {
      const k = [h.r.productId, nameKey(h.r.supplier), h.r.form, h.r.gsmFrom, h.r.gsmTo, h.r.plant].join('|');
      const cur = best.get(k);
      if (!cur || when(h.r) > when(cur.r)) best.set(k, h);
    }
    older = hits.length - best.size;
    hits = [...best.values()];
  }

  const rows = hits.map(({ r, prod, gsmUnknown }) => ({
    _id: r._id,
    product: { _id: prod._id, genericName: prod.genericName, manufacturer: prod.manufacturer, group: prod.group, category: prod.category, sub: prod.sub || '' },
    supplier: r.supplier,
    supplierItemName: r.supplierItemName,
    description: r.description || null,
    form: r.form,
    supply: r.supply,
    gsmText: r.gsmText || null,
    gsmFrom: r.gsmFrom,
    gsmTo: r.gsmTo,
    gsmUnknown,
    uom: r.uom,
    rate: r.rate,
    ratePerKg: r.ratePerKg,
    rateText: r.rateText || null,
    plant: r.plant,
    quoteDate: r.quoteDate,
    validTill: r.validTill,
    expired: Boolean(r.validTill && new Date(r.validTill).getTime() < now),
    sourceFile: r.sourceFile || null,
    corrected: r.source === 'CORRECTION' ? { by: r.addedBy, at: r.createdAt, note: r.note || null } : null,
  }));
  // Per KG first (comparable), then other priced rates, then rates with no number.
  const sortKey = (x) => (x.ratePerKg != null ? [0, x.ratePerKg] : x.rate != null ? [1, x.rate] : [2, 0]);
  rows.sort((a, b) => {
    const [ka, va] = sortKey(a); const [kb, vb] = sortKey(b);
    return ka - kb || va - vb || a.supplier.localeCompare(b.supplier);
  });

  const perKg = rows.map((x) => x.ratePerKg).filter((v) => v != null).sort((a, b) => a - b);
  return {
    understood: { gsm, plant, form, words: read.words, group: p.group || null, category: p.category || null, sub: p.sub || null, latest },
    summary: {
      rates: rows.length,
      olderHidden: older,
      suppliers: new Set(rows.map((x) => nameKey(x.supplier))).size,
      products: new Set(rows.map((x) => String(x.product._id))).size,
      gsmUnknown: rows.filter((x) => x.gsmUnknown).length,
      perKg: perKg.length ? { min: perKg[0], median: perKg[Math.floor((perKg.length - 1) / 2)], max: perKg[perKg.length - 1], count: perKg.length } : null,
    },
    rows,
  };
}

/**
 * The search over the live master: the rates that stand (no replaced or
 * withdrawn one), each under the supplier its quote now names - an
 * approver's supplier correction on the quote counts.
 */
export async function searchMaster(params) {
  await ensureSupplierPortalReady();
  const [products, all, corrections] = await Promise.all([
    MasterProduct.find({}).lean(), MasterRate.find({}).lean(), SupplierCorrection.find({}).lean(),
  ]);
  const latest = latestCorrections(corrections);
  const rates = currentRates(all).map((r) => {
    const c = r.autoQuoteId && latest.get(String(r.autoQuoteId));
    return c ? { ...r, supplier: c.supplier.name } : r;
  });
  return searchRates(products, rates, params);
}

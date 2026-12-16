/**
 * The supplier item master (models/item-master.js): its categories, and
 * adding a quote read on Check to it.
 *
 * A repeat item is recognised, not filled in again: a line whose supplier
 * item name the master already holds takes that product and its categories.
 * Anything else gets the closest products as suggestions, and the reviewer
 * picks one or names a new product - in a category that already exists. Only
 * an approver adds a category.
 */

import { z } from 'zod';
import {
  ensureSupplierPortalReady, AutoQuote, MappingProposal, MasterCategory, MasterProduct, MasterRate, QuoteRemoval, withSuppliers,
} from '../db/mongo.js';
import { currentProposals, removalsByQuote, isRemoved } from '../models/proposals.js';
import { nameKey, perKg, currentRates, levelFilter, FORMS, SUPPLY } from '../models/item-master.js';
import { viewUrl } from '../../lib/r2-storage.js';

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** A schema check that fails as a 400 with the first problem, not a 500. */
function parse(schema, value) {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const i = r.error.issues[0];
  throw fail(400, `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`);
}

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const triple = (c) => `${c.group}\u0001${c.category}\u0001${c.sub || ''}`;

/* ---------- Categories ---------- */

/** Every allowed Group > Category > Sub Category, with how many products use it. */
export async function listCategories() {
  await ensureSupplierPortalReady();
  const [cats, used] = await Promise.all([
    MasterCategory.find({}).sort({ group: 1, category: 1, sub: 1 }).lean(),
    MasterProduct.aggregate([{ $group: { _id: { group: '$group', category: '$category', sub: '$sub' }, n: { $sum: 1 } } }]),
  ]);
  const count = new Map(used.map((u) => [triple(u._id), u.n]));
  return cats.map((c) => ({ group: c.group, category: c.category, sub: c.sub || '', products: count.get(triple(c)) || 0 }));
}

const CategoryInput = z.object({
  group: z.string().trim().min(2).max(60),
  category: z.string().trim().min(2).max(80),
  sub: z.string().trim().max(80).default(''),
  note: z.string().trim().max(500).nullish(),
});

/** An approver's new category. The same one twice is refused, whatever its case. */
export async function addCategory(input, actor) {
  await ensureSupplierPortalReady();
  const c = parse(CategoryInput, input);
  const clean = { group: tidy(c.group), category: tidy(c.category), sub: tidy(c.sub) };
  const all = await MasterCategory.find({}).lean();
  if (all.some((x) => triple(x).toUpperCase() === triple(clean).toUpperCase())) throw fail(409, 'That category already exists.');
  return MasterCategory.create({ ...clean, addedBy: actor, note: c.note || null });
}

/** The categories as a Set of keys, for checking a pick. */
async function allowed() {
  return new Set((await MasterCategory.find({}).lean()).map(triple));
}

/* ---------- Recognising a line ---------- */

const words = (s) => new Set(nameKey(s).split(' ').filter((w) => w.length > 1 || /\d/.test(w)));
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n += 1;
  return n / Math.min(a.size, b.size) * (2 * n / (a.size + b.size)) ** 0.5;
}

/**
 * What the master already knows, for matching: every product, and each
 * supplier item name seen against it (by whom).
 */
export async function loadMatcher() {
  await ensureSupplierPortalReady();
  const [products, rates] = await Promise.all([
    MasterProduct.find({}).lean(),
    MasterRate.find({}).select('productId supplier supplierItemKey replaces withdrawn').lean(),
  ]);
  return buildMatcher(products, currentRates(rates));
}

export function buildMatcher(products, rates) {
  const byId = new Map(products.map((p) => [String(p._id), { ...p, names: new Set([p.key]) }]));
  const seen = new Map(); // supplierItemKey -> [{ productId, supplier }]
  for (const r of rates) {
    const p = byId.get(String(r.productId));
    if (!p) continue;
    p.names.add(r.supplierItemKey);
    if (!seen.has(r.supplierItemKey)) seen.set(r.supplierItemKey, []);
    seen.get(r.supplierItemKey).push({ productId: String(r.productId), supplier: nameKey(r.supplier) });
  }
  for (const p of byId.values()) p.wordSets = [...p.names].map((n) => words(n));
  return { byId, seen };
}

const brief = (p) => p && ({
  _id: p._id, genericName: p.genericName, manufacturer: p.manufacturer, group: p.group, category: p.category, sub: p.sub || '',
});

/**
 * The product for a quote line.
 *
 *   KNOWN      this supplier item name is already in the master for one product
 *   SUGGESTED  a close product; the reviewer confirms it
 *   NEW        nothing close; the reviewer picks or names one
 */
export function classifyLine(matcher, { supplier, productName }) {
  const key = nameKey(productName);
  const sup = nameKey(supplier);
  const hits = matcher.seen.get(key) || [];
  const tally = (list) => {
    const n = new Map();
    for (const h of list) n.set(h.productId, (n.get(h.productId) || 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  };
  const own = tally(hits.filter((h) => h.supplier === sup));
  const any = tally(hits);
  const exactProduct = [...matcher.byId.values()].filter((p) => p.key === key).map((p) => String(p._id));
  const known = own.length === 1 ? own : (own.length ? [] : (any.length === 1 ? any : (!any.length && exactProduct.length === 1 ? exactProduct : [])));
  if (known.length === 1) {
    return { status: 'KNOWN', product: brief(matcher.byId.get(known[0])), candidates: [], why: own.length ? 'This supplier quoted the same name before.' : 'The same name is in the master.' };
  }
  const w = words(productName);
  const scored = [...matcher.byId.values()]
    .map((p) => ({ p, score: Math.max(0, ...p.wordSets.map((s) => overlap(w, s))) + (any.includes(String(p._id)) ? 1 : 0) }))
    .filter((x) => x.score > 0.25)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  const candidates = scored.map((x) => ({ ...brief(x.p), score: Math.round(Math.min(1, x.score) * 100) / 100 }));
  if (scored.length && scored[0].score >= 0.75 && (scored.length === 1 || scored[0].score - scored[1].score >= 0.15)) {
    return { status: 'SUGGESTED', product: candidates[0], candidates, why: 'A close name is in the master: please confirm.' };
  }
  return {
    status: 'NEW', product: null, candidates,
    why: any.length > 1 || own.length > 1 ? 'This name is in the master under more than one product: please pick.' : 'Not in the master yet: pick a product or add a new one.',
  };
}

/* ---------- Quotes waiting for the master ---------- */

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/**
 * A quote's printed date as a Date, or null when it is not clear. Numbers are
 * read day first (Indian); a written month may come first, as emails print it
 * ("Sat, Dec 12, 2026"); a leading weekday and a trailing time
 * ("... at 12:38 PM", "12/12/2026 10:30") are ignored.
 */
export function quoteDate(text) {
  const s = tidy(text).toUpperCase()
    .replace(/^(?:MON|TUE|WED|THU|FRI|SAT|SUN)[A-Z]*\.?,?\s+/, '')
    .replace(/,?\s+(?:AT\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|HRS?)?\.?$/, '');
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) return utc(m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[2]), Number(m[1]));
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return utc(Number(m[1]), Number(m[2]), Number(m[3]));
  const month = (w) => MONTHS.indexOf(w.slice(0, 3)) + 1;
  m = s.match(/^(\d{1,2})(?:ST|ND|RD|TH)?[\s-]+([A-Z]{3,})[,.]?[\s-]+(\d{4})\.?$/);
  if (m) return month(m[2]) ? utc(Number(m[3]), month(m[2]), Number(m[1])) : null;
  m = s.match(/^([A-Z]{3,})\.?\s+(\d{1,2})(?:ST|ND|RD|TH)?,?\s+(\d{4})\.?$/);
  if (m) return month(m[1]) ? utc(Number(m[3]), month(m[1]), Number(m[2])) : null;
  return null;
}
function utc(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return new Date(Date.UTC(y, mo - 1, d));
}

/** Read quotes with lines not yet in the master, newest first. */
export async function quotesWaiting({ site = null, limit = 100 } = {}) {
  await ensureSupplierPortalReady();
  const [quotes, saved, lines, matcher, removed] = await Promise.all([
    AutoQuote.find(site ? { site } : {}).sort({ createdAt: -1 }).limit(500).lean(),
    MasterRate.aggregate([{ $match: { autoQuoteId: { $ne: null } } },
      { $group: { _id: '$autoQuoteId', n: { $sum: 1 }, fromSheet: { $max: { $cond: [{ $eq: ['$source', 'SHEET'] }, 1, 0] } } } }]),
    MappingProposal.find(site ? { site } : {}).select('autoQuoteId lineNo refreshOf status createdAt master supplier line.productName').lean(),
    loadMatcher(),
    QuoteRemoval.find({}).select('autoQuoteId lineNo').lean().then(removalsByQuote),
  ]);
  const done = new Map(saved.map((s) => [String(s._id), s.n]));
  // A quote the team's sheet already covered is done, whatever its line count.
  const fromSheet = new Set(saved.filter((s) => s.fromSheet).map((s) => String(s._id)));
  const byQuote = new Map();
  for (const p of currentProposals(lines)) {
    if (isRemoved(removed, p.autoQuoteId, p.lineNo)) continue; // deleted from this list
    const k = String(p.autoQuoteId);
    if (!byQuote.has(k)) byQuote.set(k, []);
    byQuote.get(k).push(p);
  }
  const open = quotes
    .map((q) => ({ ...q, lines: byQuote.get(String(q._id))?.length || 0, inMaster: done.get(String(q._id)) || 0 }))
    .filter((q) => q.lines > q.inMaster && !fromSheet.has(String(q._id)) && !removed.get(String(q._id))?.all)
    .slice(0, limit);
  const named = await withSuppliers(open, { quoteIdOf: (q) => q._id });
  const counts = await matchCounts(matcher, named, byQuote);
  return named.map((q) => ({ ...q, matched: counts.get(String(q._id)) }));
}

/**
 * For each quote, how its lines not yet in the master match it, as the
 * quote's own page shows them (lineMatch): { KNOWN, SUGGESTED, NEW }. A line
 * the run left as a question counts as New: it still needs a product picked.
 */
async function matchCounts(matcher, quotes, byQuote) {
  const ids = quotes.map((q) => q._id);
  const saved = currentRates(await MasterRate.find({ autoQuoteId: { $in: ids } }).select('autoQuoteId lineNo replaces withdrawn').lean());
  const savedLine = new Set(saved.filter((r) => r.lineNo != null).map((r) => `${r.autoQuoteId}:${r.lineNo}`));
  const open = await withSuppliers(quotes.flatMap((q) => (byQuote.get(String(q._id)) || [])
    .filter((p) => !savedLine.has(`${p.autoQuoteId}:${p.lineNo}`))));
  const quoteOf = new Map(quotes.map((q) => [String(q._id), q]));
  const out = new Map(quotes.map((q) => [String(q._id), { KNOWN: 0, SUGGESTED: 0, NEW: 0 }]));
  for (const p of open) {
    const status = matchStatus(matcher, p, quoteOf.get(String(p.autoQuoteId)));
    out.get(String(p.autoQuoteId))[status === 'KNOWN' || status === 'SUGGESTED' ? status : 'NEW'] += 1;
  }
  return out;
}

/** lineMatch(...).status, without working out the closest products when the run already decided. */
export function matchStatus(matcher, p, quote) {
  const m = p.master;
  if (!m) return classifyLine(matcher, { supplier: p.supplier?.name || quote.supplier?.name, productName: p.line?.productName }).status;
  if ((m.status === 'KNOWN' || m.status === 'SUGGESTED') && m.productId && matcher.byId.get(String(m.productId))) return m.status;
  if (m.status === 'NEW' && m.newProduct) return 'NEW';
  return 'QUESTION';
}

/** One quote and each line: what it is in the master, or what it may be. */
export async function quoteForMaster(id) {
  await ensureSupplierPortalReady();
  const found = await AutoQuote.findById(id).lean();
  if (!found) throw fail(404, 'Quote not found.');
  const [quote] = await withSuppliers([found], { quoteIdOf: (q) => q._id });
  const [proposals, saved, matcher, removals] = await Promise.all([
    MappingProposal.find({ autoQuoteId: quote._id }).lean(),
    MasterRate.find({ autoQuoteId: quote._id }).lean(),
    loadMatcher(),
    QuoteRemoval.find({ autoQuoteId: quote._id }).lean(),
  ]);
  const savedBy = new Map(currentRates(saved).filter((r) => r.lineNo != null).map((r) => [r.lineNo, r]));
  const removed = removalsByQuote(removals);
  // A deleted line is left out; a line in the master stays, whatever was deleted after it.
  const all = currentProposals(proposals);
  const lines = (await withSuppliers(all.filter((p) => savedBy.has(p.lineNo) || !isRemoved(removed, quote._id, p.lineNo))))
    .sort((a, b) => (a.lineNo ?? 1e9) - (b.lineNo ?? 1e9));
  return {
    quote: {
      ...quote, fileUrl: await viewUrl(quote.fileKey, 3600),
      quoteDate: quoteDate(quote.documentDate), validTillDate: quoteDate(quote.validTill),
      deletedLines: all.length - lines.length,
      deleted: removed.get(String(quote._id))?.all || false,
    },
    lines: lines.map((p) => {
      const inMaster = savedBy.get(p.lineNo) || null;
      return {
        lineNo: p.lineNo,
        supplier: p.supplier?.name || quote.supplier?.name || '',
        line: p.line,
        rate: p.rate,
        site: p.site,
        inMaster: inMaster && { ...inMaster, product: brief(matcher.byId.get(String(inMaster.productId))) },
        match: inMaster ? null : lineMatch(matcher, p, quote),
      };
    }),
  };
}

/**
 * What a line is in the master: the run's proposal when it made one (checked
 * against the master as it is now), else the matcher's. The matcher's closest
 * products are offered either way.
 */
export function lineMatch(matcher, p, quote) {
  const live = classifyLine(matcher, { supplier: p.supplier?.name || quote.supplier?.name, productName: p.line?.productName });
  const m = p.master;
  if (!m) return live;
  const named = m.productId ? matcher.byId.get(String(m.productId)) : null;
  const candidates = [...(named ? [{ ...brief(named), score: 1 }] : []), ...live.candidates.filter((c) => String(c._id) !== String(m.productId))];
  if ((m.status === 'KNOWN' || m.status === 'SUGGESTED') && named) {
    return { status: m.status, product: brief(named), candidates, why: m.rationale || live.why, by: 'run', confidence: m.confidence ?? null };
  }
  if (m.status === 'NEW' && m.newProduct) {
    return { status: 'NEW', product: null, newProduct: m.newProduct, candidates, why: m.rationale || 'The run proposes a new product.', by: 'run', confidence: m.confidence ?? null };
  }
  return { status: 'QUESTION', product: null, candidates, why: m.question || m.rationale || live.why, by: 'run' };
}

/* ---------- Saving lines to the master ---------- */

const NewProduct = z.object({
  genericName: z.string().trim().min(2).max(160),
  manufacturer: z.string().trim().min(1).max(80),
  group: z.string().trim().min(1),
  category: z.string().trim().min(1),
  sub: z.string().trim().default(''),
});
const LineInput = z.object({
  lineNo: z.number().int(),
  productId: z.string().regex(/^[0-9a-f]{24}$/).nullish(),
  newProduct: NewProduct.nullish(),
  form: z.enum(FORMS).default('Not stated'),
  supply: z.enum(SUPPLY).default('Not stated'),
  gsmFrom: z.number().positive().nullish(),
  gsmTo: z.number().positive().nullish(),
  uom: z.string().trim().max(20).nullish(),
  rate: z.number().positive().nullish(),
  plant: z.enum(['KOL', 'AHM', 'NOT_STATED']),
  quoteDate: z.string().nullish(),
  validTill: z.string().nullish(),
}).refine((l) => Boolean(l.productId) !== Boolean(l.newProduct), 'Pick a product or name a new one, not both.');

const isoDate = (s) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null);

/**
 * Add a quote's lines to the master. A line is added once; a new product must
 * sit in a category that exists, and the same product named twice is the
 * same product.
 */
export async function saveLines(autoQuoteId, input, actor) {
  await ensureSupplierPortalReady();
  const lines = parse(z.array(LineInput).min(1).max(300), input);
  const quote = await AutoQuote.findById(autoQuoteId).lean();
  if (!quote) throw fail(404, 'Quote not found.');
  const [[withSupplier], proposals, already, cats, removals] = await Promise.all([
    withSuppliers([quote], { quoteIdOf: (q) => q._id }),
    MappingProposal.find({ autoQuoteId: quote._id }).lean(),
    MasterRate.find({ autoQuoteId: quote._id }).select('lineNo').lean(),
    allowed(),
    QuoteRemoval.find({ autoQuoteId: quote._id }).select('autoQuoteId lineNo').lean().then(removalsByQuote),
  ]);
  const byLine = new Map((await withSuppliers(currentProposals(proposals))).map((p) => [p.lineNo, p]));
  const taken = new Set(already.map((r) => r.lineNo));

  // Check everything before writing anything.
  for (const l of lines) {
    if (!byLine.has(l.lineNo)) throw fail(400, `Line ${l.lineNo} is not on this quote.`);
    if (taken.has(l.lineNo)) throw fail(409, `Line ${l.lineNo} is already in the master.`);
    if (isRemoved(removals, quote._id, l.lineNo)) throw fail(409, `Line ${l.lineNo} was deleted from this quote.`);
    if (l.newProduct && !cats.has(triple(l.newProduct))) {
      throw fail(400, `Line ${l.lineNo}: "${[l.newProduct.group, l.newProduct.category, l.newProduct.sub].filter(Boolean).join(' > ')}" is not a category. Pick one from the list, or ask an approver to add it.`);
    }
    if (l.gsmFrom && l.gsmTo && l.gsmTo < l.gsmFrom) throw fail(400, `Line ${l.lineNo}: GSM to is below GSM from.`);
  }
  const productIds = lines.filter((l) => l.productId).map((l) => l.productId);
  const found = new Set((await MasterProduct.find({ _id: { $in: productIds } }).select('_id').lean()).map((p) => String(p._id)));
  const missing = productIds.find((id) => !found.has(id));
  if (missing) throw fail(400, 'A picked product is not in the master.');

  const out = [];
  for (const l of lines) {
    let productId = l.productId;
    if (l.newProduct) productId = String((await productFor(l.newProduct, actor))._id);
    const p = byLine.get(l.lineNo);
    const uom = l.uom ? l.uom.toUpperCase() : null;
    out.push(await MasterRate.create({
      productId,
      supplier: p.supplier?.name || withSupplier.supplier?.name || 'Not stated',
      supplierItemName: tidy(p.line?.productName) || '(no name)',
      supplierItemKey: nameKey(p.line?.productName),
      description: [p.line?.brand, p.line?.grade, p.line?.sizeText, p.line?.packSize, p.line?.notes].filter(Boolean).join('; ') || null,
      form: l.form,
      supply: l.supply,
      gsmText: p.line?.gsmFrom ? [p.line.gsmFrom, p.line.gsmTo].filter(Boolean).join('-') : null,
      gsmFrom: l.gsmFrom ?? null,
      gsmTo: l.gsmTo ?? null,
      uom,
      rate: l.rate ?? null,
      ratePerKg: perKg(l.rate ?? null, uom),
      rateText: p.line?.rateText || null,
      plant: l.plant,
      quoteDate: isoDate(l.quoteDate),
      validTill: isoDate(l.validTill),
      sourceFile: quote.fileName,
      autoQuoteId: quote._id,
      lineNo: l.lineNo,
      source: 'QUOTE',
      addedBy: actor,
    }));
  }
  return out;
}

/* ---------- Deleting lines not in the master ---------- */

const Removal = z.object({
  all: z.boolean().default(false),
  lineNos: z.array(z.number().int()).max(1000).default([]),
  note: z.string().trim().max(500).nullish(),
}).refine((r) => r.all !== (r.lineNos.length > 0), 'Name the lines to delete, or the whole quote, not both.');

/**
 * Delete a quote's lines from the Item master list, or the whole quote: lines
 * not in the master only. Nothing is erased - a record says what was deleted,
 * by whom and why, and the list leaves it out. A line already in the master
 * stays; taking its rate out is an approver's withdrawal.
 *
 * @returns { deleted: how many lines left the list }
 */
export async function removeLines(autoQuoteId, input, actor) {
  await ensureSupplierPortalReady();
  const r = parse(Removal, input || {});
  const quote = await AutoQuote.findById(autoQuoteId).lean();
  if (!quote) throw fail(404, 'Quote not found.');
  const [proposals, saved, removals] = await Promise.all([
    MappingProposal.find({ autoQuoteId: quote._id }).select('autoQuoteId lineNo refreshOf status createdAt').lean(),
    MasterRate.find({ autoQuoteId: quote._id }).select('lineNo').lean(),
    QuoteRemoval.find({ autoQuoteId: quote._id }).select('autoQuoteId lineNo').lean().then(removalsByQuote),
  ]);
  const onQuote = new Set(currentProposals(proposals).map((p) => p.lineNo));
  const inMaster = new Set(saved.map((s) => s.lineNo));
  const open = [...onQuote].filter((n) => !inMaster.has(n) && !isRemoved(removals, quote._id, n));
  const note = r.note || null;

  if (r.all) {
    if (removals.get(String(quote._id))?.all) throw fail(409, 'This quote is already deleted.');
    if (!open.length) throw fail(409, 'Every line of this quote is in the master or deleted already.');
    await QuoteRemoval.create({ autoQuoteId: quote._id, lineNo: null, note, by: actor });
    return { deleted: open.length };
  }
  const lineNos = [...new Set(r.lineNos)];
  for (const n of lineNos) {
    if (!onQuote.has(n)) throw fail(400, `Line ${n} is not on this quote.`);
    if (inMaster.has(n)) throw fail(409, `Line ${n} is in the master already; an approver can withdraw its rate instead.`);
    if (isRemoved(removals, quote._id, n)) throw fail(409, `Line ${n} is deleted already.`);
  }
  await QuoteRemoval.insertMany(lineNos.map((lineNo) => ({ autoQuoteId: quote._id, lineNo, note, by: actor })), { ordered: true });
  return { deleted: lineNos.length };
}

/** The product with this name, maker and category, added if it is not there yet. */
async function productFor(np, actor) {
  const clean = {
    genericName: tidy(np.genericName).toUpperCase(), manufacturer: tidy(np.manufacturer),
    group: np.group, category: np.category, sub: np.sub || '',
  };
  const key = nameKey(clean.genericName);
  const same = await MasterProduct.findOne({ key, manufacturer: clean.manufacturer, group: clean.group, category: clean.category, sub: clean.sub }).lean();
  return same || MasterProduct.create({ ...clean, key, addedBy: actor });
}

/* ---------- Correcting a rate ---------- */

const Correction = z.object({
  productId: z.string().regex(/^[0-9a-f]{24}$/).nullish(),
  newProduct: NewProduct.nullish(),
  form: z.enum(FORMS).optional(),
  supply: z.enum(SUPPLY).optional(),
  gsmFrom: z.number().positive().nullish(),
  gsmTo: z.number().positive().nullish(),
  uom: z.string().trim().max(20).nullish(),
  rate: z.number().positive().nullish(),
  plant: z.enum(['KOL', 'AHM', 'NOT_STATED']).optional(),
  quoteDate: z.string().nullish(),
  validTill: z.string().nullish(),
  withdraw: z.boolean().default(false),
  note: z.string().trim().min(3, 'Say why the rate is being corrected.').max(500),
}).refine((c) => !(c.productId && c.newProduct), 'Pick a product or name a new one, not both.');

/**
 * An approver's correction: a new record that replaces the rate, which stays
 * as it was. Fields not sent keep the old rate's values. With `withdraw`, the
 * rate leaves search altogether. A rate already replaced is refused, so two
 * approvers cannot correct the same rate twice over each other.
 */
export async function replaceRate(rateId, input, actor) {
  await ensureSupplierPortalReady();
  const c = parse(Correction, input);
  const old = await MasterRate.findById(rateId).lean();
  if (!old) throw fail(404, 'Rate not found.');
  if (old.withdrawn) throw fail(409, 'This rate was withdrawn.');
  if (await MasterRate.exists({ replaces: old._id })) throw fail(409, 'This rate was already corrected; correct the newer one.');
  if (c.newProduct && !(await allowed()).has(triple(c.newProduct))) {
    throw fail(400, `"${[c.newProduct.group, c.newProduct.category, c.newProduct.sub].filter(Boolean).join(' > ')}" is not a category.`);
  }
  if (c.productId && !(await MasterProduct.exists({ _id: c.productId }))) throw fail(400, 'That product is not in the master.');

  const pick = (k) => (c[k] !== undefined ? c[k] : old[k]);
  const productId = c.newProduct ? (await productFor(c.newProduct, actor))._id : (c.productId || old.productId);
  const uom = pick('uom') ? String(pick('uom')).toUpperCase() : null;
  const rate = pick('rate') ?? null;
  const gsmFrom = pick('gsmFrom') ?? null;
  const gsmTo = pick('gsmTo') ?? null;
  if (gsmFrom && gsmTo && gsmTo < gsmFrom) throw fail(400, 'GSM to is below GSM from.');
  const { _id, createdAt, updatedAt, __v, ...keep } = old;
  return MasterRate.create({
    ...keep,
    productId,
    form: pick('form'),
    supply: pick('supply'),
    gsmFrom, gsmTo,
    gsmText: gsmFrom == null ? old.gsmText : `${gsmFrom}${gsmTo == null ? '+' : gsmTo !== gsmFrom ? `-${gsmTo}` : ''}`,
    uom, rate, ratePerKg: perKg(rate, uom),
    plant: pick('plant'),
    quoteDate: c.quoteDate !== undefined ? isoDate(c.quoteDate) : old.quoteDate,
    validTill: c.validTill !== undefined ? isoDate(c.validTill) : old.validTill,
    source: 'CORRECTION',
    replaces: old._id,
    withdrawn: c.withdraw,
    note: c.note,
    addedBy: actor,
  });
}

/** Names already in use, for the pickers: manufacturers and products. */
export async function masterNames() {
  await ensureSupplierPortalReady();
  const products = await MasterProduct.find({}).select('genericName manufacturer group category sub').sort({ genericName: 1 }).lean();
  return {
    manufacturers: [...new Set(products.map((p) => p.manufacturer))].sort((a, b) => a.localeCompare(b)),
    products: products.map(brief),
  };
}

/* ---------- Browsing the master ---------- */

/**
 * Every product in the master with what its rates say: how many suppliers
 * quote it, the lowest current rate per KG, and the newest quote. Only the
 * rates that stand count (no replaced or withdrawn one). With `site`, only
 * products quoted for that plant (or with no plant stated) are listed, with
 * their figures from those rates. Paper & Board comes first, as on the sheet.
 */
export function productOverview(products, rates, { group = null, category = null, sub = null, q = '', site = null } = {}) {
  const words = nameKey(q).split(' ').filter(Boolean);
  const byProduct = new Map();
  for (const r of currentRates(rates)) {
    if (site && r.plant !== site && r.plant !== 'NOT_STATED') continue;
    const k = String(r.productId);
    if (!byProduct.has(k)) byProduct.set(k, []);
    byProduct.get(k).push(r);
  }
  const inGroup = levelFilter(group, products.map((x) => x.group));
  const inCategory = levelFilter(category, products.map((x) => x.category));
  const inSub = levelFilter(sub, products.map((x) => x.sub || ''));
  const rows = [];
  for (const p of products) {
    if (!inGroup(p.group) || !inCategory(p.category) || !inSub(p.sub || '')) continue;
    const own = byProduct.get(String(p._id)) || [];
    if (site && !own.length) continue;
    if (words.length) {
      const hay = nameKey([p.genericName, p.manufacturer, ...own.map((r) => r.supplierItemName)].join(' '));
      if (!words.every((w) => hay.includes(w))) continue;
    }
    const perKg = own.map((r) => r.ratePerKg).filter((v) => v != null);
    // The date printed on a quote, not when the rate was entered: a rate with none has no date here.
    const dates = own.map((r) => r.quoteDate).filter(Boolean).map((d) => new Date(d).getTime());
    rows.push({
      ...brief(p),
      suppliers: new Set(own.map((r) => nameKey(r.supplier))).size,
      rates: own.length,
      lowestPerKg: perKg.length ? Math.min(...perKg) : null,
      newestQuote: dates.length ? new Date(Math.max(...dates)) : null,
    });
  }
  const paperFirst = (g) => (g === 'Paper & Board' ? 0 : 1);
  return rows.sort((a, b) => paperFirst(a.group) - paperFirst(b.group) || a.group.localeCompare(b.group) || a.category.localeCompare(b.category)
    || (a.sub || '').localeCompare(b.sub || '') || a.genericName.localeCompare(b.genericName));
}

/** The product list over the live master. */
export async function masterProducts(params = {}) {
  await ensureSupplierPortalReady();
  const [products, rates] = await Promise.all([
    MasterProduct.find({}).lean(),
    MasterRate.find({}).select('productId supplier supplierItemName ratePerKg plant quoteDate replaces withdrawn').lean(),
  ]);
  return productOverview(products, rates, params);
}

/**
 * Checking an uploaded quote: read it with Claude, find each line in the item
 * master, and put it on the Item master tab - when the user clicks Check, not
 * on a schedule.
 *
 * One model call reads the file (the extraction provider, prompts.js'
 * QUOTE_PROMPT). Finding each line in the master is the matcher's
 * (services/item-master.js), with no model call: a repeat item comes in Known,
 * a close one Suggested, and the rest wait for the buyer to pick a product or
 * a category. Nothing enters the master until a person saves the line.
 *
 * The check runs in the background: a long price list takes a minute or two
 * to read. The uploaded file's status says where it is - EXTRACTING while it
 * runs, EXTRACTED when its lines are ready, back to UPLOADED with
 * `extraction.error` when it failed.
 */

import path from 'node:path';
import XLSX from 'xlsx';
import {
  ensureSupplierPortalReady, QuoteDocument, AutoQuote, MappingProposal, SupplierGroup,
} from '../db/mongo.js';
import { getProvider } from './extraction/provider.js';
import { pdfPageTexts } from './extraction/pdf-text.js';
import { docxTextLayer } from './extraction/docx-text.js';
import { loadMatcher, classifyLine } from './item-master.js';
import { viewUrl } from '../../lib/r2-storage.js';

/**
 * A check that has run this long is taken to have died with its process, and
 * may start again. A long price list read in full (128,000 tokens) takes
 * about 15 minutes, so this is twice that.
 */
const STALE_MS = 30 * 60 * 1000;
const SITE_OF = { KOLKATA: 'KOL', AHMEDABAD: 'AHM' };

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Where an uploaded file's check stands, for the page to poll. */
export async function checkStatus(documentId) {
  await ensureSupplierPortalReady();
  const doc = await QuoteDocument.findById(documentId).select('status extraction originalFilename').lean();
  if (!doc) throw fail(404, 'Upload not found.');
  const quote = await AutoQuote.findOne({ portalDocumentId: doc._id }).select('_id lineCount').lean();
  return {
    documentId: doc._id,
    fileName: doc.originalFilename,
    state: quote ? 'CHECKED' : doc.status === 'EXTRACTING' ? 'CHECKING' : doc.extraction?.error ? 'FAILED' : 'WAITING',
    error: quote ? null : doc.extraction?.error || null,
    autoQuoteId: quote?._id || null,
    lines: quote?.lineCount ?? null,
    startedAt: doc.extraction?.startedAt || null,
  };
}

/**
 * Start checking an uploaded file. Returns at once; the reading continues in
 * the background. Refused when the file is already checked or being checked.
 */
export async function startCheck(documentId, actor) {
  await ensureSupplierPortalReady();
  const doc = await QuoteDocument.findById(documentId).lean();
  if (!doc) throw fail(404, 'Upload not found.');
  if (await AutoQuote.exists({ portalDocumentId: doc._id })) throw fail(409, 'This file has already been checked.');
  if (await AutoQuote.exists({ sha256: doc.sha256 })) throw fail(409, 'The same file has already been checked.');

  // Claim the file: only one check at a time, unless the last one died mid-way.
  const staleBefore = new Date(Date.now() - STALE_MS);
  const claimed = await QuoteDocument.findOneAndUpdate(
    { _id: doc._id, $or: [{ status: { $ne: 'EXTRACTING' } }, { 'extraction.startedAt': { $lt: staleBefore } }] },
    { $set: { status: 'EXTRACTING', extraction: { provider: 'anthropic', startedAt: new Date(), error: null } } },
    { new: true },
  ).lean();
  if (!claimed) throw fail(409, 'This file is being checked already.');

  runCheck(claimed, actor).catch(async (err) => {
    console.error(`[SP][check] ${doc.originalFilename}:`, err);
    await QuoteDocument.updateOne(
      { _id: doc._id },
      { $set: { status: 'UPLOADED', 'extraction.error': plainError(err), 'extraction.finishedAt': new Date() } },
    ).catch(() => {});
  });
  return checkStatus(doc._id);
}

function plainError(err) {
  const m = String(err?.message || err || 'The check failed.');
  if (/ANTHROPIC_API_KEY/.test(m)) return 'Reading quotes is not set up on the server (no Claude key).';
  if (/declined/.test(m)) return `Claude declined to read this file: ${m}`;
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}

/** The check itself: read, match, record. */
async function runCheck(doc, actor) {
  const res = await fetch(await viewUrl(doc.storageKey, 900));
  if (!res.ok) throw new Error(`Could not fetch the stored file (HTTP ${res.status}).`);
  const buffer = Buffer.from(await res.arrayBuffer());

  const input = await readable(buffer, doc);
  const supplierHint = await uploaderSupplierName(doc);
  const provider = await getProvider();
  const extracted = await provider.extractQuote({
    ...input,
    hints: {
      supplierName: supplierHint,
      plantScope: doc.plantScope || [],
      note: doc.uploadNote || null,
    },
  });

  const reading = toReading(extracted, doc, supplierHint);
  if (!reading.lines.length) throw new Error('No priced lines were found in this file.');
  const matcher = await loadMatcher();
  await recordReading({ doc, reading, matcher, actor, model: extracted._model });
  await QuoteDocument.updateOne(
    { _id: doc._id },
    { $set: { status: 'EXTRACTED', 'extraction.finishedAt': new Date(), 'extraction.model': extracted._model || null, 'extraction.error': null } },
  );
}

/**
 * What Claude is given for each kind of file. A PDF goes as itself (Claude
 * reads PDFs natively) with its text layer when it has one; a photo as an
 * image; a worksheet, Word file, CSV or text as text, since its characters
 * are already exact.
 */
export async function readable(buffer, { originalFilename = '', mimeType = '' } = {}) {
  const ext = path.extname(originalFilename).toLowerCase();
  if (ext === '.pdf' || mimeType === 'application/pdf') {
    const layer = await pdfPageTexts(buffer).catch(() => null);
    return {
      pages: [{ base64: buffer.toString('base64'), mimeType: 'application/pdf' }],
      textLayer: layer?.hasTextLayer ? layer : null,
    };
  }
  if (['.xlsx', '.xls', '.csv'].includes(ext)) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const text = wb.SheetNames.map((name) => `--- SHEET ${name} ---\n${XLSX.utils.sheet_to_csv(wb.Sheets[name], { blankrows: false })}`).join('\n\n');
    return { pages: [], textLayer: { text: worksheetNote(text) } };
  }
  if (ext === '.docx') return { pages: [], textLayer: { text: docxTextLayer(buffer).text || '' } };
  if (ext === '.txt') return { pages: [], textLayer: { text: buffer.toString('utf8') } };
  return { pages: [{ base64: buffer.toString('base64'), mimeType: mimeType || 'image/jpeg' }], textLayer: null };
}

const worksheetNote = (csv) => [
  'This quote is a worksheet, given as CSV rows, one block per sheet. Read every priced row.',
  'Where several price columns are printed (old and new, before and after an increase), the',
  'current or new price is the rate; put the others in notes.',
  '',
  csv,
].join('\n');

async function uploaderSupplierName(doc) {
  if (doc.supplierGroupId) return (await SupplierGroup.findById(doc.supplierGroupId).select('name').lean())?.name || null;
  return doc.uploaderSupplier?.name || null;
}

const tidy = (s) => (s == null ? null : String(s).replace(/\s+/g, ' ').trim() || null);
/** Reel or sheet, from the words or the mills' codes (RLS reel, RBD sheet); null when the quote does not say. */
const FORM = (s) => (/\breel|\bRLS\b/i.test(s || '') ? 'Reel' : /\bsheet|\bRBD\b/i.test(s || '') ? 'Sheet' : null);
const SUPPLY = (s) => (/mill/i.test(s || '') ? 'Mill order' : /stock|godown|ready/i.test(s || '') ? 'Ex-stock' : null);
/** "₹ 1,250.00/-" -> 1250: the first number printed, or null. */
export function rateNumber(text) {
  const m = String(text ?? '').replace(/,(?=\d{2,3}\b)/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}
const num = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** The extraction as the quote's reading: supplier, dates, plant, and one line per price. */
export function toReading(x, doc = {}, supplierHint = null) {
  const scope = (doc.plantScope || []).map((p) => SITE_OF[p]).filter(Boolean);
  const site = scope.length === 1 ? scope[0] : null;
  const supplierName = tidy(x.supplier?.name || x.supplierName) || tidy(supplierHint);
  const lines = (x.lines || []).filter((l) => tidy(l.productName)).map((l, i) => {
    const plant = SITE_OF[String(l.plant || '').toUpperCase()] || (/kol|panchla|howrah/i.test(l.plant || '') ? 'KOL' : /ahm/i.test(l.plant || '') ? 'AHM' : null);
    return {
      lineNo: i + 1, // in reading order: the printed numbering can repeat across blocks
      site: plant || site || 'KOL',
      line: {
        productName: tidy(l.productName),
        productCode: tidy(l.productCode), brand: tidy(l.brand || l.mill), grade: tidy(l.grade),
        gsmFrom: num(l.gsmFrom), gsmTo: num(l.gsmTo), sizeText: tidy(l.width),
        packSize: tidy(l.packSize), rateText: tidy(l.rate), uom: tidy(l.uom),
        notes: [l.mill && `Mill ${l.mill}`, l.shade, l.bulk && `Bulk ${l.bulk}`, l.brightness && `Brightness ${l.brightness}`, l.micron && `${l.micron} micron`, l.notes]
          .filter(Boolean).join('; ') || null,
        form: FORM(l.productForm) || FORM(l.notes), supply: SUPPLY(l.supplyMode),
      },
      rate: { rate: rateNumber(l.rate), uom: tidy(l.uom) },
    };
  });
  return {
    site,
    supplier: { name: supplierName, gstin: tidy(x.supplier?.gstin || x.supplierGstin) },
    documentDate: tidy(x.documentDate), effectiveFrom: tidy(x.effectiveFrom), validTill: tidy(x.effectiveTo),
    materialClass: x.materialClass || null,
    terms: x.commercialTerms || null,
    lines,
  };
}

/** Write the reading as a quote and its lines, each with what the matcher made of it. */
async function recordReading({ doc, reading, matcher, actor, model }) {
  const quote = await AutoQuote.create({
    sha256: doc.sha256,
    fileName: doc.originalFilename,
    fileKey: doc.storageKey,
    contentType: doc.mimeType,
    portalDocumentId: doc._id,
    site: reading.site,
    supplier: reading.supplier,
    documentDate: reading.documentDate, effectiveFrom: reading.effectiveFrom, validTill: reading.validTill,
    materialClass: reading.materialClass,
    terms: reading.terms,
    questions: reading.supplier.name ? [] : [{ kind: 'OTHER', text: 'The quote does not name its supplier.', lineNos: [] }],
    rulesVersion: `check:${model || 'claude'}`,
    runId: `check-${new Date().toISOString()}-${actor}`,
    lineCount: reading.lines.length,
  });
  const lines = reading.lines.map((l) => {
    const found = classifyLine(matcher, { supplier: reading.supplier.name, productName: l.line.productName });
    const master = found.status === 'KNOWN' || found.status === 'SUGGESTED'
      ? { status: found.status, productId: found.product._id, rationale: found.why }
      : null; // the Item master tab offers the closest products
    return {
      autoQuoteId: quote._id,
      site: l.site,
      supplier: reading.supplier,
      lineNo: l.lineNo,
      line: l.line,
      rate: l.rate,
      proposal: { method: 'NONE', itemId: null, band: null },
      master,
      rulesVersion: quote.rulesVersion,
      runId: quote.runId,
      status: 'UNAPPROVED',
    };
  });
  await MappingProposal.insertMany(lines, { ordered: true });
  return quote;
}


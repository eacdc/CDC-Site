/**
 * Step 3 of a run: find each line in the supplier item master.
 *
 *   node --env-file=<env> master-match.mjs <Work/xxxx/reading.json>
 *
 * A line whose supplier item name the master already holds, for one product,
 * is KNOWN - the same matcher the Item master tab uses. Every other line goes
 * to the session to judge (RUN.md, step 4) with the closest products and the
 * category list. Writes:
 *
 *   payload.json   ready to submit once the judged lines are filled in
 *   judge.json     the lines to judge, with candidates, the categories and every product
 *
 * Read-only: the /automation/master API. No model calls.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, imp, readJson, rulesVersion, runId } from './common.mjs';

const { buildMatcher, classifyLine } = await imp('supplier-portal/services/item-master.js');

const file = process.argv[2];
if (!file) { console.error('usage: master-match.mjs <reading.json>'); process.exit(2); }
const reading = readJson(file);
const dir = path.dirname(file);

/** "₹ 1,250.00/-" -> 1250. The first number printed; null when there is none. */
export function rateNumber(text) {
  const m = String(text ?? '').replace(/,(?=\d{2,3}\b)/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}
const gsm = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

const snapshot = await api('/master');
const matcher = buildMatcher(snapshot.products, snapshot.rates);
const supplier = reading.supplier?.name || '';

const lines = [];
const judge = [];
for (const [i, l] of (reading.lines || []).entries()) {
  const site = l.site || reading.site;
  if (!site) throw new Error(`Line ${l.lineNo ?? i + 1} has no site, and neither does the reading.`);
  const line = {
    productName: l.productName, productCode: l.productCode ?? null, brand: l.brand ?? null, grade: l.grade ?? null,
    gsmFrom: gsm(l.gsmFrom), gsmTo: gsm(l.gsmTo), sizeText: l.sizeText ?? null, packSize: l.packSize ?? null,
    rateText: l.rate == null ? null : String(l.rate), uom: l.uom ?? null, notes: l.notes ?? null,
    form: ['Reel', 'Sheet'].includes(l.form) ? l.form : null,
    supply: ['Mill order', 'Ex-stock'].includes(l.supply) ? l.supply : null,
  };
  const found = classifyLine(matcher, { supplier, productName: l.productName });
  const master = found.status === 'KNOWN'
    ? { status: 'KNOWN', productId: String(found.product._id), rationale: found.why }
    : null; // the session fills it in
  lines.push({
    lineNo: l.lineNo ?? i + 1, site, line,
    rate: { rate: rateNumber(l.rate), uom: l.uom ?? null },
    master,
  });
  if (!master) {
    judge.push({
      index: lines.length - 1, lineNo: l.lineNo ?? i + 1, line,
      matcher: { status: found.status, why: found.why, suggested: found.product || null },
      candidates: found.candidates,
    });
  }
}

const payload = {
  sha256: reading.sha256,
  fileName: reading.fileName,
  portalDocumentId: reading.source?.portalDocumentId || null,
  site: reading.site || null,
  supplier: reading.supplier || {},
  documentDate: reading.documentDate || null,
  effectiveFrom: reading.effectiveFrom || null,
  validTill: reading.validTill || null,
  materialClass: reading.materialClass || null,
  terms: reading.terms || null,
  questions: reading.questions || [],
  rulesVersion: rulesVersion(),
  runId: process.env.SP_RUN_ID || runId(),
  lines,
};
writeFileSync(path.join(dir, 'payload.json'), JSON.stringify(payload, null, 2));
const products = snapshot.products.map(({ key, ...p }) => p);
writeFileSync(path.join(dir, 'judge.json'), JSON.stringify({ categories: snapshot.categories, lines: judge, products }, null, 2));
console.log(`KNOWN ${lines.length - judge.length}/${lines.length}; ${judge.length} to judge -> ${path.join(dir, 'judge.json')}`);
for (const l of lines) console.log(`  ${String(l.lineNo).padStart(3)} ${l.master ? 'KNOWN ' : 'JUDGE '} ${l.line.productName}`);
process.exit(0);

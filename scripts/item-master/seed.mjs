/**
 * Load the team's cleaned item master sheet into the supplier item master
 * (src/supplier-portal/models/item-master.js), once.
 *
 *   node --env-file=.env scripts/item-master/seed.mjs "<Supplier Item Master - CLEAN.xlsx>" [--write]
 *
 * Without --write it only checks the sheet and says what it would add.
 * Refuses to write when the master already holds rates: the collections take
 * new records only, so a second load would add every row twice.
 */

import XLSX from 'xlsx';
import {
  ensureSupplierPortalReady, closeSupplierPortal, AutoQuote, MasterCategory, MasterProduct, MasterRate,
} from '../../src/supplier-portal/db/mongo.js';
import { nameKey, perKg, FORMS, SUPPLY } from '../../src/supplier-portal/models/item-master.js';

const [file, ...flags] = process.argv.slice(2);
const write = flags.includes('--write');
if (!file) { console.error('Usage: seed.mjs <clean.xlsx> [--write]'); process.exit(1); }

const BY = 'Item master sheet, 11 Dec 2026';
const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const date = (v) => (v instanceof Date && !Number.isNaN(v) ? new Date(Date.UTC(v.getFullYear(), v.getMonth(), v.getDate())) : null);
// Mojibake in a few stored file names ("â€¯" for a narrow space): compare names without it.
const fileKey = (s) => nameKey(String(s ?? '').replace(/â\u0080¯|â¯|\u202f/g, ' '));

const wb = XLSX.readFile(file, { cellDates: true });
const rows = XLSX.utils.sheet_to_json(wb.Sheets['Item master'], { defval: null });
const lists = XLSX.utils.sheet_to_json(wb.Sheets.Lists, { defval: null });

const problems = [];
const cats = new Map();
for (const l of lists) {
  if (!l.Group) continue;
  const c = { group: tidy(l.Group), category: tidy(l.Category), sub: tidy(l['Sub Category']) };
  cats.set(`${c.group}|${c.category}|${c.sub}`, c);
}

const products = new Map();
const rates = [];
for (const r of rows) {
  const line = r['Line ID'];
  const c = { group: tidy(r.Group), category: tidy(r.Category), sub: tidy(r['Sub Category']) };
  if (!cats.has(`${c.group}|${c.category}|${c.sub}`)) problems.push(`line ${line}: category ${JSON.stringify(c)} is not in Lists`);
  const genericName = tidy(r['Generic Name'] || r['Supplier Item name']).toUpperCase();
  const manufacturer = tidy(r.Manufacturer) || 'Not stated';
  const key = nameKey(genericName);
  const pk = `${key}|${manufacturer}|${c.group}|${c.category}|${c.sub}`;
  if (!products.has(pk)) products.set(pk, { genericName, manufacturer, ...c, key, addedBy: BY });
  const form = FORMS.includes(r['Reel/Sheet']) ? r['Reel/Sheet'] : 'Not stated';
  const supply = SUPPLY.includes(r.Supply) ? r.Supply : 'Not stated';
  const plant = r.Plant === 'KOL' || r.Plant === 'AHM' ? r.Plant : 'NOT_STATED';
  const uom = tidy(r['Unit of measurement']).toUpperCase() || null;
  const rate = num(r['rate per unit']);
  const supplierItemName = tidy(r['Supplier Item name']) || genericName;
  rates.push({
    pk, supplier: tidy(r['Supplier Name']) || 'Not stated', supplierItemName, supplierItemKey: nameKey(supplierItemName),
    description: tidy(r['Supplier item Description']) || null, form, supply,
    gsmText: r['GSM range'] == null ? null : String(r['GSM range']),
    gsmFrom: num(r['GSM From']), gsmTo: num(r['GSM To']),
    uom, rate, ratePerKg: perKg(rate, uom), rateText: r['Rate as written'] == null ? null : String(r['Rate as written']),
    plant, quoteDate: date(r['Quote Date']), validTill: date(r['Valid Till']),
    sourceFile: tidy(r['Source file']) || null, source: 'SHEET', sheetLineId: num(Number(line)), addedBy: BY,
  });
}

console.log(`sheet: ${rows.length} rows, ${cats.size} categories, ${products.size} products`);
if (problems.length) { console.log(problems.slice(0, 20).join('\n')); process.exit(1); }

await ensureSupplierPortalReady();
// The quote each row came from, where the run read it: a quote the sheet covered is not offered again.
const quotes = await AutoQuote.find({}).select('fileName').lean();
const quoteOf = new Map(quotes.map((q) => [fileKey(q.fileName), q._id]));
let linked = 0;
for (const r of rates) {
  const id = r.sourceFile ? quoteOf.get(fileKey(r.sourceFile)) : null;
  r.autoQuoteId = id || null;
  if (id) linked += 1;
}
const existing = await MasterRate.estimatedDocumentCount();
console.log(`linked to a read quote: ${linked} rows; master holds ${existing} rates now`);
if (!write) { console.log('dry run: nothing written (add --write)'); await closeSupplierPortal(); process.exit(0); }
if (existing > 0) { console.error('The master already holds rates: not loading again.'); await closeSupplierPortal(); process.exit(1); }

const known = new Set((await MasterCategory.find({}).lean()).map((c) => `${c.group}|${c.category}|${c.sub}`));
const newCats = [...cats.entries()].filter(([k]) => !known.has(k)).map(([, c]) => ({ ...c, addedBy: BY }));
if (newCats.length) await MasterCategory.insertMany(newCats);
const made = await MasterProduct.insertMany([...products.values()]);
const idOf = new Map([...products.keys()].map((k, i) => [k, made[i]._id]));
const docs = rates.map(({ pk, ...r }) => ({ ...r, productId: idOf.get(pk) }));
await MasterRate.insertMany(docs);
console.log(`written: ${newCats.length} categories, ${made.length} products, ${docs.length} rates`);
await closeSupplierPortal();
process.exit(0);

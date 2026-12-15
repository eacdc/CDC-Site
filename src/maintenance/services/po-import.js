/**
 * Bringing in the Excel PO register ("Manual PO 26-27 Kolkata.xlsx"):
 *
 *   Supplier Master  → suppliers (new names only; existing ones are kept)
 *   PO Data          → purchase orders, one per PO No, its rows as lines
 *
 * The register keeps the PO-level fields (date, supplier, addresses, discount,
 * packing, freight, GST rates, terms) on a PO's first row; every row is a
 * line. A line with an Invoice No counts as billed. GST rates are fractions
 * there (0.09); here they are % (9).
 *
 * It can be run again while the register is still in use: a PO already here
 * is refreshed from the sheet unless it was made or changed in the app.
 * The PO number counter is moved up to the highest number brought in, so the
 * next PO made here follows on.
 */

import XLSX from 'xlsx';
import { ready, Supplier, PurchaseOrder, Counter, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { PO_PLANTS } from '../config.js';
import { parsePoNo, poTotals, nameKey } from './po-money.js';

// A series shared by two plants (Tangra uses Panchla's) is the owner's in the register.
const PLANT_BY_SERIES = Object.fromEntries(Object.entries(PO_PLANTS).filter(([, p]) => !p.seriesOf).map(([code, p]) => [p.series, code]));

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
const num = (v) => {
	if (typeof v === 'number') return v;
	const n = Number(String(v ?? '').replace(/,/g, '').trim());
	return Number.isFinite(n) ? n : 0;
};
const pct = (v) => Math.round(num(v) * 100 * 1000) / 1000;

function ymd(v) {
	if (typeof v === 'number') {
		const d = XLSX.SSF.parse_date_code(v);
		return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : '';
	}
	if (v instanceof Date) return v.toISOString().slice(0, 10);
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(v));
	return m ? m[0] : '';
}

function rowsOf(wb, name) {
	const ws = wb.Sheets[name];
	if (!ws) return null;
	return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
}

/** Column positions from the header row that holds `first`. */
function headerMap(aoa, first) {
	const at = aoa.findIndex((r) => r.some((c) => str(c).toLowerCase() === first.toLowerCase()));
	if (at < 0) return null;
	const cols = {};
	aoa[at].forEach((c, i) => {
		const k = str(c).toLowerCase();
		if (k && cols[k] === undefined) cols[k] = i;
	});
	return { at, cols };
}

/** The register read into plain suppliers and POs, with anything it could not use. */
export function parseRegister(buffer) {
	let wb;
	try {
		wb = XLSX.read(buffer, { type: 'buffer' });
	} catch {
		throw new ApiError(400, 'BAD_SHEET', 'That file could not be read as an Excel workbook.');
	}
	const problems = [];
	const suppliers = new Map();
	const addSupplier = (s) => {
		const key = nameKey(s.name);
		if (!key) return;
		const had = suppliers.get(key);
		if (!had) suppliers.set(key, s);
		else if (!had.gstin && s.gstin) suppliers.set(key, { ...had, ...s, name: had.name });
	};

	const master = rowsOf(wb, 'Supplier Master');
	if (master) {
		const h = headerMap(master, 'GSTIN');
		if (h) {
			const c = h.cols;
			for (const r of master.slice(h.at + 1)) {
				const name = str(r[c.client ?? 0]);
				if (!name) continue;
				addSupplier({
					name, address1: str(r[c.address1]), address2: str(r[c.address2]), address3: str(r[c.address3]),
					city: str(r[c.city]), state: str(r[c.state]), pin: str(r[c.pin]).replace(/\.0$/, ''), gstin: str(r[c.gstin]).toUpperCase(),
				});
			}
		}
	}

	const data = rowsOf(wb, 'PO Data');
	if (!data) throw new ApiError(400, 'BAD_SHEET', 'The workbook has no "PO Data" sheet.');
	const h = headerMap(data, 'PO No');
	if (!h) throw new ApiError(400, 'BAD_SHEET', 'The "PO Data" sheet has no "PO No" header.');
	const c = h.cols;
	const need = ['po date', 'supplier', 'item', 'qty', 'uom', 'rate'];
	const missing = need.filter((k) => c[k] === undefined);
	if (missing.length) throw new ApiError(400, 'BAD_SHEET', `The "PO Data" sheet has no column ${missing.join(', ')}.`);

	const pos = new Map();
	let lastPoNo = '';
	for (const [i, r] of data.slice(h.at + 1).entries()) {
		const rowNo = h.at + 2 + i;
		const item = str(r[c.item]);
		// A further line of the PO above may leave the PO No blank.
		const poNo = str(r[c['po no']]) || (item ? lastPoNo : '');
		if (!poNo && !item) continue;
		lastPoNo = poNo;
		const parsed = parsePoNo(poNo);
		if (!parsed) { problems.push(`Row ${rowNo}: "${poNo}" is not a PO number.`); continue; }
		const plant = PLANT_BY_SERIES[parsed.series];
		if (!plant) { problems.push(`Row ${rowNo}: ${poNo}: series ${parsed.series} is not a plant here.`); continue; }
		let po = pos.get(poNo);
		if (!po) {
			const date = ymd(r[c['po date']]);
			const supplierName = str(r[c.supplier]);
			if (!date || !supplierName) { problems.push(`Row ${rowNo}: ${poNo}: its first row has no date or supplier.`); continue; }
			const supplier = {
				name: supplierName, address1: str(r[c.address1]), address2: str(r[c.address2]), address3: str(r[c.address3]),
				city: str(r[c.city]), state: str(r[c.state]), pin: str(r[c.pin]).replace(/\.0$/, ''), gstin: str(r[c.gstin]).toUpperCase(),
			};
			addSupplier(supplier);
			const gstRates = [c['cgst tax rate'], c['sgst tax rate'], c['igst tax rate']].map((k) => num(r[k]));
			po = {
				poNo, plant, fy: parsed.fy, seq: parsed.seq, date, supplier,
				// The register keeps no currency: a supplier with no state, PIN or GSTIN
				// and no GST is one abroad, printed on its USD sheet (PO 202, RobotJet).
				currency: !supplier.state && !supplier.pin && !supplier.gstin && !gstRates.some(Boolean) ? 'USD' : 'INR',
				billTo: str(r[c['bill to']]), shipTo: str(r[c['ship to']]),
				discount: num(r[c.discount]), packing: num(r[c['packing charges']]), freight: num(r[c.freight]),
				cgst: pct(r[c['cgst tax rate']]), sgst: pct(r[c['sgst tax rate']]), igst: pct(r[c['igst tax rate']]),
				deliveryTerms: str(r[c['delivery terms']]), paymentTerms: str(r[c['payment terms']]), otherTerms: str(r[c['special instructions']]),
				lines: [],
			};
			pos.set(poNo, po);
		}
		if (!item) continue;
		const qty = num(r[c.qty]);
		const invoice = str(r[c['invoice no']]).replace(/\.0$/, '');
		po.lines.push({
			lineNo: po.lines.length + 1, description: item, qty, unit: str(r[c.uom]), rate: num(r[c.rate]),
			itemCode: '', assetId: '', machineName: '',
			billedQty: invoice ? qty : 0, receivedQty: 0, invoiceNos: invoice ? [invoice] : [],
		});
	}
	for (const po of pos.values()) {
		if (!po.lines.length) problems.push(`${po.poNo} has no item lines.`);
	}
	return { suppliers: [...suppliers.values()], pos: [...pos.values()].filter((p) => p.lines.length), problems };
}

/** Preview (apply = false) or bring in the register. */
export async function importRegister(user, buffer, { apply = false } = {}) {
	await ready();
	const { suppliers, pos, problems } = parseRegister(buffer);

	const known = new Map((await Supplier.find({}, { key: 1 }).lean()).map((s) => [s.key, String(s._id)]));
	const newSuppliers = suppliers.filter((s) => !known.has(nameKey(s.name)));

	const existing = new Map((await PurchaseOrder.find({ poNo: { $in: pos.map((p) => p.poNo) } }, { poNo: 1, source: 1, touched: 1 }).lean()).map((p) => [p.poNo, p]));
	const plan = { add: [], refresh: [], keep: [] };
	for (const po of pos) {
		const had = existing.get(po.poNo);
		if (!had) plan.add.push(po);
		else if (had.source === 'app' || had.touched) plan.keep.push(po.poNo);
		else plan.refresh.push(po);
	}
	const pending = pos.filter((p) => p.lines.some((l) => l.billedQty < l.qty)).length;
	const summary = {
		suppliersInSheet: suppliers.length, newSuppliers: newSuppliers.length,
		posInSheet: pos.length, linesInSheet: pos.reduce((n, p) => n + p.lines.length, 0), pendingInSheet: pending,
		add: plan.add.length, refresh: plan.refresh.length, keep: plan.keep.length, kept: plan.keep.slice(0, 20),
		highest: Object.values(pos.reduce((m, p) => {
			const k = `${p.plant} ${p.fy}`;
			if (!m[k] || m[k].seq < p.seq) m[k] = { plant: p.plant, fy: p.fy, seq: p.seq, poNo: p.poNo };
			return m;
		}, {})),
		problems: problems.slice(0, 50), problemCount: problems.length,
		applied: false,
	};
	if (!apply) return summary;

	const by = { id: String(user.id), name: user.name };
	for (const s of newSuppliers) {
		const doc = await Supplier.create({ ...s, key: nameKey(s.name), createdBy: by, updatedBy: by });
		known.set(doc.key, String(doc._id));
	}
	const docOf = (po) => ({
		...po, supplierId: known.get(nameKey(po.supplier.name)) || '', type: null, source: 'register', touched: false,
		total: poTotals(po).total, updatedBy: by,
	});
	if (plan.add.length) await PurchaseOrder.insertMany(plan.add.map((po) => ({ ...docOf(po), createdBy: by })));
	for (const po of plan.refresh) {
		await PurchaseOrder.updateOne({ poNo: po.poNo, source: 'register', touched: false }, { $set: docOf(po) });
	}
	for (const x of summary.highest) {
		await Counter.updateOne({ _id: `po:${x.plant}:${x.fy}` }, { $max: { seq: x.seq } }, { upsert: true });
	}
	await audit({
		user, entity: 'po', entityId: 'register', action: 'imported',
		note: `${summary.newSuppliers} new suppliers; ${summary.add} POs added, ${summary.refresh} refreshed, ${summary.keep} kept`,
	});
	return { ...summary, applied: true };
}

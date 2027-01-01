/**
 * Supplier bills (Manu, 3 Dec 2026): the admin uploads a bill, Claude reads
 * it and matches its lines (bill-ai.js), the admin checks it and submits.
 *
 *   reading → review → submitted        (failed: the reading did not work;
 *                    ↘ discarded         cancelled: undone after submitting)
 *
 * Every line ends on a pending PO line (first choice) or on a machine: bills
 * are taken only for machines in the tool. A PO line that has no machine (an
 * old register PO) needs one chosen on the bill, unless its PO is a stock PO
 * (the part goes to stock). Submitting adds each line's quantity to its PO
 * line's billed quantity, which moves the PO to Part billed / Billed; what
 * is not billed stays pending. A bill means the goods came (Manu): lines on
 * stock POs also go into stock, as a goods receipt linked to the bill (only
 * what was not received already), at the PO's plant. Cancelling or reopening
 * a submitted bill takes all of it back; refused while those parts are issued.
 *
 * The reading and matching only save typing (Manu): the admin can change
 * anything on the review page, add or remove lines, enter a bill by hand
 * when it could not be read, and reopen a submitted bill to change it.
 */

import { ready, Bill, Supplier, PurchaseOrder, Machine, Department, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { PLANTS, PO_PLANTS, billPlants, poTypeKeepsStock, GENERAL_ASSET, GENERAL_NAME } from '../config.js';
import { assertPlant } from '../auth.js';
import { nameKey, poTotals, lineNetRate } from './po-money.js';
import { readBill, matchLines, decideMatches, billChecks, netRate, lineNet, SURE } from './bill-ai.js';
import { receiveGoods, cancelReceipt, receiptUndoProblem, todayIst } from './stock.js';

const actorOf = (user) => ({ id: String(user.id), name: user.name });

export const BILL_FILE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_FILE_BYTES = 15 * 1024 * 1024;
/** A reading still "in progress" after this long was cut off (a server restart). */
const STALE_READ_MS = 10 * 60 * 1000;

export function billKeyOf(billNo) {
	return String(billNo || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function fileType(buffer, declared) {
	if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
	if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
	if (buffer[0] === 0x89 && buffer.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
	if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
	return BILL_FILE_TYPES[declared] ? declared : '';
}

// ── presenting ──────────────────────────────────────────────────────────

function presentMap(m) {
	// A suggestion can be only a reason (the model's guess was not usable).
	if (!m || (!m.kind && !m.reason)) return null;
	return { kind: m.kind, poNo: m.poNo || '', poLine: m.poLine ?? null, assetId: m.assetId || '', machineName: m.machineName || '', by: m.by || '', confidence: m.confidence ?? null, reason: m.reason || '' };
}

function presentBill(b, { full = false } = {}) {
	const mapped = (b.lines || []).filter((l) => l.map?.kind).length;
	const out = {
		billId: b.billId, plant: b.plant, plantName: PLANTS[b.plant]?.name || b.plant, status: b.status, error: b.error || '',
		supplierId: b.supplierId || '', supplierName: b.supplier?.name || '', billNo: b.billNo || '', billDate: b.billDate || '',
		currency: b.currency || 'INR', total: b.total || 0, lineCount: (b.lines || []).length, mappedCount: mapped,
		poNos: [...new Set((b.lines || []).map((l) => l.map?.poNo).filter(Boolean))],
		machines: [...new Set((b.lines || []).map((l) => l.map?.assetId).filter(Boolean))],
		createdAt: b.createdAt, createdBy: b.createdBy?.name || '', submittedAt: b.submittedAt || null,
	};
	if (full) {
		Object.assign(out, {
			supplier: b.supplier || {}, supplierMatch: b.supplierMatch || '', buyerGstin: b.buyerGstin || '', poRefs: b.poRefs || [],
			lines: (b.lines || []).map((l) => ({
				lineNo: l.lineNo, description: l.description, hsn: l.hsn || '', qty: l.qty, unit: l.unit || '', rate: l.rate, discPct: l.discPct || 0, amount: l.amount,
				gstRate: l.gstRate, machineHint: l.machineHint || '', map: presentMap(l.map), suggested: presentMap(l.suggested), flags: l.flags || [],
			})),
			discount: b.discount || 0, packing: b.packing || 0, freight: b.freight || 0, otherCharges: b.otherCharges || 0,
			cgst: b.cgst || 0, sgst: b.sgst || 0, igst: b.igst || 0, roundOff: b.roundOff || 0,
			aiNotes: b.aiNotes || '', model: b.model || '', readAt: b.readAt || null,
			submittedBy: b.submittedBy?.name || '', grnNos: b.grnNos || [], cancelledAt: b.cancelledAt || null, cancelledBy: b.cancelledBy?.name || '', cancelReason: b.cancelReason || '',
			checks: billChecks(b),
			sure: SURE,
		});
	}
	return out;
}

// ── PO lines a bill can go to ──────────────────────────────────────────

/**
 * Pending PO lines a bill from this supplier can bill: the supplier's open
 * POs in the plant (Panchla and Tangra count as one: billPlants), and any PO
 * there whose number is printed on the bill.
 * `exceptBillId`: a submitted bill's own quantities do not count against it.
 */
export async function pendingPoLines(plant, supplierId, poRefs = []) {
	const refs = (poRefs || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
	const or = [];
	if (supplierId) or.push({ supplierId });
	if (refs.length) or.push({ poNo: { $in: refs } });
	if (!or.length) return [];
	const pos = await PurchaseOrder.find({ plant: { $in: billPlants(plant) }, closed: { $ne: true }, $or: or }).sort({ date: -1 }).limit(200).lean();
	const out = [];
	for (const po of pos) {
		const stock = poTypeKeepsStock(po.type, po.addToStock);
		for (const l of po.lines) {
			const pending = Math.round(((l.qty || 0) - (l.billedQty || 0)) * 1000) / 1000;
			// A reopened PO offers its lines even when they are billed in full.
			if (pending <= 0 && !po.reopened) continue;
			out.push({
				poNo: po.poNo, plant: po.plant, plantName: PLANTS[po.plant]?.name || po.plant, poDate: po.date, line: l.lineNo, description: l.description, qty: l.qty, qtyPending: Math.max(0, pending), unit: l.unit, rate: lineNetRate(l),
				assetId: l.assetId || '', machineName: l.machineName || '', stock, supplierName: po.supplier?.name || '', sameSupplier: po.supplierId === supplierId,
			});
		}
	}
	return out;
}

async function plantMachines(plant) {
	const [machines, depts] = await Promise.all([
		Machine.find({ plant, retired: { $ne: true } }, { assetId: 1, name: 1, make: 1, model: 1, machineType: 1, departmentCode: 1 }).lean(),
		Department.find({}, { code: 1, name: 1 }).lean(),
	]);
	const dept = new Map(depts.map((d) => [d.code, d.name]));
	return machines.map((m) => ({ assetId: m.assetId, name: m.name, make: m.make || '', model: m.model || '', type: m.machineType || '', department: dept.get(m.departmentCode) || m.departmentCode }));
}

async function matchSupplier(read) {
	const gstin = String(read?.gstin || '').toUpperCase().replace(/\s/g, '');
	if (/^[0-9]{2}[A-Z0-9]{13}$/.test(gstin)) {
		const s = await Supplier.findOne({ gstin }).lean();
		if (s) return { supplier: s, how: 'gstin' };
	}
	const key = nameKey(read?.name);
	if (key) {
		const s = await Supplier.findOne({ key }).lean();
		if (s) return { supplier: s, how: 'name' };
	}
	return { supplier: null, how: '' };
}

// ── reading ─────────────────────────────────────────────────────────────

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Reads the bill's files and fills it in; never throws (a failure is the bill's status). */
async function runRead(billId, files) {
	try {
		const { bill: r, model } = await readBill(files);
		const b = await Bill.findOne({ billId });
		if (!b || b.status !== 'reading') return;
		b.read = r;
		b.model = model;
		b.readAt = new Date();
		if (!r.isBill) {
			b.status = 'failed';
			b.error = 'This does not look like a bill or tax invoice. Upload the bill itself.';
			b.aiNotes = r.notes || '';
			await b.save();
			return;
		}
		const s = r.supplier || {};
		const { supplier, how } = await matchSupplier(s);
		b.supplierId = supplier ? String(supplier._id) : '';
		b.supplierMatch = how;
		b.supplier = {
			name: supplier?.name || s.name || '', gstin: String(s.gstin || supplier?.gstin || '').toUpperCase(), address: s.address || '',
			city: s.city || supplier?.city || '', state: s.state || supplier?.state || '', pin: s.pin || supplier?.pin || '',
		};
		b.buyerGstin = String(r.buyerGstin || '').toUpperCase().replace(/\s/g, '');
		b.billNo = r.billNo || '';
		b.billKey = billKeyOf(r.billNo);
		b.billDate = /^\d{4}-\d{2}-\d{2}$/.test(r.billDate || '') ? r.billDate : '';
		b.currency = String(r.currency || 'INR').toUpperCase() === 'USD' ? 'USD' : 'INR';
		b.poRefs = r.poRefs || [];
		for (const k of ['discount', 'packing', 'freight', 'otherCharges', 'cgst', 'sgst', 'igst', 'roundOff', 'total']) b[k] = n(r[k]);
		b.aiNotes = r.notes || '';
		const lines = (r.lines || []).map((l, i) => ({
			lineNo: i + 1, description: l.description || '', hsn: l.hsn || '', qty: n(l.qty), unit: l.unit || '', rate: n(l.rate),
			discPct: Math.min(100, Math.max(0, n(l.discPct))),
			amount: n(l.amount) || lineNet({ qty: n(l.qty), rate: n(l.rate), discPct: n(l.discPct) }), gstRate: n(l.gstRate) || null, machineHint: l.machineHint || '',
		}));

		// Matching: the supplier's pending PO lines first, then the plant's machines.
		const poLines = await pendingPoLines(b.plant, b.supplierId, b.poRefs);
		const machines = await plantMachines(b.plant);
		let decided = lines.map(() => null);
		if (lines.length && (poLines.length || machines.length)) {
			const { matches } = await matchLines({
				supplierName: b.supplier.name, billPoRefs: b.poRefs, lines,
				poLines: poLines.map((p) => ({ poNo: p.poNo, line: p.line, description: p.description, qtyPending: p.qtyPending, unit: p.unit, rate: p.rate, machine: p.assetId ? `${p.assetId} ${p.machineName}` : (p.stock ? 'for stock' : null), poDate: p.poDate })),
				machines,
			});
			const candidates = new Map(poLines.map((p) => [`${p.poNo}#${p.line}`, p]));
			decided = decideMatches(lines, matches, candidates, new Map(machines.map((m) => [m.assetId, m.name])));
		}
		b.lines = lines.map((l, i) => {
			const d = decided[i];
			if (!d || !d.kind) return { ...l, map: {}, suggested: d?.reason ? { kind: '', reason: d.reason, confidence: d.confidence } : null, flags: [] };
			const m = { kind: d.kind, poNo: d.poNo, poLine: d.poLine, assetId: d.assetId, machineName: d.machineName, by: 'ai', confidence: d.confidence, reason: d.reason };
			return d.applied ? { ...l, map: m, suggested: null, flags: d.flags } : { ...l, map: {}, suggested: m, flags: d.flags };
		});
		b.status = 'review';
		b.error = '';
		await b.save();
	} catch (err) {
		console.error('[maintenance] bill read failed', billId, err?.message);
		await Bill.updateOne({ billId, status: 'reading' }, { $set: { status: 'failed', error: `The bill could not be read: ${String(err?.message || err).slice(0, 300)}` } }).catch(() => {});
	}
}

/** Uploads the bill's files and starts reading them. `files`: [{ buffer, originalname, mimetype }]. */
export async function createBill(user, { plant, files }) {
	await ready();
	assertPlant(user, plant);
	if (!files?.length) throw new ApiError(400, 'NO_FILE', 'Choose the bill: a PDF or photos of its pages.');
	const kept = [];
	for (const f of files) {
		const type = fileType(f.buffer, f.mimetype);
		if (!type) throw new ApiError(400, 'BAD_FILE', `${f.originalname || 'A file'} is not a PDF or a photo (JPEG, PNG, WebP).`);
		if (f.buffer.length > MAX_FILE_BYTES) throw new ApiError(413, 'FILE_TOO_LARGE', `${f.originalname || 'A file'} is too large (15 MB at most).`);
		kept.push({ buffer: f.buffer, type, name: f.originalname || '' });
	}
	const { uploadBuffer } = await import('../../lib/r2-storage.js');
	const stored = [];
	for (const f of kept) {
		const { key } = await uploadBuffer({ folder: `maintenance-bills/${plant}`, buffer: f.buffer, contentType: f.type });
		stored.push({ key, name: f.name, type: f.type, size: f.buffer.length });
	}
	const billId = `BL-${plant}-${String(await nextSeq(`bill:${plant}`)).padStart(4, '0')}`;
	const b = await Bill.create({ billId, plant, status: 'reading', files: stored, createdBy: actorOf(user), updatedBy: actorOf(user) });
	await audit({ user, entity: 'bill', entityId: billId, action: 'uploaded', note: stored.map((s) => s.name).join(', ') });
	setImmediate(() => { runRead(billId, kept.map((f) => ({ buffer: f.buffer, type: f.type }))); });
	return presentBill(b.toObject(), { full: true });
}

async function findBill(user, billId) {
	await ready();
	const b = await Bill.findOne({ billId });
	if (!b) throw new ApiError(404, 'UNKNOWN_BILL', `No bill ${billId}.`);
	assertPlant(user, b.plant);
	if (b.status === 'reading' && Date.now() - new Date(b.updatedAt).getTime() > STALE_READ_MS) {
		b.status = 'failed';
		b.error = 'The reading was interrupted. Press Read again.';
		await b.save();
	}
	return b;
}

/** Reads the bill again from its stored files (after a failure, or to start over). */
export async function rereadBill(user, billId) {
	const b = await findBill(user, billId);
	if (!['review', 'failed'].includes(b.status)) throw new ApiError(409, 'NOT_EDITABLE', `${billId} is ${b.status}.`);
	const { viewUrl } = await import('../../lib/r2-storage.js');
	const files = await Promise.all(b.files.map(async (f) => ({ url: await viewUrl(f.key, 900), type: f.type })));
	b.status = 'reading';
	b.error = '';
	b.updatedBy = actorOf(user);
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'reread' });
	setImmediate(() => { runRead(billId, files); });
	return presentBill(b.toObject(), { full: true });
}

export async function getBill(user, billId) {
	const b = await findBill(user, billId);
	const bill = presentBill(b.toObject(), { full: true });
	const { viewUrl } = await import('../../lib/r2-storage.js');
	bill.files = await Promise.all(b.files.map(async (f) => ({ name: f.name, type: f.type, size: f.size, url: await viewUrl(f.key, 3600) })));
	const warnings = [];
	if (b.status === 'review' || b.status === 'submitted') {
		const mine = PO_PLANTS[b.plant]?.gstin;
		// Tangra and Panchla share a GSTIN: only another GSTIN means another plant.
		const other = Object.entries(PO_PLANTS).find(([code, p]) => code !== b.plant && p.gstin && p.gstin !== mine && p.gstin === b.buyerGstin);
		if (other) warnings.push(`This bill is addressed to ${PLANTS[other[0]].name} (GSTIN ${b.buyerGstin}), not ${PLANTS[b.plant].name}.`);
		else if (b.buyerGstin && mine && b.buyerGstin !== mine) warnings.push(`The buyer GSTIN on the bill (${b.buyerGstin}) is not ${PLANTS[b.plant].name}'s (${mine}).`);
		if (b.supplierId && b.billKey) {
			const dup = await Bill.findOne({ billId: { $ne: b.billId }, supplierId: b.supplierId, billKey: b.billKey, status: 'submitted' }, { billId: 1 }).lean();
			if (dup) warnings.push(`Bill no. ${b.billNo} from this supplier is already submitted as ${dup.billId}.`);
		}
		if (!bill.checks.totalOk && b.total) warnings.push(`The lines, charges and taxes come to ${bill.checks.worked}, the bill's total is ${b.total}. Check the figures.`);
		if (bill.checks.badLines) warnings.push(`${bill.checks.badLines} line(s) where qty × rate is not the amount.`);
	}
	bill.warnings = warnings;
	bill.goesToPlants = billPlants(b.plant);
	bill.poOptions = b.status === 'review' ? await pendingPoLines(b.plant, b.supplierId, b.poRefs) : [];
	return { bill };
}

/**
 * The bill as one PDF: the mapping page(s), then the supplier's bill as
 * uploaded. Returns { pdf, filename }.
 */
export async function billPdf(user, billId) {
	const b = await findBill(user, billId);
	if (['reading', 'discarded'].includes(b.status)) throw new ApiError(409, 'NOT_READY', `${billId} is ${b.status}.`);
	const { viewUrl } = await import('../../lib/r2-storage.js');
	const files = await Promise.all(b.files.map(async (f) => {
		try {
			const res = await fetch(await viewUrl(f.key, 300));
			if (!res.ok) throw new Error(String(res.status));
			return { name: f.name, type: f.type, buffer: Buffer.from(await res.arrayBuffer()) };
		} catch {
			return { name: f.name, type: 'missing', buffer: Buffer.alloc(0) };
		}
	}));
	const { buildBillPdf } = await import('./bill-pdf.js');
	const poNos = [...new Set(b.lines.map((l) => l.map?.poNo).filter(Boolean))];
	const pos = poNos.length ? await PurchaseOrder.find({ poNo: { $in: poNos } }, { poNo: 1, date: 1 }).lean() : [];
	const poDates = Object.fromEntries(pos.map((p) => [p.poNo, p.date]));
	const pdf = await buildBillPdf(presentBill(b.toObject(), { full: true }), files, poDates);
	const safe = (s) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
	return { pdf, filename: [b.billId, safe(b.supplier?.name).slice(0, 40), safe(b.billNo)].filter(Boolean).join('_') + '.pdf' };
}

export async function listBills(user, q = {}) {
	await ready();
	const plants = q.plant ? (assertPlant(user, q.plant), [q.plant]) : user.visiblePlants;
	const filter = { plant: { $in: plants }, status: { $ne: 'discarded' } };
	if (q.poNo) filter['lines.map.poNo'] = q.poNo;
	if (q.assetId) filter['lines.map.assetId'] = q.assetId;
	const docs = await Bill.find(filter, { read: 0 }).sort({ createdAt: -1 }).limit(1000).lean();
	// A reading cut off by a restart shows as failed here too.
	for (const d of docs) {
		if (d.status === 'reading' && Date.now() - new Date(d.updatedAt).getTime() > STALE_READ_MS) { d.status = 'failed'; d.error = 'The reading was interrupted.'; }
	}
	return { bills: docs.map((d) => presentBill(d)) };
}

// ── review: corrections and mapping ────────────────────────────────────

/**
 * Saves the admin's corrections. `lines[].map`: { kind: 'po', poNo, poLine,
 * assetId? } | { kind: 'machine', assetId } | null. A mapping saved here is
 * the admin's (by: 'admin').
 */
export async function saveBill(user, billId, body) {
	const b = await findBill(user, billId);
	if (b.status !== 'review') throw new ApiError(409, 'NOT_EDITABLE', `${billId} is ${b.status}; only a bill in review can be changed.`);
	const supplierBefore = b.supplierId;
	if (body.supplierId !== undefined) {
		if (body.supplierId) {
			const s = await Supplier.findById(body.supplierId).lean().catch(() => null);
			if (!s) throw new ApiError(400, 'UNKNOWN_SUPPLIER', 'Choose a supplier from the list.');
			if (String(s._id) !== b.supplierId) b.supplierMatch = 'admin';
			b.supplierId = String(s._id);
			const prev = b.toObject().supplier || {};
			b.supplier = { ...prev, name: s.name, gstin: s.gstin || prev.gstin || '' };
		} else {
			b.supplierId = '';
		}
	}
	for (const k of ['billNo', 'billDate', 'currency']) if (body[k] !== undefined) b[k] = body[k];
	b.billKey = billKeyOf(b.billNo);
	for (const k of ['discount', 'packing', 'freight', 'otherCharges', 'cgst', 'sgst', 'igst', 'roundOff', 'total']) if (body[k] !== undefined) b[k] = body[k];
	if (body.lines) {
		const poLines = await pendingPoLines(b.plant, b.supplierId, b.poRefs);
		const cand = new Map(poLines.map((p) => [`${p.poNo}#${p.line}`, p]));
		const assetIds = [...new Set(body.lines.map((l) => l.map?.assetId).filter(Boolean))];
		const machines = new Map((await Machine.find({ assetId: { $in: assetIds }, plant: { $in: billPlants(b.plant) } }, { assetId: 1, name: 1 }).lean()).map((m) => [m.assetId, m.name]));
		machines.set(GENERAL_ASSET, GENERAL_NAME);
		const where = billPlants(b.plant).map((p) => PLANTS[p].name).join(' or ');
		const before = new Map(b.lines.map((l) => [l.lineNo, l]));
		b.lines = body.lines.map((l, i) => {
			const old = before.get(l.lineNo) || {};
			const line = {
				lineNo: i + 1, description: l.description, hsn: l.hsn || '', qty: l.qty, unit: l.unit || '', rate: l.rate, discPct: l.discPct || 0,
				amount: l.amount ?? lineNet(l), gstRate: l.gstRate ?? null, machineHint: old.machineHint || '',
				suggested: old.suggested || null, flags: [], map: {},
			};
			const m = l.map;
			if (m?.kind === 'po') {
				const c = cand.get(`${m.poNo}#${m.poLine}`);
				if (!c && b.supplierId !== supplierBefore) {
					// The supplier was changed: a match to the old supplier's PO no longer fits.
					line.flags.push(`Match to ${m.poNo} line ${m.poLine} removed: it is not this supplier's pending PO line`);
					return line;
				}
				if (!c) throw new ApiError(400, 'UNKNOWN_PO_LINE', `Line ${i + 1}: ${m.poNo} line ${m.poLine} is not a pending line of this supplier's POs.`);
				const assetId = c.assetId || m.assetId || '';
				if (assetId && !c.assetId && !machines.has(assetId)) throw new ApiError(400, 'UNKNOWN_MACHINE', `Line ${i + 1}: no machine ${assetId} in ${where}.`);
				const same = old.map?.kind === 'po' && old.map.poNo === c.poNo && old.map.poLine === c.line && (old.map.assetId || '') === assetId;
				line.map = { kind: 'po', poNo: c.poNo, poLine: c.line, assetId, machineName: c.machineName || machines.get(assetId) || '', by: same ? old.map.by : 'admin', confidence: same ? old.map.confidence : null, reason: same ? old.map.reason : '' };
				if (Number(l.qty) > c.qtyPending + 1e-9) line.flags.push(`More than the PO has pending (${c.qtyPending} left)`);
				const rate = netRate(l);
				if (rate > c.rate * 1.005 && c.rate > 0) line.flags.push(`Rate ${rate}${l.discPct ? ` (after ${l.discPct}% discount)` : ''} is above the PO rate ${c.rate}`);
			} else if (m?.kind === 'machine') {
				if (!machines.has(m.assetId)) throw new ApiError(400, 'UNKNOWN_MACHINE', `Line ${i + 1}: no machine ${m.assetId} in ${where}.`);
				const same = old.map?.kind === 'machine' && old.map.assetId === m.assetId;
				line.map = { kind: 'machine', assetId: m.assetId, machineName: machines.get(m.assetId), by: same ? old.map.by : 'admin', confidence: same ? old.map.confidence : null, reason: same ? old.map.reason : '' };
			}
			return line;
		});
	}
	b.updatedBy = actorOf(user);
	await b.save();
	return getBill(user, billId);
}

/** Admin: a new supplier from what was read on the bill, then set on it. */
export async function supplierFromBill(user, billId, body) {
	const b = await findBill(user, billId);
	if (b.status !== 'review') throw new ApiError(409, 'NOT_EDITABLE', `${billId} is ${b.status}.`);
	const { saveSupplier } = await import('./purchase.js');
	const s = await saveSupplier(user, null, body);
	b.supplierId = s.id;
	b.supplierMatch = 'admin';
	b.supplier = { ...(b.toObject().supplier || {}), name: s.name, gstin: s.gstin };
	await b.save();
	return getBill(user, billId);
}

/** Submits a reviewed bill: every line on a PO line or a machine; adds the quantities to the PO lines. */
export async function submitBill(user, billId) {
	const b = await findBill(user, billId);
	if (b.status !== 'review') throw new ApiError(409, 'NOT_EDITABLE', `${billId} is ${b.status}.`);
	const problems = [];
	if (!b.supplierId) problems.push('choose the supplier');
	if (!b.billNo) problems.push('enter the bill number');
	if (!b.billDate) problems.push('enter the bill date');
	if (!b.lines.length) problems.push('the bill has no lines');
	const poNos = [...new Set(b.lines.map((l) => l.map?.poNo).filter(Boolean))];
	const pos = new Map((await PurchaseOrder.find({ poNo: { $in: poNos } })).map((p) => [p.poNo, p]));
	for (const l of b.lines) {
		const m = l.map || {};
		if (!m.kind) { problems.push(`line ${l.lineNo}: match it to a PO line or a machine`); continue; }
		if (m.kind === 'po') {
			const po = pos.get(m.poNo);
			if (!po || po.closed) { problems.push(`line ${l.lineNo}: ${m.poNo} is closed or gone`); continue; }
			if (po.supplierId !== b.supplierId) { problems.push(`line ${l.lineNo}: ${m.poNo} is another supplier's PO`); continue; }
			if (!po.lines.find((x) => x.lineNo === m.poLine)) { problems.push(`line ${l.lineNo}: ${m.poNo} has no line ${m.poLine}`); continue; }
			if (!m.assetId && !poTypeKeepsStock(po.type, po.addToStock)) problems.push(`line ${l.lineNo}: choose the machine, or General (${m.poNo} line ${m.poLine} names none)`);
		}
		if (!(l.qty > 0)) problems.push(`line ${l.lineNo}: enter the quantity`);
	}
	if (problems.length) throw new ApiError(400, 'BILL_INCOMPLETE', `Before submitting: ${problems.slice(0, 6).join('; ')}${problems.length > 6 ? '…' : ''}.`);
	const dup = await Bill.findOne({ billId: { $ne: b.billId }, supplierId: b.supplierId, billKey: b.billKey, status: 'submitted' }, { billId: 1 }).lean();
	if (dup) throw new ApiError(409, 'DUPLICATE_BILL', `Bill no. ${b.billNo} from this supplier is already submitted as ${dup.billId}.`);

	for (const l of b.lines) {
		if (l.map?.kind !== 'po') continue;
		const po = pos.get(l.map.poNo);
		const line = po.lines.find((x) => x.lineNo === l.map.poLine);
		line.billedQty = Math.round(((line.billedQty || 0) + l.qty) * 1000) / 1000;
		line.invoiceNos = [...(line.invoiceNos || []), b.billNo];
		po.touched = true;
		po.markModified('lines');
	}
	for (const po of pos.values()) {
		po.total = poTotals(po).total;
		await po.save();
	}
	// The goods came with the bill: stock PO lines into stock (what was not received yet).
	const grnNos = [];
	for (const po of pos.values()) {
		if (!poTypeKeepsStock(po.type, po.addToStock)) continue;
		const want = new Map();
		for (const l of b.lines.filter((x) => x.map?.poNo === po.poNo)) want.set(l.map.poLine, (want.get(l.map.poLine) || 0) + l.qty);
		const lines = [...want].map(([poLine, qty]) => {
			const line = po.lines.find((x) => x.lineNo === poLine);
			const left = Math.max(0, Math.round(((line.qty || 0) - (line.receivedQty || 0)) * 1000) / 1000);
			return { poLine, qty: Math.min(qty, left) };
		}).filter((x) => x.qty > 0);
		if (!lines.length) continue;
		const { grn } = await receiveGoods(user, { poNo: po.poNo, date: todayIst(), challanNo: b.billNo, note: `With bill ${b.billId}`, lines, billId: b.billId });
		grnNos.push(grn.grnNo);
	}
	b.grnNos = grnNos;
	b.status = 'submitted';
	b.submittedAt = new Date();
	b.submittedBy = actorOf(user);
	b.updatedBy = actorOf(user);
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'submitted', note: `${b.supplier?.name} ${b.billNo}; ${b.currency} ${b.total}; POs ${poNos.join(', ') || '—'}` });
	return getBill(user, billId);
}

/** Takes a submitted bill's quantities and bill no. off its PO lines again, and its goods back out of stock. */
async function unbill(user, b, reason) {
	for (const g of b.grnNos || []) {
		const problem = await receiptUndoProblem(g);
		if (problem) throw new ApiError(409, 'STOCK_USED', problem);
	}
	for (const g of b.grnNos || []) await cancelReceipt(user, g, `Bill ${b.billId}: ${reason}`, { fromBill: true }).catch((err) => { if (err.code !== 'ALREADY_CANCELLED') throw err; });
	b.grnNos = [];
	const poNos = [...new Set(b.lines.map((l) => l.map?.poNo).filter(Boolean))];
	for (const po of await PurchaseOrder.find({ poNo: { $in: poNos } })) {
		for (const l of b.lines.filter((x) => x.map?.poNo === po.poNo)) {
			const line = po.lines.find((x) => x.lineNo === l.map.poLine);
			if (!line) continue;
			line.billedQty = Math.max(0, Math.round(((line.billedQty || 0) - l.qty) * 1000) / 1000);
			const at = (line.invoiceNos || []).lastIndexOf(b.billNo);
			if (at >= 0) line.invoiceNos.splice(at, 1);
		}
		po.markModified('lines');
		await po.save();
	}
}

/** Undoes a submitted bill: its quantities come off the PO lines again. */
export async function cancelBill(user, billId, reason) {
	const b = await findBill(user, billId);
	if (b.status !== 'submitted') throw new ApiError(409, 'NOT_SUBMITTED', `${billId} is ${b.status}.`);
	await unbill(user, b, `cancelled: ${reason}`);
	b.status = 'cancelled';
	b.cancelledAt = new Date();
	b.cancelledBy = actorOf(user);
	b.cancelReason = reason;
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'cancelled', note: reason });
	return getBill(user, billId);
}

/** Reopens a submitted bill for changes: its quantities come off the PO lines until it is submitted again. */
export async function reopenBill(user, billId) {
	const b = await findBill(user, billId);
	if (b.status !== 'submitted') throw new ApiError(409, 'NOT_SUBMITTED', `${billId} is ${b.status}.`);
	await unbill(user, b, 'reopened to change it');
	b.status = 'review';
	b.submittedAt = null;
	b.submittedBy = null;
	b.updatedBy = actorOf(user);
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'reopened' });
	return getBill(user, billId);
}

/** A bill that could not be read, filled in by hand: to review with no lines yet. */
export async function enterByHand(user, billId) {
	const b = await findBill(user, billId);
	if (b.status !== 'failed') throw new ApiError(409, 'NOT_FAILED', `${billId} is ${b.status}.`);
	b.status = 'review';
	b.error = '';
	b.updatedBy = actorOf(user);
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'by-hand' });
	return getBill(user, billId);
}

/** Drops a bill that was never submitted (uploaded by mistake, not a bill). */
export async function discardBill(user, billId) {
	const b = await findBill(user, billId);
	if (!['review', 'failed', 'reading'].includes(b.status)) throw new ApiError(409, 'NOT_EDITABLE', `${billId} is ${b.status}; cancel it instead.`);
	b.status = 'discarded';
	b.updatedBy = actorOf(user);
	await b.save();
	await audit({ user, entity: 'bill', entityId: billId, action: 'discarded' });
	return { ok: true };
}

export { presentBill };

/**
 * Bills: upload a scan, read it, confirm and map, run the checks, pass or hold,
 * post reasons, reject. Reading is done in the background (bills/queue.js):
 * an upload answers at once with the bill queued.
 */

import { Router } from 'express';
import { db, oid, jsonable, utcnow, ObjectId } from '../db.js';
import { h, ApiError } from '../errors.js';
import { audit } from '../audit.js';
import { requireRole } from '../auth.js';
import { saveFile, loadFile, sendBytes } from '../files.js';
import { financialYear, todayIST } from '../initialise/parse.js';
import { extract, ExtractionError } from '../bills/extract.js';
import { normalise, proposeMapping, reconcileTotals, runChecks, splitPlateLines, namedOrders, sameBills, toolNumbersOf, BLOCKING } from '../bills/logic.js';
import { pagesInWorker } from '../measure/worker.js';
import { storePacket, PASSED, packetName } from '../packet.js';
import { upload, rateCardFor } from './core.js';
import { qbool } from './orders.js';
import { parse, z, isoDate } from '../validate.js';
import { jobCodesOf } from '../erp.js';
import { syncOrder } from '../fms.js';
import { changesOf, editUntil, EDIT_DAYS, firstPassed, inEditWeek, keepReasons } from '../bills/edit.js';
import { istStamp } from '../po.js';
import { kick, setWorker, queuePositions } from '../bills/queue.js';

const router = Router();
const coordinator = requireRole('coordinator');
const OPEN = ['draft', 'held'];
const SCAN_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
export const ORDER_FIELDS = Object.fromEntries([
	'order_code', 'tool_type', 'tool_no', 'repeat_no', 'order_date', 'description', 'job_code', 'mis_numbers', 'estimate', 'billing_status',
	'invoice_id', 'vendor_id', 'cancelled', 'received', 'received_date', 'legacy', 'more_job_codes', 'client', 'product', 'po_group',
].map((k) => [k, 1]));

const failedChecks = (inv) => (inv.checks || []).filter((c) => !c.passed);
const words = (s) => String(s).replace(/_/g, ' ');
const WAITING = ['queued', 'reading'];
/** A bill still in the reading queue cannot be changed yet (the reader would overwrite it). */
function notWhileReading(inv) {
	if (WAITING.includes(inv.read_state)) throw new ApiError(409, 'This bill is still being read. Try again once it is read.');
}

/** A bill that is not passed yet, or one that passed in the last 7 days. */
function mustBeEditable(inv, doing) {
	if (OPEN.includes(inv.status) || inEditWeek(inv)) return;
	const until = PASSED.includes(inv.status) ? editUntil(inv) : null;
	throw new ApiError(409, until
		? `This bill cannot be ${doing} any more. A passed bill can be edited for ${EDIT_DAYS} days, and for this one that ended on ${istStamp(until)}.`
		: `A ${words(inv.status)} bill cannot be ${doing}`);
}

async function invoiceFor(id) {
	const inv = await db().collection('invoices').findOne({ _id: oid(id, 'Bill not found') });
	if (!inv || inv.legacy) throw new ApiError(404, 'Bill not found');
	return inv;
}

/** Open orders of this vendor: what a bill line can be mapped to. */
async function candidates(vendorId) {
	return db().collection('orders')
		.find({ vendor_id: vendorId, billing_status: 'unbilled', cancelled: { $ne: true } }, { projection: ORDER_FIELDS })
		.sort({ order_date: 1, tool_no: 1 }).toArray();
}

/** The orders this passed bill has billed. */
async function ordersOn(inv) {
	return db().collection('orders').find({ invoice_id: inv._id, billing_status: 'billed' }).sort({ order_date: 1, tool_no: 1 }).toArray();
}

/** This vendor's other bills that still count (not the rejected ones). */
async function otherBills(inv) {
	return db().collection('invoices')
		.find({ vendor_id: inv.vendor_id, _id: { $ne: inv._id }, status: { $ne: 'rejected' } }, { projection: { invoice_no: 1, invoice_date: 1, fy: 1, legacy: 1, status: 1 } }).toArray();
}

/**
 * Why a line of an open bill has no order: the order it names is billed already,
 * so it is not offered. -> { line index: [{ order_code, invoice_no, billed_date }] }
 */
async function billedOrdersOf(inv) {
	const open = (inv.lines || []).map((ln, i) => [ln, i]).filter(([ln]) => !ln.order_id);
	const numbers = [...new Set(open.flatMap(([ln]) => toolNumbersOf(ln)))];
	if (!numbers.length) return {};
	const billed = await db().collection('orders')
		.find({ vendor_id: inv.vendor_id, billing_status: 'billed', tool_no: { $in: numbers }, cancelled: { $ne: true } },
			{ projection: { order_code: 1, tool_type: 1, tool_no: 1, invoice_no: 1, billed_date: 1 } })
		.sort({ order_date: -1 }).toArray();
	const out = {};
	for (const [ln, i] of open) {
		const named = namedOrders(ln, billed);
		if (named.length) out[i] = named.map((o) => ({ order_code: o.order_code, invoice_no: o.invoice_no ?? null, billed_date: o.billed_date ?? null }));
	}
	return out;
}

async function cardsFor(vendor, inv, orders) {
	const on = inv.invoice_date || todayIST();
	const types = new Set([...(vendor.tool_types || []), ...Object.values(orders).map((o) => o.tool_type)]);
	const used = new Set(inv.lines.filter((ln) => ln.order_id && orders[String(ln.order_id)]).map((ln) => orders[String(ln.order_id)].tool_type));
	const out = {};
	for (const t of used.size ? used : types) out[t] = await rateCardFor(vendor._id, t, on);
	return out;
}

function assignKeys(checks) {
	const seen = new Map();
	for (const c of checks) {
		const k = `${c.code}|${c.line ?? ''}`;
		seen.set(k, (seen.get(k) || 0) + 1);
		c.key = `${c.code}-${c.line === null || c.line === undefined ? '' : c.line}-${seen.get(k)}`;
	}
}

function orderBrief(o) {
	const est = o.estimate || {};
	return {
		id: String(o._id), order_code: o.order_code, tool_type: o.tool_type, tool_no: o.tool_no ?? null, repeat_no: o.repeat_no || 0,
		order_date: o.order_date ?? null, description: o.description ?? null, tentative: est.available ? est.total ?? null : null,
		billing_status: o.billing_status ?? null, cancelled: o.cancelled || false,
		// what tells one order from another in the list a bill line is mapped from
		jobs: jobCodesOf(o), mis: (o.mis_numbers || []).map(String), client: o.client || null, product: o.product || null,
		size_cm: est.size_cm ?? null,
		po_group: o.po_group?.no ?? null, // the shared PO it is on, when that PO has several tools
	};
}

const idOf = (x) => (x instanceof ObjectId ? x : ObjectId.isValid(String(x)) ? new ObjectId(String(x)) : null);

export async function invoiceView(inv) {
	const d0 = db();
	const d = jsonable(inv);
	const v = inv.vendor_id ? await d0.collection('vendors').findOne({ _id: inv.vendor_id }) : null;
	d.vendor_name = v ? v.name : null;
	d.read_state = inv.read_state || 'done';
	d.queue_position = inv.read_state === 'queued' ? (await queuePositions()).get(String(inv._id)) ?? null : null;
	const ids = new Map();
	for (const ln of inv.lines || []) {
		for (const x of [ln.order_id, ...(ln.options || [])]) {
			const id = x ? idOf(x) : null;
			if (id) ids.set(String(id), id);
		}
	}
	const orders = {};
	if (ids.size) for (const o of await d0.collection('orders').find({ _id: { $in: [...ids.values()] } }, { projection: ORDER_FIELDS }).toArray()) orders[String(o._id)] = o;
	const editWeek = inEditWeek(inv);
	const open = OPEN.includes(inv.status) || editWeek;
	// while a passed bill can be edited, its own orders are offered with the open ones
	const cands = open && inv.vendor_id ? [...(editWeek ? await ordersOn(inv) : []), ...await candidates(inv.vendor_id)] : [];
	for (const o of cands) if (!orders[String(o._id)]) orders[String(o._id)] = o;
	d.orders = Object.fromEntries(Object.entries(orders).map(([k, o]) => [k, orderBrief(o)]));
	d.candidate_ids = cands.map((o) => String(o._id));
	const readable = open && inv.vendor_id && !WAITING.includes(inv.read_state);
	d.same_bills = readable ? sameBills(inv, await otherBills(inv)).map((x) => ({
		id: x.legacy ? null : String(x._id), invoice_no: x.invoice_no, invoice_date: x.invoice_date ?? null, status: x.status ?? null,
	})) : [];
	d.billed_orders = readable ? await billedOrdersOf(inv) : {};
	d.edit_week = editWeek;
	d.edit_until = PASSED.includes(inv.status) ? jsonable(editUntil(inv)) : null;
	const people = { uploaded_by: inv.uploaded_by, approved_by: inv.approved_by, rejected_by: inv.rejected_by, confirmed_by: inv.extraction?.confirmed_by };
	for (const [key, uid] of Object.entries(people)) {
		if (!uid) continue;
		const u = await d0.collection('users').findOne({ _id: uid }, { projection: { name: 1 } });
		d[`${key}_name`] = u ? u.name : null;
	}
	return d;
}

// ---------- list and read ----------

router.get('/invoices', h(async (req, res) => {
	const q = { legacy: { $ne: true } };
	if (req.query.status) q.status = String(req.query.status);
	if (req.query.vendor_id) q.vendor_id = oid(String(req.query.vendor_id));
	const vs = await db().collection('vendors').find({}, { projection: { name: 1 } }).toArray();
	const names = new Map(vs.map((v) => [String(v._id), v.name]));
	const list = await db().collection('invoices').find(q, { projection: { 'extraction.raw': 0 } }).sort({ uploaded_at: -1 }).limit(500).toArray();
	const places = await queuePositions();
	res.json(list.map((inv) => ({
		id: String(inv._id), vendor_name: names.get(String(inv.vendor_id)) ?? null, invoice_no: inv.invoice_no ?? null, invoice_date: inv.invoice_date ?? null,
		total: inv.total ?? null, status: inv.status, lines: (inv.lines || []).length, failed: failedChecks(inv).length, uploaded_at: jsonable(inv.uploaded_at ?? null),
		read_state: inv.read_state || 'done', queue_position: places.get(String(inv._id)) ?? null,
		read_error: inv.read_state === 'failed' ? inv.extraction?.error ?? null : null,
	})));
}));

router.get('/invoices/:id', h(async (req, res) => {
	res.json(await invoiceView(await invoiceFor(req.params.id)));
}));

// ---------- upload and reading ----------

async function buyerName() {
	const s = await db().collection('settings').findOne({ _id: 'global' });
	return s?.company?.name || '';
}

/** Run the reader and store its proposal (fields + mapping). Leaves the bill in draft. -> the error, if it could not be read */
async function read(inv, data, contentType, vendor) {
	let raw = null;
	let error = null;
	try {
		raw = await extract(data, contentType, vendor, await buyerName());
	} catch (e) {
		// the reader must never lose the upload
		error = e instanceof ExtractionError ? e.message : `The invoice reader failed: ${e?.message || e}`;
	}
	const upd = { extraction: { raw, error, model: raw?._model ?? null, at: utcnow(), confirmed_by: null, confirmed_at: null } };
	if (raw) {
		const fields = normalise(raw);
		const on = fields.invoice_date || todayIST();
		const notes = reconcileTotals(fields);
		for (const t of vendor.tool_types || []) notes.push(...splitPlateLines(fields, await rateCardFor(vendor._id, t, on)));
		proposeMapping(fields, await candidates(vendor._id));
		Object.assign(upd, fields);
		upd.fy = fields.invoice_date ? financialYear(fields.invoice_date) : null;
		upd.notes = notes;
		const gstin = String(fields.vendor_gstin_on_bill || '').replace(/\s/g, '').toUpperCase();
		if (gstin && vendor.gstin && gstin !== vendor.gstin.toUpperCase()) {
			upd.notes = [...notes, `The GSTIN on the bill (${gstin}) is not ${vendor.name}'s (${vendor.gstin}). Check the vendor.`];
		}
	}
	await db().collection('invoices').updateOne({ _id: inv._id }, { $set: upd });
	return error;
}

/** The queue's worker: page pictures of a PDF for the screen, then the reader. */
async function readQueued(inv) {
	const { doc, data } = await loadFile(inv.scan_file);
	const ctype = doc.content_type || inv.scan_type;
	if (ctype === 'application/pdf' && !(inv.scan_pages || []).length) {
		let pngs = [];
		try {
			pngs = await pagesInWorker(data, 110, 6);
		} catch {
			pngs = []; // the scan is kept; the screen shows the original instead
		}
		const by = inv.uploaded_by ? { _id: inv.uploaded_by } : null;
		const name = doc.original_name || 'invoice';
		const pages = [];
		for (const [i, png] of pngs.entries()) pages.push((await saveFile(png, `${name}-page${i + 1}.png`, 'preview', 'image/png', by))._id);
		if (pages.length) await db().collection('invoices').updateOne({ _id: inv._id }, { $set: { scan_pages: pages } });
	}
	const vendor = await db().collection('vendors').findOne({ _id: inv.vendor_id });
	if (!vendor) {
		await db().collection('invoices').updateOne({ _id: inv._id }, { $set: { extraction: { raw: null, error: 'The vendor of this bill is not found', model: null, at: utcnow(), confirmed_by: null, confirmed_at: null } } });
		return 'vendor not found';
	}
	return read({ ...inv, lines: [] }, data, ctype, vendor);
}
setWorker(readQueued);

router.post('/invoices', coordinator, upload.single('file'), h(async (req, res) => {
	const vendor = await db().collection('vendors').findOne({ _id: oid(String(req.body?.vendor_id || ''), 'Vendor not found') });
	if (!vendor) throw new ApiError(422, 'Vendor not found');
	if (!req.file) throw new ApiError(422, 'file: required');
	const data = req.file.buffer;
	const isPdf = data.subarray(0, 4).toString('latin1') === '%PDF';
	const ctype = isPdf ? 'application/pdf' : req.file.mimetype || 'application/octet-stream';
	if (!SCAN_TYPES.includes(ctype)) throw new ApiError(422, 'Upload the scan as a PDF or an image (JPG or PNG)');
	const name = req.file.originalname || 'invoice';
	const scan = await saveFile(data, name, 'invoice_scan', ctype, req.user);
	// the reading (and the page pictures) happen in the queue; the answer comes back at once
	const inv = {
		vendor_id: vendor._id, status: 'draft', scan_file: scan._id, scan_pages: [], scan_type: ctype, read_state: 'queued', queued_at: utcnow(), invoice_no: null, invoice_date: null, fy: null,
		po_numbers: [], lines: [], header_charges: [], taxable_value: null, tax: { cgst: 0, sgst: 0, igst: 0 }, round_off: 0, total: null,
		checks: [], notes: [], legacy: false, uploaded_by: req.user._id, uploaded_at: utcnow(),
	};
	inv._id = (await db().collection('invoices').insertOne(inv)).insertedId;
	await audit(req.user, 'invoice', inv._id, 'upload', null, { vendor_id: vendor._id, scan_file: scan._id });
	kick();
	res.json(await invoiceView(await db().collection('invoices').findOne({ _id: inv._id })));
}));

router.post('/invoices/:id/extract', coordinator, h(async (req, res) => {
	const inv = await invoiceFor(req.params.id);
	if (inv.status !== 'draft') throw new ApiError(409, 'Only a draft bill can be read again');
	notWhileReading(inv);
	await db().collection('invoices').updateOne({ _id: inv._id }, { $set: { lines: [], read_state: 'queued', queued_at: utcnow() } });
	kick();
	res.json(await invoiceView(await db().collection('invoices').findOne({ _id: inv._id })));
}));

// ---------- confirm, check, pass or hold ----------

const num = z.number().nullish();
const InvoiceIn = z.object({
	vendor_id: z.string().nullish(),
	invoice_no: z.string().trim().min(1),
	invoice_date: isoDate,
	po_numbers: z.array(z.string()).default([]),
	lines: z.array(z.object({
		description: z.string().default(''),
		items: z.array(z.object({ label: z.string().default(''), qty: num, unit: z.string().nullish(), rate: num, amount: num, size_cm: z.array(z.number()).nullish() })).default([]),
		line_total: num,
		order_id: z.string().nullish(),
		split_from: z.string().nullish(),
	})).default([]),
	header_charges: z.array(z.object({ label: z.string(), amount: num })).default([]),
	taxable_value: num,
	cgst: z.number().default(0),
	sgst: z.number().default(0),
	igst: z.number().default(0),
	round_off: z.number().default(0),
	total: num,
	revision: z.number().int().nullish(), // the edit the screen was showing, so that an edit made meanwhile is not lost
});

function fieldsFrom(body) {
	const { revision: _seen, ...typed } = body;
	const fields = normalise(typed);
	fields.lines.forEach((ln, i) => {
		const src = body.lines[i];
		ln.order_id = src.order_id || null;
		ln.split_from = src.split_from ?? null;
		ln.needs_pick = false;
		ln.options = [];
	});
	fields.fy = financialYear(body.invoice_date);
	return fields;
}

router.put('/invoices/:id', coordinator, h(async (req, res) => {
	// Save what the coordinator typed or corrected, without running the checks.
	const inv = await invoiceFor(req.params.id);
	if (!OPEN.includes(inv.status)) throw new ApiError(409, `A ${words(inv.status)} bill cannot be changed`);
	notWhileReading(inv);
	const body = parse(InvoiceIn, req.body);
	const upd = fieldsFrom(body);
	if (body.vendor_id && inv.status === 'draft') upd.vendor_id = oid(body.vendor_id, 'Vendor not found');
	await db().collection('invoices').updateOne({ _id: inv._id }, { $set: upd });
	res.json(await invoiceView(await db().collection('invoices').findOne({ _id: inv._id })));
}));

async function evaluate(inv) {
	const vendor = (await db().collection('vendors').findOne({ _id: inv.vendor_id })) || {};
	const ids = inv.lines.filter((ln) => ln.order_id).map((ln) => oid(String(ln.order_id), 'Order not found'));
	const orders = {};
	if (ids.length) for (const o of await db().collection('orders').find({ _id: { $in: ids } }).toArray()) orders[String(o._id)] = o;
	const cards = await cardsFor({ ...vendor, _id: inv.vendor_id }, inv, orders);
	const others = await otherBills(inv);
	const settings = (await db().collection('settings').findOne({ _id: 'global' })) || {};
	const checks = runChecks(inv, vendor, cards, orders, others, settings);
	assignKeys(checks);
	return checks;
}

const UNBILLED = { billing_status: 'unbilled', invoice_id: null, invoice_line_value: null, invoice_no: null, billed_date: null, has_exception: false };
const BILLING = [...Object.keys(UNBILLED), 'received', 'received_date'];

/** What a billed order was before its bill passed: its billing fields and received mark. */
async function beforeBill(o) {
	const was = o.before_bill;
	if (was) {
		// it was on another bill before (passed twice, with a reason): back to that one if it still stands
		const other = was.invoice_id ? await db().collection('invoices').findOne({ _id: was.invoice_id, status: { $in: PASSED } }, { projection: { _id: 1 } }) : null;
		return was.invoice_id && !other ? { ...was, ...UNBILLED } : was;
	}
	// billed before this was kept: received by hand if the date is not the bill's, or if the log says so
	const byHand = o.received && (o.received_date !== (o.billed_date ?? null) || (await db().collection('audit_log')
		.find({ entity: 'order', entity_id: String(o._id), action: { $in: ['received', 'not_received'] } }).sort({ time: -1 }).limit(1).toArray())[0]?.action === 'received');
	return { ...UNBILLED, received: !!byHand, received_date: byHand ? o.received_date ?? null : null };
}

/** Orders that are no longer on a passed bill go back to what they were before it passed. */
async function releaseOrders(inv, orders, user) {
	for (const o of orders) {
		const upd = { ...await beforeBill(o), before_bill: null };
		await db().collection('orders').updateOne({ _id: o._id, invoice_id: inv._id }, { $set: upd });
		await audit(user, 'order', o._id, 'unbilled', { billing_status: o.billing_status ?? null, invoice_no: inv.invoice_no ?? null }, upd);
		await syncOrder(o);
	}
}

/** A passed bill: each mapped order becomes billed with the invoice's value and counts as received. */
async function applyToOrders(inv, user, remarks) {
	for (const ln of inv.lines) {
		if (!ln.order_id) continue;
		const o = await db().collection('orders').findOne({ _id: idOf(ln.order_id) });
		if (!o) continue;
		const again = o.billing_status === 'billed' && String(o.invoice_id || '') === String(inv._id);
		const was = again ? await beforeBill(o) : Object.fromEntries(BILLING.map((k) => [k, o[k] ?? UNBILLED[k] ?? null]));
		const upd = {
			before_bill: was,
			billing_status: 'billed', invoice_id: inv._id, invoice_line_value: ln.line_total ?? null, invoice_no: inv.invoice_no ?? null,
			billed_date: inv.invoice_date ?? null, received: true, has_exception: remarks,
			received_date: was.received ? was.received_date : inv.invoice_date ?? null,
		};
		await db().collection('orders').updateOne({ _id: o._id }, { $set: upd });
		await audit(user, 'order', o._id, 'billed', { billing_status: o.billing_status ?? null }, upd);
		await syncOrder(o);
	}
}

/** Passed when nothing failed, passed with remarks when every failed check has its reason, else held. */
function statusOf(checks) {
	const failed = checks.filter((c) => !c.passed);
	if (!failed.length) return 'passed';
	return failed.every((c) => c.reason && !c.blocking) ? 'passed_with_remarks' : 'held';
}

/**
 * Save an edit of a passed bill: the checks run again and it passes again or is
 * held, and its orders and packet follow. -> the bill as stored after.
 */
async function editPassed(inv, fields, seen, user) {
	const invoices = db().collection('invoices');
	const revision = inv.revision || 0;
	if (seen !== null && seen !== undefined && seen !== revision) throw new ApiError(409, 'Somebody else edited this bill meanwhile. Open it again to see their changes.');
	const next = { ...inv, ...fields };
	const ids = [...inv.lines, ...next.lines].map((ln) => idOf(ln.order_id || '')).filter(Boolean);
	const codes = Object.fromEntries((await db().collection('orders').find({ _id: { $in: ids } }, { projection: { order_code: 1 } }).toArray()).map((o) => [String(o._id), o.order_code]));
	const changes = changesOf(inv, next, codes);
	if (!changes.length) throw new ApiError(422, 'Nothing was changed on this bill');
	const checks = await evaluate(next);
	keepReasons(inv, next, checks);
	const status = statusOf(checks);
	const now = utcnow();
	const set = {
		...fields, lines: next.lines, checks, status, checked_at: now, revision: revision + 1, revised_at: now, first_passed_at: firstPassed(inv), packet_file: null,
		'extraction.confirmed_by': user._id, 'extraction.confirmed_at': now,
		...(status === 'held' ? { approved_by: null, approved_at: null } : { approved_by: user._id, approved_at: now }),
	};
	const edit = { revision: revision + 1, at: now, by: user._id, by_name: user.name ?? null, changes, status };
	// only if it is still the bill that was read above
	const r = await invoices.updateOne({ _id: inv._id, status: inv.status, approved_at: inv.approved_at }, { $set: set, $push: { edits: edit } });
	if (!r.matchedCount) throw new ApiError(409, 'Somebody else changed this bill just now. Open it again.');
	let after = await invoices.findOne({ _id: inv._id });
	const kept = new Set(status === 'held' ? [] : after.lines.filter((ln) => ln.order_id).map((ln) => String(ln.order_id)));
	await releaseOrders(inv, (await ordersOn(inv)).filter((o) => !kept.has(String(o._id))), user);
	if (status !== 'held') {
		await applyToOrders(after, user, status === 'passed_with_remarks');
		after = await storePacket(after, user);
	}
	await audit(user, 'invoice', inv._id, 'edit_passed', { status: inv.status, total: inv.total ?? null, invoice_no: inv.invoice_no ?? null, lines: inv.lines },
		{ status, total: after.total ?? null, invoice_no: after.invoice_no ?? null, lines: after.lines, changes });
	return after;
}

router.post('/invoices/:id/confirm', coordinator, h(async (req, res) => {
	// The coordinator confirms the bill and its mapping; the checks run and the bill passes or is held.
	const inv = await invoiceFor(req.params.id);
	mustBeEditable(inv, 'changed');
	notWhileReading(inv);
	const body = parse(InvoiceIn, req.body);
	const fields = fieldsFrom(body);
	if (PASSED.includes(inv.status)) return res.json(await invoiceView(await editPassed(inv, fields, body.revision, req.user)));
	if (body.vendor_id && inv.status === 'draft') fields.vendor_id = oid(body.vendor_id, 'Vendor not found');
	const before = { ...inv };
	Object.assign(inv, fields);
	const checks = await evaluate(inv);
	if (inv.first_passed_at) keepReasons(before, inv, checks);
	const failed = checks.filter((c) => !c.passed);
	const status = statusOf(checks);
	const now = utcnow();
	const upd = { ...fields, lines: inv.lines, checks, status, 'extraction.confirmed_by': req.user._id, 'extraction.confirmed_at': now, checked_at: now };
	if (status !== 'held') Object.assign(upd, { approved_by: req.user._id, approved_at: now, first_passed_at: inv.first_passed_at || now });
	await db().collection('invoices').updateOne({ _id: inv._id }, { $set: upd });
	let after = await db().collection('invoices').findOne({ _id: inv._id });
	if (status !== 'held') {
		await applyToOrders(after, req.user, status === 'passed_with_remarks');
		after = await storePacket(after, req.user);
	}
	await audit(req.user, 'invoice', inv._id, 'confirm', null, { status, failed: failed.map((c) => c.key), total: after.total ?? null });
	res.json(await invoiceView(after));
}));

router.post('/invoices/:id/reasons', coordinator, h(async (req, res) => {
	// A reason for each failed check. When every failed check has one, the bill passes with remarks.
	const body = parse(z.object({ reasons: z.record(z.string(), z.string()) }), req.body);
	const inv = await invoiceFor(req.params.id);
	if (inv.status !== 'held') throw new ApiError(409, 'Reasons are posted on a held bill');
	if (String(inv.uploaded_by) !== String(req.user._id)) throw new ApiError(403, 'Only the coordinator who uploaded this bill can post the reasons');
	const now = utcnow();
	const checks = inv.checks;
	for (const c of checks) {
		const text = String(body.reasons[c.key || ''] || '').trim();
		if (c.passed || !text) continue;
		if (BLOCKING.has(c.code)) {
			throw new ApiError(409, 'A bill from a vendor with no rate card cannot be released by a reason. An admin must post the rate card, then confirm the bill again.');
		}
		if (text.length < 5) throw new ApiError(422, 'Write a proper reason (at least a few words)');
		Object.assign(c, { reason: text, reason_by: req.user._id, reason_by_name: req.user.name ?? null, reason_at: now });
	}
	const open = checks.filter((c) => !c.passed && !c.reason);
	const upd = { checks };
	if (!open.length) Object.assign(upd, { status: 'passed_with_remarks', approved_by: req.user._id, approved_at: now, first_passed_at: inv.first_passed_at || now });
	await db().collection('invoices').updateOne({ _id: inv._id }, { $set: upd });
	let after = await db().collection('invoices').findOne({ _id: inv._id });
	await audit(req.user, 'invoice', inv._id, 'reasons', null, { reasons: Object.fromEntries(Object.entries(body.reasons).filter(([, v]) => v)), status: after.status });
	if (after.status === 'passed_with_remarks') {
		await applyToOrders(after, req.user, true);
		after = await storePacket(after, req.user);
	}
	res.json(await invoiceView(after));
}));

router.post('/invoices/:id/reject', coordinator, h(async (req, res) => {
	// Return the bill to the vendor. Its orders stay open for a corrected bill, also
	// when it had passed (in the last 7 days): they become unbilled again.
	const body = parse(z.object({ reason: z.string().trim().min(3) }), req.body);
	const inv = await invoiceFor(req.params.id);
	mustBeEditable(inv, 'rejected');
	const upd = { status: 'rejected', rejected_reason: body.reason, rejected_by: req.user._id, rejected_at: utcnow() };
	const r = await db().collection('invoices').updateOne({ _id: inv._id, status: inv.status }, { $set: upd });
	if (!r.matchedCount) throw new ApiError(409, 'Somebody else changed this bill just now. Open it again.');
	if (PASSED.includes(inv.status)) await releaseOrders(inv, await ordersOn(inv), req.user);
	await audit(req.user, 'invoice', inv._id, 'reject', { status: inv.status }, upd);
	res.json(await invoiceView(await db().collection('invoices').findOne({ _id: inv._id })));
}));

// ---------- approval packet ----------

router.get('/invoices/:id/packet', h(async (req, res) => {
	let inv = await invoiceFor(req.params.id);
	if (!PASSED.includes(inv.status)) throw new ApiError(409, `A ${words(inv.status)} bill has no approval packet`);
	if (!inv.packet_file) inv = await storePacket(inv, req.user);
	const vendor = (await db().collection('vendors').findOne({ _id: inv.vendor_id })) || { name: '' };
	const { data } = await loadFile(inv.packet_file);
	sendBytes(res, data, 'application/pdf', packetName(vendor.name, inv), qbool(req.query.inline, 'inline') ?? false);
}));

router.post('/invoices/:id/packet', coordinator, h(async (req, res) => {
	// Make the packet again (for example after a PO was made again).
	const inv = await invoiceFor(req.params.id);
	if (!PASSED.includes(inv.status)) throw new ApiError(409, `A ${words(inv.status)} bill has no approval packet`);
	res.json(await invoiceView(await storePacket(inv, req.user)));
}));

export default router;

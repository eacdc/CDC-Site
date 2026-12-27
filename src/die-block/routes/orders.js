/** The register: search, filters, dimension search, Excel export and the order page. */

import { Router } from 'express';
import { db, oid, jsonable, peekNumber } from '../db.js';
import { h, ApiError } from '../errors.js';
import { TOOL_LABELS } from '../config.js';
import { roundHalfUp } from '../money.js';
import { sheet, workbook, sendXlsx } from '../xlsx.js';
import { financialYear, todayIST } from '../initialise/parse.js';

const router = Router();
const SEARCH_FIELDS = ['description', 'order_code', 'job_code', 'more_job_codes', 'so_no', 'client', 'product', 'mis_numbers', 'po_no', 'po_group.no'];
const escapeRx = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 'true' / 'false' (and 1/0, yes/no, on/off) from a query string; undefined when absent. */
export function qbool(v, name) {
	if (v === undefined || v === '') return undefined;
	const x = String(v).toLowerCase();
	if (['true', '1', 'yes', 'on'].includes(x)) return true;
	if (['false', '0', 'no', 'off'].includes(x)) return false;
	throw new ApiError(422, `${name}: expected true or false`);
}

export function qdate(v, name) {
	if (v === undefined || v === '') return undefined;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new ApiError(422, `${name}: expected YYYY-MM-DD`);
	return String(v);
}

export function qnum(v, name, { required = false, min, max, int = false } = {}) {
	if (v === undefined || v === '') {
		if (required) throw new ApiError(422, `${name}: required`);
		return undefined;
	}
	const n = Number(v);
	if (!Number.isFinite(n) || (int && !Number.isInteger(n))) throw new ApiError(422, `${name}: expected a number`);
	if ((min !== undefined && n < min) || (max !== undefined && n > max)) throw new ApiError(422, `${name}: out of range`);
	return n;
}

export function buildQuery({ q, tool_type, vendor_id, date_from, date_to, received, billed, legacy, discarded, has_exception, include_cancelled = true } = {}) {
	const clauses = [];
	if (q && q.trim()) {
		for (const word of q.trim().split(/\s+/)) {
			const rx = { $regex: escapeRx(word), $options: 'i' };
			const ors = SEARCH_FIELDS.map((f) => ({ [f]: rx }));
			if (/^\d+$/.test(word)) ors.push({ tool_no: Number(word) });
			clauses.push({ $or: ors });
		}
	}
	if (tool_type) clauses.push({ tool_type });
	if (vendor_id) clauses.push({ vendor_id: oid(vendor_id) });
	if (date_from) clauses.push({ order_date: { $gte: date_from } });
	if (date_to) clauses.push({ order_date: { $lte: date_to } });
	if (received !== undefined) clauses.push({ received });
	if (billed === true) clauses.push({ billing_status: 'billed' });
	else if (billed === false) clauses.push({ billing_status: { $ne: 'billed' } });
	if (legacy !== undefined) clauses.push(legacy ? { legacy: true } : { legacy: { $ne: true } });
	if (discarded !== undefined) clauses.push(discarded ? { discarded: true } : { discarded: { $ne: true } });
	if (has_exception !== undefined) clauses.push(has_exception ? { has_exception: true } : { has_exception: { $ne: true } });
	if (!include_cancelled) clauses.push({ cancelled: { $ne: true } });
	return clauses.length ? { $and: clauses } : {};
}

/** The register filters from a request's query string. */
export function filtersFrom(query) {
	return buildQuery({
		q: query.q ? String(query.q) : undefined,
		tool_type: query.tool_type ? String(query.tool_type) : undefined,
		vendor_id: query.vendor_id ? String(query.vendor_id) : undefined,
		date_from: qdate(query.date_from, 'date_from'),
		date_to: qdate(query.date_to, 'date_to'),
		received: qbool(query.received, 'received'),
		billed: qbool(query.billed, 'billed'),
		legacy: qbool(query.legacy, 'legacy'),
		discarded: qbool(query.discarded, 'discarded'),
		has_exception: qbool(query.has_exception, 'has_exception'),
	});
}

export const SORT = { order_date: -1, tool_no: -1, repeat_no: -1 };
const LIST_FIELDS = Object.fromEntries([
	'tool_type', 'tool_no', 'repeat_no', 'dup_no', 'order_code', 'order_date', 'vendor_id', 'vendor_raw', 'description', 'ups',
	'ups_text', 'ups_mixed', 'dimension_mm', 'received', 'received_date', 'billing_status', 'invoice_line_value', 'legacy_invoice',
	'estimate.total', 'legacy', 'cancelled', 'discarded', 'mis_numbers', 'job_code', 'more_job_codes', 'so_no', 'spec', 'plant', 'client', 'po_no', 'po_group',
].map((f) => [f, 1]));

export function orderStatus(o) {
	if (o.cancelled) return 'cancelled';
	if (o.discarded) return 'discarded';
	if (o.billing_status === 'billed') return 'billed';
	if (o.received) return 'received';
	if (o.billing_status === 'closed_legacy') return 'closed';
	return 'ordered';
}

export async function vendorNames() {
	const vs = await db().collection('vendors').find({}, { projection: { name: 1 } }).toArray();
	return new Map(vs.map((v) => [String(v._id), v.name]));
}

const vendorName = (names, o) => (o.vendor_id ? names.get(String(o.vendor_id)) : null) || o.vendor_raw || null;

/** A repeat keeps the tool number and takes the next count above the highest one used (imported or new). */
export async function nextRepeatNo(d, toolType, toolNo) {
	const top = await d.collection('orders').findOne({ tool_type: toolType, tool_no: toolNo }, { sort: { repeat_no: -1 } });
	return top ? top.repeat_no + 1 : 1;
}

router.get('/orders', h(async (req, res) => {
	const filters = filtersFrom(req.query);
	const page = qnum(req.query.page, 'page', { min: 1, int: true }) ?? 1;
	const pageSize = qnum(req.query.page_size, 'page_size', { min: 1, max: 500, int: true }) ?? 50;
	const orders = db().collection('orders');
	const total = await orders.countDocuments(filters);
	const names = await vendorNames();
	const docs = await orders.find(filters, { projection: LIST_FIELDS }).sort(SORT).skip((page - 1) * pageSize).limit(pageSize).toArray();
	const rows = docs.map((o) => ({ ...jsonable(o), vendor_name: vendorName(names, o), status: orderStatus(o) }));
	res.json({ total, page, page_size: pageSize, rows });
}));

const dimText = (dim) => Object.values(dim || {}).filter((v) => v).map((v) => String(v)).join('X');

const EXPORT_COLUMNS = [
	['Order code', (o) => o.order_code],
	['Tool type', (o) => TOOL_LABELS[o.tool_type] || o.tool_type],
	['Number', (o) => o.tool_no ?? null],
	['Repeat', (o) => o.repeat_no || null],
	['Date', (o) => o.order_date ?? null],
	['Description', (o) => o.description ?? null],
	['Ups', (o) => (o.ups !== null && o.ups !== undefined ? o.ups : o.ups_text ?? null)],
	['Dimension (mm)', (o) => dimText(o.dimension_mm)],
	['Board', (o) => o.spec?.board ?? null],
	['Machine', (o) => o.spec?.machine ?? null],
	['Wood size', (o) => o.spec?.wood_size ?? null],
	['Vendor', (o, n) => vendorName(n, o)],
	['Received', (o) => (o.received ? 'Yes' : 'No')],
	['Received date', (o) => o.received_date ?? null],
	['Status', (o) => orderStatus(o)],
	['Billing', (o) => o.billing_status ?? null],
	['Tentative', (o) => o.estimate?.total ?? null],
	['Invoice no', (o) => o.legacy_invoice?.no ?? null],
	['Billed value', (o) => o.invoice_line_value ?? null],
	['Legacy', (o) => (o.legacy ? 'Yes' : 'No')],
];

router.get('/orders/export.xlsx', h(async (req, res) => {
	const filters = filtersFrom(req.query);
	const names = await vendorNames();
	const docs = await db().collection('orders').find(filters).sort(SORT).limit(50000).toArray();
	const data = workbook([['Register', sheet(EXPORT_COLUMNS.map(([c]) => c), docs.map((o) => EXPORT_COLUMNS.map(([, f]) => f(o, names))))]]);
	sendXlsx(res, data, 'register.xlsx');
}));

router.get('/orders/dimension-search', h(async (req, res) => {
	// Dies whose job dimension matches L x B (x H) within tol mm, one result per die number.
	const l = qnum(req.query.l, 'l', { required: true });
	const b = qnum(req.query.b, 'b', { required: true });
	const hh = qnum(req.query.h, 'h');
	const tol = qnum(req.query.tol, 'tol', { min: 0, max: 50 }) ?? 2;
	const q = {
		tool_type: 'die', cancelled: { $ne: true },
		'dimension_mm.l': { $gte: l - tol, $lte: l + tol },
		'dimension_mm.b': { $gte: b - tol, $lte: b + tol },
	};
	if (hh !== undefined) q['dimension_mm.h'] = { $gte: hh - tol, $lte: hh + tol };
	const names = await vendorNames();
	const dies = new Map();
	for (const o of await db().collection('orders').find(q).sort({ order_date: 1, repeat_no: 1 }).toArray()) {
		const key = o.tool_no || o.order_code;
		const d = dies.get(key) || { orders: 0 };
		d.orders += 1;
		d.latest = o;
		dies.set(key, d);
	}
	const out = [...dies.values()].map((d) => {
		const o = d.latest;
		const dim = o.dimension_mm;
		const diff = Math.abs(dim.l - l) + Math.abs(dim.b - b) + (hh !== undefined ? Math.abs((dim.h || 0) - hh) : 0);
		return {
			order_id: String(o._id), order_code: o.order_code, tool_no: o.tool_no ?? null, description: o.description, dimension_mm: dim,
			ups: o.ups ?? null, ups_text: o.ups_text ?? null, board: o.spec?.board ?? null, machine: o.spec?.machine ?? null,
			wood_size: o.spec?.wood_size ?? null, vendor_name: vendorName(names, o), last_order_date: o.order_date ?? null,
			repeat_count: Math.max(o.repeat_no || 0, d.orders - 1), difference_mm: roundHalfUp(diff, 1),
			discarded: !!o.discarded, // the latest die of this number is in the trash: a repeat makes a new one
		};
	});
	out.sort((a, b2) => a.difference_mm - b2.difference_mm || (b2.tool_no || 0) - (a.tool_no || 0));
	res.json(out.slice(0, 200));
}));

router.get('/orders/next-number', h(async (req, res) => {
	// The number a new order would get (shown on the form, not reserved).
	const toolType = String(req.query.tool_type || '');
	if (!toolType) throw new ApiError(422, 'tool_type: required');
	const repeatOf = qnum(req.query.repeat_of, 'repeat_of', { int: true });
	if (repeatOf !== undefined) return res.json({ tool_no: repeatOf, repeat_no: await nextRepeatNo(db(), toolType, repeatOf) });
	if (toolType === 'foil_work') {
		// foil job work POs are numbered per financial year of the order date
		const fy = financialYear(qdate(req.query.date, 'date') || todayIST());
		const n = await peekNumber(`foil_work:${fy}`);
		return res.json({ tool_no: n, repeat_no: 0, po_no: `CDC/FOIL-PO/${n}/${fy}` });
	}
	res.json({ tool_no: await peekNumber(toolType), repeat_no: 0 });
}));

/** Why this user cannot delete this order, or null when they can. */
export function deleteBlock(o, user, onBill) {
	if (o.legacy) return 'An order imported from the sheet cannot be deleted; cancel it instead';
	if (!(user.roles || []).includes('admin') && String(o.created_by || '') !== String(user._id)) return 'Only the person who entered this order, or an admin, can delete it';
	if (o.received) return 'The order is marked received, so it cannot be deleted';
	if (o.invoice_id || o.billing_status === 'billed') return 'A bill is mapped to this order, so it cannot be deleted';
	if (onBill) return `The order is on bill ${onBill}, which is not finished yet; take it off the bill first`;
	return null;
}

/** The bill in progress (not rejected) that has a line mapped to this order, if any. */
export async function openBillOf(o) {
	return db().collection('invoices').findOne({ legacy: { $ne: true }, status: { $ne: 'rejected' }, 'lines.order_id': { $in: [o._id, String(o._id)] } },
		{ projection: { invoice_no: 1 } });
}

router.get('/orders/:id', h(async (req, res) => {
	const d0 = db();
	const o = await d0.collection('orders').findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	const d = jsonable(o);
	const v = o.vendor_id ? await d0.collection('vendors').findOne({ _id: o.vendor_id }) : null;
	d.vendor_name = v ? v.name : o.vendor_raw ?? null;
	d.status = orderStatus(o);
	for (const key of ['created_by', 'updated_by', 'cancelled_by']) {
		if (o[key]) {
			const u = await d0.collection('users').findOne({ _id: o[key] }, { projection: { name: 1 } });
			d[`${key}_name`] = u ? u.name : null;
		}
	}
	const files = o.files || {};
	const ids = [files.main_pdf, ...(files.extra || [])].filter(Boolean);
	for (const x of d.files?.po_versions || []) delete x.rows; // the printed rows are only kept to spot PO changes
	d.file_info = {};
	if (ids.length) {
		for (const f of await d0.collection('files').find({ _id: { $in: ids } }).toArray()) {
			d.file_info[String(f._id)] = { name: f.original_name, size: f.size, kind: f.kind };
		}
	}
	d.invoice = o.invoice_id ? jsonable(await d0.collection('invoices').findOne({ _id: o.invoice_id })) : null;
	if (o.tool_no !== null && o.tool_no !== undefined) {
		const sib = await d0.collection('orders')
			.find({ tool_type: o.tool_type, tool_no: o.tool_no }, { projection: { order_code: 1, order_date: 1, repeat_no: 1, billing_status: 1, invoice_line_value: 1 } })
			.sort({ repeat_no: 1, dup_no: 1 }).toArray();
		d.siblings = sib.map(jsonable);
	}
	if (o.po_group) {
		// the tools on the same shared PO
		const tools = await d0.collection('orders')
			.find({ 'po_group.id': o.po_group.id }, { projection: { order_code: 1, description: 1, received: 1, billing_status: 1, cancelled: 1, discarded: 1, 'estimate.total': 1, po_group: 1 } })
			.sort({ 'po_group.line': 1 }).toArray();
		d.po_tools = tools.map((x) => ({ id: String(x._id), order_code: x.order_code, description: x.description ?? null, tentative: x.estimate?.total ?? null, status: orderStatus(x) }));
	}
	const audits = await d0.collection('audit_log').find({ entity: 'order', entity_id: req.params.id }, { projection: { before: 0, after: 0 } }).sort({ time: -1 }).toArray();
	d.audit = audits.map(jsonable);
	const bill = o.legacy ? null : await openBillOf(o);
	d.delete_block = deleteBlock(o, req.user, bill ? bill.invoice_no || 'in progress' : null);
	d.can_delete = !d.delete_block && (req.user.roles || []).some((r) => r === 'admin' || r === 'prepress');
	res.json(d);
}));

export default router;

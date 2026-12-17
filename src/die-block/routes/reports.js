/**
 * Reports. Each returns { title, columns, rows, summary?, totals?, note?, link? }
 * as JSON, or the same as an Excel file with ?format=xlsx. Every report filters
 * by a date range (date_from / date_to, YYYY-MM-DD).
 */

import { Router } from 'express';
import ExcelJS from 'exceljs';
import { db, ObjectId } from '../db.js';
import { h, ApiError } from '../errors.js';
import { TOOL_LABELS } from '../config.js';
import { numberText } from '../po.js';
import { jobCodesOf } from '../erp.js';
import { todayIST, daysBetween } from '../initialise/parse.js';
import { pyRound } from '../measure/round.js';
import { qdate } from './orders.js';
import { XLSX_TYPE } from '../xlsx.js';

const router = Router();
const BILLED_STATUSES = ['passed', 'passed_with_remarks'];

const col = (key, label, type = 'text') => ({ key, label, type }); // type: text | date | money | int | pct
const r2 = (v) => pyRound(v, 2);
const month = (d) => (d ? d.slice(0, 7) : '');

function inRange(d, from, to) {
	if (!from && !to) return true;
	if (!d) return false;
	const x = String(d).slice(0, 10);
	return (!from || x >= from) && (!to || x <= to);
}

/** Sort by a tuple key; desc for reverse. Stable, like Python's sorted(). */
const byKey = (fn, desc = false) => (a, b) => {
	const ka = fn(a);
	const kb = fn(b);
	for (let i = 0; i < ka.length; i++) {
		if (ka[i] < kb[i]) return desc ? 1 : -1;
		if (ka[i] > kb[i]) return desc ? -1 : 1;
	}
	return 0;
};

async function vendorNames() {
	return new Map((await db().collection('vendors').find({}, { projection: { name: 1 } }).toArray()).map((v) => [String(v._id), v.name]));
}

const vendorOf = (o, names) => (o.vendor_id ? names.get(String(o.vendor_id)) : null) || o.vendor_raw || '';
const tentativeOf = (o) => (o.estimate?.available ? o.estimate.total ?? null : null);
const billedDate = (o) => o.billed_date || o.legacy_invoice?.date || o.order_date || null;

const ORDER_FIELDS = Object.fromEntries([
	'tool_type', 'tool_no', 'repeat_no', 'dup_no', 'order_code', 'order_date', 'vendor_id', 'vendor_raw', 'description', 'billing_status', 'received',
	'received_date', 'estimate.total', 'estimate.available', 'invoice_line_value', 'legacy_invoice', 'billed_date', 'invoice_no', 'plant', 'mis_numbers',
	'job_code', 'more_job_codes', 'cancelled', 'legacy', 'client', 'erp',
].map((k) => [k, 1]));

// ---------- the reports ----------

async function pending({ from, to }) {
	const names = await vendorNames();
	const today = todayIST();
	const rows = [];
	const groups = new Map();
	for (const o of await db().collection('orders').find({ billing_status: 'unbilled', cancelled: { $ne: true } }, { projection: ORDER_FIELDS }).toArray()) {
		if (!inRange(o.order_date, from, to)) continue;
		const age = o.order_date ? daysBetween(o.order_date, today) : null;
		const v = vendorOf(o, names);
		const tent = tentativeOf(o);
		rows.push({
			tool_type: TOOL_LABELS[o.tool_type], vendor: v, order_code: o.order_code, number: numberText(o), order_date: o.order_date ?? null,
			age_days: age, received: o.received ? 'Yes' : '', tentative: tent, description: o.description ?? null,
		});
		const k = `${TOOL_LABELS[o.tool_type]}\u0000${v}`;
		if (!groups.has(k)) groups.set(k, { tool_type: TOOL_LABELS[o.tool_type], vendor: v, orders: 0, tentative: null, oldest_days: 0 });
		const g = groups.get(k);
		g.orders += 1;
		if (tent !== null) g.tentative = (g.tentative || 0) + tent; // old register orders have no estimate: left blank
		g.oldest_days = Math.max(g.oldest_days, age || 0);
	}
	rows.sort((a, b) => (b.age_days || 0) - (a.age_days || 0));
	const summary = [...groups.values()].sort(byKey((g) => [g.tool_type, g.vendor])).map((g) => ({ ...g, tentative: g.tentative === null ? null : r2(g.tentative) }));
	return {
		title: 'Pending invoice',
		columns: [col('tool_type', 'Tool type'), col('vendor', 'Vendor'), col('number', 'Number'), col('order_code', 'Order code'), col('order_date', 'Ordered', 'date'),
			col('age_days', 'Age (days)', 'int'), col('received', 'Received'), col('tentative', 'Tentative', 'money'), col('description', 'Description')],
		rows,
		summary_columns: [col('tool_type', 'Tool type'), col('vendor', 'Vendor'), col('orders', 'Orders', 'int'), col('tentative', 'Tentative', 'money'), col('oldest_days', 'Oldest (days)', 'int')],
		summary,
	};
}

const checkText = (c) => `${c.label || c.code}${c.line === null || c.line === undefined ? '' : ` (line ${c.line + 1})`}`;

async function held({ from, to }) {
	const names = await vendorNames();
	const users = new Map((await db().collection('users').find({}, { projection: { name: 1 } }).toArray()).map((u) => [String(u._id), u.name]));
	const rows = [];
	for (const inv of await db().collection('invoices').find({ status: 'held', legacy: { $ne: true } }).sort({ uploaded_at: 1 }).toArray()) {
		if (!inRange(inv.invoice_date, from, to)) continue;
		const open = (inv.checks || []).filter((c) => !c.passed && !c.reason);
		rows.push({
			id: String(inv._id), vendor: names.get(String(inv.vendor_id)) || '', invoice_no: inv.invoice_no ?? null, invoice_date: inv.invoice_date ?? null,
			total: inv.total ?? null, uploaded_by: users.get(String(inv.uploaded_by)) || '', waiting_for: open.some((c) => c.blocking) ? 'rate card' : 'reason',
			failed: open.map(checkText).join('; '),
		});
	}
	return {
		title: 'Held bills', link: '/bills/',
		columns: [col('vendor', 'Vendor'), col('invoice_no', 'Invoice'), col('invoice_date', 'Date', 'date'), col('total', 'Total', 'money'), col('uploaded_by', 'Uploaded by'),
			col('waiting_for', 'Waiting for'), col('failed', 'Failed checks')],
		rows,
	};
}

async function exceptions({ from, to }) {
	const names = await vendorNames();
	const rows = [];
	const counts = new Map();
	const codes = new Map();
	for (const inv of await db().collection('invoices').find({ legacy: { $ne: true }, status: { $in: ['held', 'passed_with_remarks', 'rejected'] } }).toArray()) {
		if (!inRange(inv.invoice_date, from, to)) continue;
		const ids = (inv.lines || []).map((ln) => ln.order_id ?? null);
		for (const c of inv.checks || []) {
			if (c.passed) continue;
			const line = c.line;
			const oid = line !== null && line !== undefined && line < ids.length ? ids[line] : null;
			if (oid && !codes.has(String(oid))) {
				const o = ObjectId.isValid(String(oid)) ? await db().collection('orders').findOne({ _id: new ObjectId(String(oid)) }, { projection: { order_code: 1 } }) : null;
				codes.set(String(oid), o ? o.order_code : '');
			}
			const v = names.get(String(inv.vendor_id)) || '';
			rows.push({
				id: String(inv._id), month: month(inv.invoice_date), vendor: v, invoice_no: inv.invoice_no ?? null, status: String(inv.status).replace(/_/g, ' '),
				check: c.label || c.code, order: oid ? codes.get(String(oid)) || '' : '', detail: c.message ?? null, reason: c.reason || '', reason_by: c.reason_by_name || '',
			});
			const k = `${v}\u0000${c.label || c.code}`;
			counts.set(k, (counts.get(k) || 0) + 1);
		}
	}
	rows.sort(byKey((r) => [r.month, r.vendor], true));
	const summary = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => {
		const [vendor, check] = k.split('\u0000');
		return { vendor, check, times: n };
	});
	return {
		title: 'Exceptions log', link: '/bills/',
		columns: [col('month', 'Month'), col('vendor', 'Vendor'), col('invoice_no', 'Invoice'), col('status', 'Bill status'), col('check', 'Check'), col('order', 'Order'),
			col('detail', 'What failed'), col('reason', 'Reason'), col('reason_by', 'Reason by')],
		rows,
		summary_columns: [col('vendor', 'Vendor'), col('check', 'Check'), col('times', 'Times failed', 'int')],
		summary,
	};
}

async function billedVsTentative({ from, to }) {
	const names = await vendorNames();
	const g = new Map();
	for (const inv of await db().collection('invoices').find({ legacy: { $ne: true }, status: { $in: BILLED_STATUSES } }).toArray()) {
		if (!inRange(inv.invoice_date, from, to)) continue;
		const key = [month(inv.invoice_date), names.get(String(inv.vendor_id)) || ''];
		const k = key.join('\u0000');
		if (!g.has(k)) g.set(k, { key, lines: 0, tentative: 0, billed: 0, no_estimate: 0 });
		const x = g.get(k);
		for (const ln of inv.lines || []) {
			if (ln.tentative === null || ln.tentative === undefined) {
				x.no_estimate += 1;
				continue;
			}
			x.lines += 1;
			x.tentative += ln.tentative;
			x.billed += ln.line_total || 0;
		}
	}
	const rows = [...g.values()].sort(byKey((x) => x.key, true)).map((x) => {
		const diff = x.billed - x.tentative;
		return {
			month: x.key[0], vendor: x.key[1], lines: x.lines, tentative: r2(x.tentative), billed: r2(x.billed), variance: r2(diff),
			variance_pct: x.tentative ? pyRound((diff / x.tentative) * 100, 1) : null, no_estimate: x.no_estimate,
		};
	});
	return {
		title: 'Billed against tentative',
		columns: [col('month', 'Month'), col('vendor', 'Vendor'), col('lines', 'Lines compared', 'int'), col('tentative', 'Tentative', 'money'), col('billed', 'Billed', 'money'),
			col('variance', 'Variance', 'money'), col('variance_pct', 'Variance %', 'pct'), col('no_estimate', 'Lines without estimate', 'int')],
		rows,
		note: 'Bills passed in the portal only; lines whose order has no tentative value are counted separately.',
	};
}

async function vendorSpend({ from, to }) {
	const names = await vendorNames();
	const g = new Map();
	for (const o of await db().collection('orders').find({ billing_status: 'billed', cancelled: { $ne: true } }, { projection: ORDER_FIELDS }).toArray()) {
		const d = billedDate(o);
		if (!inRange(d, from, to)) continue;
		const key = [month(d), vendorOf(o, names), TOOL_LABELS[o.tool_type], o.plant || 'kolkata'];
		const k = key.join('\u0000');
		if (!g.has(k)) g.set(k, { key, orders: 0, billed: 0 });
		const x = g.get(k);
		x.orders += 1;
		x.billed += o.invoice_line_value || 0;
	}
	const rows = [...g.values()].sort(byKey((x) => x.key, true))
		.map((x) => ({ month: x.key[0], vendor: x.key[1], tool_type: x.key[2], plant: x.key[3], orders: x.orders, billed: r2(x.billed) }));
	const byVendor = new Map();
	for (const r of rows) byVendor.set(r.vendor, (byVendor.get(r.vendor) || 0) + r.billed);
	return {
		title: 'Vendor spend',
		columns: [col('month', 'Month'), col('vendor', 'Vendor'), col('tool_type', 'Tool type'), col('plant', 'Plant'), col('orders', 'Orders', 'int'), col('billed', 'Billed (before GST)', 'money')],
		rows,
		summary_columns: [col('vendor', 'Vendor'), col('billed', 'Billed (before GST)', 'money')],
		summary: [...byVendor.entries()].sort((a, b) => b[1] - a[1]).map(([vendor, billed]) => ({ vendor, billed: r2(billed) })),
		note: "Line values before GST and invoice-level charges, by the bill's date (the sheet's invoice date for old orders).",
	};
}

async function jobCost({ from, to, mis }) {
	if (!mis || !String(mis).trim()) throw new ApiError(422, 'Enter a MIS number or job code');
	const key = String(mis).trim().toUpperCase();
	const names = await vendorNames();
	const rx = `^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(-|$)`;
	const q = { $or: [{ mis_numbers: key }, { job_code: key }, { job_code: { $regex: rx } }, { more_job_codes: key }, { more_job_codes: { $regex: rx } }, { 'erp.jobs.job_no': key }, { 'erp.mis_checked': key }], cancelled: { $ne: true } };
	const rows = [];
	for (const o of await db().collection('orders').find(q, { projection: ORDER_FIELDS }).sort({ order_date: 1 }).toArray()) {
		if (!inRange(o.order_date, from, to)) continue;
		rows.push({
			tool_type: TOOL_LABELS[o.tool_type], number: numberText(o), order_code: o.order_code, order_date: o.order_date ?? null, vendor: vendorOf(o, names),
			description: o.description ?? null, erp_job: erpJobs(o), tentative: tentativeOf(o), billed: o.invoice_line_value ?? null,
		});
	}
	const tents = rows.map((r) => r.tentative).filter((v) => v !== null);
	return {
		title: `Tooling cost for ${key}`,
		columns: [col('tool_type', 'Tool type'), col('number', 'Number'), col('order_code', 'Order code'), col('order_date', 'Ordered', 'date'), col('vendor', 'Vendor'),
			col('description', 'Description'), col('erp_job', 'ERP job card'), col('tentative', 'Tentative', 'money'), col('billed', 'Billed', 'money')],
		rows,
		totals: { tool_type: 'Total', tentative: tents.length ? r2(tents.reduce((s, v) => s + v, 0)) : null, billed: r2(rows.reduce((s, r) => s + (r.billed || 0), 0)) },
	};
}

/** 'J09476_26_27 (client - job name)' for each linked job card. */
const erpJobs = (o) => (o.erp?.jobs || []).map((j) => `${j.job_no} (${[j.client, j.job_name].filter(Boolean).join(' - ')})`).join('; ') || null;

const ERP_NOTE = {
	sales_order: 'Sales order booked, job card not made yet',
	product: 'Product found in the ERP, but no job card within 90 days of the order',
	not_found: 'MIS number / job code not found in the ERP',
	no_numbers: 'No MIS number or job code on the order',
	error: 'The ERP could not be read',
	unchecked: 'Not checked yet',
};

async function erpUnmatched({ from, to }) {
	const names = await vendorNames();
	const q = { cancelled: { $ne: true }, order_date: { $gte: '2025-04-01' }, 'erp.status': { $nin: ['job', 'before_erp'] } };
	const rows = [];
	for (const o of await db().collection('orders').find(q, { projection: ORDER_FIELDS }).sort({ order_date: -1 }).toArray()) {
		if (!inRange(o.order_date, from, to)) continue;
		const status = o.erp?.status || 'unchecked';
		rows.push({
			id: String(o._id), order_code: o.order_code, order_date: o.order_date ?? null, tool_type: TOOL_LABELS[o.tool_type], vendor: vendorOf(o, names),
			mis: (o.mis_numbers || []).join(', ') || null, job_code: jobCodesOf(o).join(', ') || null, reason: ERP_NOTE[status] || status, description: o.description ?? null,
		});
	}
	const counts = new Map();
	for (const r of rows) counts.set(r.reason, (counts.get(r.reason) || 0) + 1);
	return {
		title: 'Not linked to an ERP job',
		columns: [col('order_code', 'Order'), col('order_date', 'Ordered', 'date'), col('tool_type', 'Tool type'), col('vendor', 'Vendor'), col('mis', 'MIS'),
			col('job_code', 'Job code'), col('reason', 'Why'), col('description', 'Description')],
		rows,
		link: '/orders/',
		summary_columns: [col('reason', 'Why'), col('orders', 'Orders', 'int')],
		summary: [...counts.entries()].map(([reason, orders]) => ({ reason, orders })),
		note: 'Orders from April 2025 (when the ERP starts). Fix the MIS number or job code on the order and save it, or use "Check ERP again" on the order page.',
	};
}

const ddmmyy = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;

async function repeatDies({ from, to }) {
	const byDie = new Map();
	for (const o of await db().collection('orders').find({ tool_type: 'die', tool_no: { $ne: null }, cancelled: { $ne: true } }, { projection: ORDER_FIELDS }).toArray()) {
		if (!inRange(o.order_date, from, to)) continue;
		if (!byDie.has(o.tool_no)) byDie.set(o.tool_no, []);
		byDie.get(o.tool_no).push(o);
	}
	const rows = [];
	for (const [no, os] of byDie) {
		if (os.length < 2) continue;
		os.sort(byKey((o) => [o.order_date || '', o.repeat_no || 0]));
		rows.push({
			die: no, orders: os.length, repeats: Math.max(...os.map((o) => o.repeat_no || 0)), first: os[0].order_date ?? null, last: os[os.length - 1].order_date ?? null,
			dates: os.filter((o) => o.order_date).map((o) => ddmmyy(o.order_date)).join(', '),
			billed: r2(os.reduce((s, o) => s + (o.invoice_line_value || 0), 0)), description: os[os.length - 1].description ?? null,
		});
	}
	rows.sort((a, b) => b.orders - a.orders || b.die - a.die);
	return {
		title: 'Repeat dies',
		columns: [col('die', 'Die', 'int'), col('orders', 'Times ordered', 'int'), col('repeats', 'Highest repeat', 'int'), col('first', 'First', 'date'), col('last', 'Last', 'date'),
			col('dates', 'All dates'), col('billed', 'Cumulative billed', 'money'), col('description', 'Latest description')],
		rows,
	};
}

export const REPORTS = {
	pending: ['Pending invoice', pending],
	held: ['Held bills', held],
	exceptions: ['Exceptions log', exceptions],
	billed_vs_tentative: ['Billed against tentative', billedVsTentative],
	vendor_spend: ['Vendor spend', vendorSpend],
	job_cost: ['Tooling cost per job', jobCost],
	repeat_dies: ['Repeat dies', repeatDies],
	erp_unmatched: ['Not linked to an ERP job', erpUnmatched],
};

// ---------- Excel ----------

/** 'YYYY-MM-DD' -> a date Excel shows as that day. */
function xlDate(v) {
	const s = String(v || '').slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
	const d = new Date(`${s}T00:00:00Z`);
	return Number.isNaN(d.getTime()) ? null : d;
}

function xlValue(v, type) {
	if (v === null || v === undefined || v === '') return null;
	if (type === 'date') return xlDate(v) ?? v;
	return v;
}

/** Header row (bold, light blue), the rows, number formats and widths. -> the next free row. */
function writeTable(ws, columns, rows, startRow = 1) {
	columns.forEach((c, j) => {
		const cell = ws.getCell(startRow, j + 1);
		cell.value = c.label;
		cell.font = { bold: true };
		cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF8' } };
	});
	rows.forEach((r, i) => {
		columns.forEach((c, j) => {
			const cell = ws.getCell(startRow + 1 + i, j + 1);
			cell.value = xlValue(r[c.key], c.type);
			if (c.type === 'money') cell.numFmt = '#,##0.00';
			else if (c.type === 'date') cell.numFmt = 'DD/MM/YYYY';
		});
	});
	columns.forEach((c, j) => {
		const width = Math.max(c.label.length, ...rows.slice(0, 500).map((r) => String(r[c.key] ?? '').length));
		const column = ws.getColumn(j + 1);
		column.width = Math.max(column.width || 0, Math.min(60, Math.max(10, width + 2)));
	});
	return startRow + rows.length + 1;
}

export async function toXlsx(rep) {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet(rep.title.slice(0, 31));
	const end = writeTable(ws, rep.columns, rep.rows);
	if (rep.totals) writeTable(ws, rep.columns, [rep.totals], end + 1);
	if (rep.summary) writeTable(wb.addWorksheet('Summary'), rep.summary_columns, rep.summary);
	return Buffer.from(await wb.xlsx.writeBuffer());
}

function sendXlsx(res, data, name) {
	res.setHeader('Content-Type', XLSX_TYPE);
	res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.xlsx`)}`);
	res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
	res.end(data);
}

const range = (q) => ({ from: qdate(q.date_from, 'date_from'), to: qdate(q.date_to, 'date_to') });

router.get('/reports', (req, res) => {
	res.json([...Object.entries(REPORTS).map(([key, [title]]) => ({ key, title })), { key: 'register', title: 'Register export (sheet layout)' }]);
});

// ---------- the register in the old sheet's layout ----------

function upsText(o) {
	if (o.ups_text) return o.ups_text;
	if (o.ups) return `${o.ups} UP${o.ups !== 1 ? 'S' : ''}${o.ups_mixed ? ' MIXED' : ''}`;
	return null;
}

const LAYOUTS = {
	die: ['DIE ORDER DATA', ['Die No', 'Date', 'Particulars', 'Ups', 'Job Dimension', 'Board GSM', 'Machine', 'Partinex', 'Nick', 'Wood Size', 'Emboss', 'Attached', 'Vendor',
		'Received', 'Plan Date', 'Received Date', 'Rool Length', 'Rate', 'Tentative Val', 'Inv No', 'Inv Val', 'Inv Date', 'Entry Date']],
	emboss_block: ['EMBOSS BLOCK ORDER', ['Die No', 'Date', 'Item Name', 'No of Ups', 'Attached File', 'Vendor Name', 'Remarks', 'Received', 'Plan Date', 'Actual Recvd',
		'Inv No', 'Inv Amount', 'Date', 'Entry Date', '', 'Tentative Value']],
	foil_block: ['FOIL BLOCK ORDER DATA', ['Serial No', 'Date', 'Item Name', 'No of Ups', 'Attached File', 'Vendor Name', 'Remarks', 'Received', 'Plan Date', 'Actual Recvd',
		'Invoice Num', 'Value', 'Inv Date', 'Entry Date', 'Job Number']],
};

router.get('/reports/register.xlsx', h(async (req, res) => {
	// All orders in the old Google Sheet's column layout, one tab per tool type.
	const { from, to } = range(req.query);
	const names = await vendorNames();
	const wb = new ExcelJS.Workbook();
	for (const [toolType, [title, header]] of Object.entries(LAYOUTS)) {
		const ws = wb.addWorksheet(title);
		ws.addRow(header);
		ws.getRow(1).font = { bold: true };
		const orders = await db().collection('orders').find({ tool_type: toolType }).sort({ tool_no: 1, repeat_no: 1, dup_no: 1 }).toArray();
		for (const o of orders) {
			if (!inRange(o.order_date, from, to)) continue;
			const spec = o.spec || {};
			const leg = o.legacy_data || {};
			const invNo = o.invoice_no || o.legacy_invoice?.no || null;
			const invDate = xlDate(o.billed_date || o.legacy_invoice?.date);
			const number = o.number_text || (o.repeat_no ? `${o.tool_no}(RPT ORDER ${o.repeat_no})` : o.tool_no ?? null);
			const entry = !o.legacy && o.created_at ? xlDate(new Date(o.created_at).toISOString()) : null;
			const received = o.received ? 'Yes' : 'No';
			const remarks = o.remarks || leg.remarks || (o.cancelled ? `CANCELLED: ${o.cancel_reason}` : null);
			if (toolType === 'die') {
				const dim = o.dimension_mm || {};
				const dimText = ['l', 'b', 'h'].filter((k) => dim[k]).map((k) => String(dim[k])).join('X') || o.dimension_text || null;
				const used = o.measurement?.used || {};
				ws.addRow([number, xlDate(o.order_date), o.description ?? null, upsText(o), dimText, spec.board ?? null, spec.machine ?? null, spec.pertinax ?? null, spec.nick ?? null,
					spec.wood_size ?? null, spec.emboss ?? null, spec.attached ?? null, vendorOf(o, names), received, xlDate(o.plan_date), xlDate(o.received_date),
					used.total_in ?? null, null, tentativeOf(o), invNo, o.invoice_line_value ?? null, invDate, entry]);
			} else if (toolType === 'emboss_block') {
				ws.addRow([number, xlDate(o.order_date), o.description ?? null, upsText(o), spec.attached ?? null, vendorOf(o, names), remarks, received, xlDate(o.plan_date),
					xlDate(o.received_date), invNo, o.invoice_line_value ?? null, invDate, entry, null, tentativeOf(o) ?? leg.sheet_tentative ?? null]);
			} else {
				ws.addRow([number, xlDate(o.order_date), o.description ?? null, upsText(o), spec.attached ?? null, vendorOf(o, names), remarks, received, xlDate(o.plan_date),
					xlDate(o.received_date), invNo, o.invoice_line_value ?? null, invDate, entry, jobCodesOf(o).join(', ') || null]);
			}
		}
		ws.eachRow((row, n) => {
			if (n === 1) return;
			row.eachCell((cell) => {
				if (cell.value instanceof Date) cell.numFmt = 'DD/MM/YYYY';
			});
		});
	}
	sendXlsx(res, Buffer.from(await wb.xlsx.writeBuffer()), 'Die Block Register - Packaging (portal export)');
}));

router.get('/reports/:name', h(async (req, res) => {
	const entry = REPORTS[req.params.name];
	if (!entry) throw new ApiError(404, 'Unknown report');
	const format = String(req.query.format || 'json');
	if (!['json', 'xlsx'].includes(format)) throw new ApiError(422, 'format: json or xlsx');
	const rep = await entry[1]({ ...range(req.query), mis: req.query.mis ? String(req.query.mis) : null });
	if (format === 'xlsx') return sendXlsx(res, await toXlsx(rep), rep.title);
	res.json(rep);
}));

export default router;

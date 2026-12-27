/**
 * Orders: create, edit, cancel, mark received, and the pre-fill for a repeat.
 *
 * Delete: an order entered in the portal (not one imported from a sheet) can be
 * deleted by the person who entered it, or an admin, while it is still only
 * ordered: not received, no bill mapped to it. It is removed for good; the
 * audit log keeps the whole order. If it held the last number of its series,
 * that number is given out again.
 *
 * Numbering: a new order takes the next number of its series (prepress may type
 * another number as long as no order of that tool type already uses it). A
 * repeat (every tool type, see REPEAT_TYPES) keeps the tool number and takes the next repeat count. Foil
 * job work has no repeat number: its "repeat" is a new PO filled in from an old one (copied_from). The tentative
 * value is always worked out here, from the measurement stored when the PDF was
 * uploaded, the figures the user confirmed, and the vendor's rate card in force
 * on the order date.
 *
 * Commercial dies and blocks and positive and negative films are priced per square inch
 * (the PDF is optional). Foil job work is a PO for foil stamping at a rate per
 * impression agreed on the order; its PO numbers start again each financial
 * year (CDC/FOIL-PO/406/26-27, code FJW-26-27-406).
 *
 * One PO can carry several tools (POST /orders/set, packaging types): each tool is
 * an order of its own with its own number, and all of them carry the same
 * po_group { id, no: 'MPO-12', line }. They share the vendor, plant, drop-off and
 * dates (changing one of these changes it on every tool) and one PO document,
 * which is made again when a tool on it is edited, cancelled or deleted.
 *
 * An order made from the Prepress FMS's Create PO carries fms_tool_id. The Job
 * number box takes several jobs (job_code, then more_job_codes); the ones the
 * FMS has needing this tool are kept in fms_more_tool_ids. Every change to the
 * order updates those jobs' tooling status in the FMS (see ../fms.js).
 */

import { Router } from 'express';
import { db, oid, jsonable, nextNumber, utcnow, ObjectId } from '../db.js';
import { h, ApiError } from '../errors.js';
import { audit } from '../audit.js';
import { requireRole } from '../auth.js';
import { estimate, normaliseWoodSize } from '../estimate.js';
import { orderCode, todayIST, foilWorkCode, foilWorkEstimate, financialYear } from '../initialise/parse.js';
import { TOOL_TYPES, TOOL_LABELS, PACKAGING_TYPES, SQ_INCH_TYPES, REPEAT_TYPES, FORMULA_SQ_INCH, dropOffsFor } from '../config.js';
import { syncOrder, toolById, toolIdsOf, moreToolsFor } from '../fms.js';
import { rateCardFor } from './core.js';
import { nextRepeatNo, orderStatus, deleteBlock, openBillOf } from './orders.js';
import { generatePo, poChanged } from '../po.js';
import { parse, z, isoDate } from '../validate.js';
import { linkAndStore, jobCodesOf, parseJobCode, expandJobRange } from '../erp.js';

const router = Router();
const prepress = requireRole('prepress');

const SPEC_KEYS = {
	die: ['board', 'machine', 'wood_size', 'pertinax', 'nick', 'emboss', 'attached'],
	emboss_block: ['attached', 'width_cm', 'height_cm'],
	foil_block: ['attached', 'width_cm', 'height_cm', 'pieces', 'thickness', 'metal'],
	...Object.fromEntries(SQ_INCH_TYPES.map((t) => [t, ['requested_by', 'sq_inch']])),
	foil_work: ['sales_person', 'foil_type', 'foil_colour', 'foil_description', 'quantity', 'rate', 'delivery_date'],
};
const NUMERIC_SPEC = new Set(['width_cm', 'height_cm', 'pieces', 'sq_inch', 'quantity', 'rate']);
const isPackaging = (t) => PACKAGING_TYPES.includes(t);

const blankToNull = z.string().nullish().transform((v) => (v || '').trim() || null);

const OrderIn = z.object({
	tool_type: z.enum(TOOL_TYPES),
	repeat_of: z.number().int().nullish(), // tool number being repeated (REPEAT_TYPES only)
	tool_no: z.number().int().min(1).nullish(),
	number_edited: z.boolean().default(false), // prepress typed a number instead of taking the proposed one
	plant: z.string().default('kolkata'),
	order_date: isoDate,
	vendor_id: z.string(),
	plan_date: isoDate.nullish(),
	remarks: z.string().default(''),
	mis_numbers: z.array(z.string().nullable()).default([]).transform((v) => {
		const out = [];
		for (const x of v) {
			for (const part of String(x || '').split(/[,\s&/]+/)) {
				const p = part.trim().toUpperCase();
				if (p && !out.includes(p)) out.push(p);
			}
		}
		return out;
	}),
	job_code: blankToNull, // the first job number of the box (several may be typed, comma separated)
	more_job_codes: z.array(z.string().max(40)).max(50).optional(), // the other jobs this PO is for (left out on an edit: kept)
	so_no: blankToNull.transform((v) => (v ? v.toUpperCase() : null)), // the ERP sales order, while there is no job card yet
	client: blankToNull,
	product: blankToNull,
	ups: z.number().int().min(1).nullish(),
	ups_mixed: z.boolean().default(false),
	dimension_mm: z.object({ l: z.number().positive(), b: z.number().positive(), h: z.number().positive().nullish() }).nullish(),
	spec: z.record(z.string(), z.any()).default({}),
	description: z.string().min(3).max(500),
	main_pdf: z.string().nullish(), // file id returned by POST /measure
	extra_files: z.array(z.string()).default([]),
	figures: z.record(z.string(), z.any()).default({}), // die: total_in, perforation_in as confirmed by the user
	fms_tool_id: z.string().nullish(), // made from the Prepress FMS's Create PO
	copied_from: z.string().nullish(), // foil job work filled in from an old PO
	drop_off: blankToNull, // where the vendor drops the tool off (DROP_OFFS)
});

function num(v, name) {
	if (v === null || v === undefined || v === '') return null;
	const x = typeof v === 'string' ? (v.trim() ? Number(v) : NaN) : Number(v);
	if (!Number.isFinite(x)) throw new ApiError(422, `${name} must be a number`);
	if (x < 0) throw new ApiError(422, `${name} cannot be negative`);
	return x;
}

export function cleanSpec(toolType, spec) {
	const out = {};
	for (const k of SPEC_KEYS[toolType]) {
		let v = spec[k];
		if (NUMERIC_SPEC.has(k)) {
			v = num(v, k);
			if (k === 'pieces' && v !== null) v = Math.trunc(v);
		} else if (typeof v === 'string') {
			v = v.trim() || null;
		}
		out[k] = v === undefined ? null : v;
	}
	if (out.wood_size) out.wood_size = normaliseWoodSize(out.wood_size);
	// a cutting die has an area only when its vendor charges by the square inch
	if (toolType === 'die' && spec.sq_inch !== undefined && spec.sq_inch !== null && spec.sq_inch !== '') out.sq_inch = num(spec.sq_inch, 'Area');
	if (toolType === 'foil_work') {
		if (!(out.quantity > 0)) throw new ApiError(422, 'Quantity: required');
		if (!(out.rate > 0)) throw new ApiError(422, 'Rate per impression: required');
		if (out.delivery_date && !/^\d{4}-\d{2}-\d{2}$/.test(out.delivery_date)) throw new ApiError(422, 'Delivery date: expected YYYY-MM-DD');
	}
	return out;
}

async function vendorFor(vendorId) {
	const v = await db().collection('vendors').findOne({ _id: oid(vendorId, 'Vendor not found') });
	if (!v) throw new ApiError(422, 'Vendor not found');
	if (v.active === false) throw new ApiError(422, `${v.name} is not an active vendor`);
	return v;
}

async function fileFor(fileId, kinds, what) {
	if (!fileId) return null;
	const f = await db().collection('files').findOne({ _id: oid(fileId, `${what} not found`) });
	if (!f || !kinds.includes(f.kind)) throw new ApiError(422, `${what} not found`);
	return f;
}

/** measurement = what the PDF gave (stored at upload) + the figures the user confirmed. */
export async function buildMeasurementAndEstimate(body, spec, pdf) {
	const measured = pdf?.measurement ?? null;
	let used;
	let figures;
	let keys;
	if (body.tool_type === 'foil_work') {
		return { measurement: null, est: { ...foilWorkEstimate(spec.quantity, body.ups || 1, spec.rate), rate_card_id: null } };
	}
	if (SQ_INCH_TYPES.includes(body.tool_type)) {
		used = { sq_inch: spec.sq_inch };
		figures = { ...used };
		keys = ['sq_inch'];
	} else if (body.tool_type === 'die') {
		used = { total_in: num(body.figures.total_in, 'Total rule'), perforation_in: num(body.figures.perforation_in, 'Perforation') || 0 };
		if (used.total_in !== null && used.perforation_in > used.total_in) throw new ApiError(422, 'Perforation cannot be more than the total rule length');
		figures = { ...used, wood_size: spec.wood_size };
		keys = ['total_in', 'perforation_in'];
	} else {
		used = { width_cm: spec.width_cm, height_cm: spec.height_cm };
		if (body.tool_type === 'foil_block') used.pieces = spec.pieces || 1;
		figures = { ...used };
		keys = Object.keys(used);
	}
	const corrected = keys.filter((k) => measured === null || measured[k] === null || measured[k] === undefined
		|| used[k] === null || used[k] === undefined || Math.abs(Number(measured[k]) - Number(used[k])) > 0.005);
	const method = !measured || [null, undefined, 'none', 'manual'].includes(measured.method) ? 'manual' : measured.method;
	let measurement = null;
	if (pdf || Object.values(used).some((v) => v !== null && v !== undefined)) {
		measurement = {
			measured, used, corrected_fields: measured ? corrected : [], method,
			file_id: pdf ? pdf._id : null, preview_id: pdf?.preview_id ?? null,
		};
	}
	let est;
	const card = await rateCardFor(oid(body.vendor_id), body.tool_type, body.order_date);
	let needed = keys;
	if (body.tool_type === 'die' && card?.formula === FORMULA_SQ_INCH) { // this vendor charges a cutting die by its area, not its rule
		figures = { sq_inch: spec.sq_inch ?? null };
		needed = ['sq_inch'];
	}
	if (needed.some((k) => figures[k] === null || figures[k] === undefined)) {
		est = { lines: [], total: null, available: false, rate_card_id: null, warnings: ['Measurement incomplete, no tentative value.'] };
	} else {
		est = estimate(card, body.tool_type, figures);
		est.rate_card_id = card ? card._id : null;
	}
	return { measurement, est };
}

function fields(body, spec, measurement, est, pdf, extras) {
	return {
		plant: body.plant, order_date: body.order_date, vendor_id: oid(body.vendor_id), plan_date: body.plan_date || null,
		remarks: body.remarks.trim(), description: body.description.trim(), mis_numbers: body.mis_numbers,
		job_code: body.job_code, more_job_codes: body.more_job_codes, so_no: body.so_no ?? null, client: body.client, product: body.product, ups: body.ups ?? null, ups_mixed: body.ups_mixed, ups_text: null,
		dimension_mm: body.tool_type === 'die' && body.dimension_mm ? { l: body.dimension_mm.l, b: body.dimension_mm.b, h: body.dimension_mm.h ?? null } : null,
		spec, measurement, estimate: est,
		'files.main_pdf': pdf ? pdf._id : null, 'files.extra': extras.map((f) => f._id),
	};
}

/**
 * The drop-off location of an order: one of its plant's (DROP_OFFS); a plant with
 * one location gets it without asking. keepNull: an old order may stay without one.
 */
export function dropOffOf(plant, value, { keepNull = false } = {}) {
	const options = dropOffsFor(plant);
	if (!options.length) return value ?? null;
	if (options.length === 1) return options[0];
	if (!value) {
		if (keepNull) return null;
		throw new ApiError(422, `Pick the drop-off location: ${options.join(' or ')}`);
	}
	const hit = options.find((x) => x.toLowerCase() === value.toLowerCase());
	if (!hit) throw new ApiError(422, `drop_off: ${options.join(' or ')} for this plant`);
	return hit;
}

/**
 * The job numbers of the box: job_code holds the first and more_job_codes the
 * rest, each once (a comma-separated job_code is split, a range such as
 * '1201-1204' becomes each number). current: the order
 * being edited, whose other jobs stay when more_job_codes is left out.
 */
function splitJobs(body, current = null) {
	const more = body.more_job_codes === undefined ? current?.more_job_codes || [] : body.more_job_codes;
	const all = [];
	for (const x of [body.job_code, ...more]) {
		for (const part of String(x ?? '').split(',')) {
			const range = expandJobRange(part.trim());
			for (const p of range) {
				// a range leaves out the jobs already there, however they are written (1201-1)
				if (p && !all.some((y) => y.toUpperCase() === p.toUpperCase() || (range.length > 1 && String(parseJobCode(y)?.no) === p))) all.push(p);
			}
		}
	}
	body.job_code = all[0] ?? null;
	body.more_job_codes = all.slice(1);
}

/** The Prepress FMS tool this order is made for, the FMS jobs of its other job numbers, and the old foil PO it was filled in from. */
async function fmsLink(body) {
	const out = {};
	if (body.fms_tool_id) {
		const t = await toolById(oid(body.fms_tool_id, 'FMS tool not found'));
		if (!t) throw new ApiError(422, 'The Prepress FMS job of this order was not found');
		if (t.tool_type !== body.tool_type) throw new ApiError(422, `The Prepress FMS asked for a ${TOOL_LABELS[t.tool_type].toLowerCase()}, not a ${TOOL_LABELS[body.tool_type].toLowerCase()}`);
		out.fms_tool_id = t._id;
	}
	out.fms_more_tool_ids = await moreToolsFor({ ...body, fms_tool_id: out.fms_tool_id ?? null });
	if (body.copied_from) {
		if (body.tool_type !== 'foil_work') throw new ApiError(422, 'copied_from: foil job work only (other tools are ordered as a repeat)');
		const src = await db().collection('orders').findOne({ _id: oid(body.copied_from, 'Order not found') }, { projection: { tool_type: 1, order_code: 1 } });
		if (!src || src.tool_type !== 'foil_work') throw new ApiError(422, 'The foil job work PO to copy was not found');
		out.copied_from = src._id;
		out.copied_from_code = src.order_code;
	}
	return out;
}

/** Foil job work: the next PO number of the order date's financial year. */
async function takeFoilWorkNumber(body) {
	const fy = financialYear(body.order_date);
	const orders = db().collection('orders');
	for (;;) {
		const n = await nextNumber(`foil_work:${fy}`);
		if (!(await orders.findOne({ order_code: foilWorkCode(fy, n) }, { projection: { _id: 1 } }))) return [fy, n];
	}
}

async function takeNumber(body) {
	const t = body.tool_type;
	const orders = db().collection('orders');
	if (body.repeat_of !== null && body.repeat_of !== undefined) {
		if (!REPEAT_TYPES.includes(t)) throw new ApiError(422, `${TOOL_LABELS[t]} is not ordered as a repeat`);
		if (!(await orders.findOne({ tool_type: t, tool_no: body.repeat_of }))) throw new ApiError(404, `There is no ${TOOL_LABELS[t].toLowerCase()} ${body.repeat_of} to repeat`);
		return [body.repeat_of, await nextRepeatNo(db(), t, body.repeat_of)];
	}
	if (body.number_edited && body.tool_no) {
		if (await orders.findOne({ tool_type: t, tool_no: body.tool_no })) {
			throw new ApiError(409, `Number ${body.tool_no} is already used. Order a repeat, or pick another number.`);
		}
		await db().collection('counters').updateOne({ _id: t }, { $max: { next_value: body.tool_no + 1 } }, { upsert: true });
		return [body.tool_no, 0];
	}
	for (;;) {
		// skip numbers someone typed by hand
		const n = await nextNumber(t);
		if (!(await orders.findOne({ tool_type: t, tool_no: n }, { projection: { _id: 1 } }))) return [n, 0];
	}
}

/** A die description carries the number (DIE_1234_...). Keep it in step if the number moved. */
export function renumberDescription(desc, old, now) {
	if (old === null || old === undefined || old === now) return desc;
	return desc.replace(new RegExp(`^DIE_${old}(?![0-9])`, 'i'), `DIE_${now}`);
}

function editable(o) {
	if (o.cancelled) throw new ApiError(409, 'A cancelled order cannot be edited');
	if (o.invoice_id || o.billing_status === 'billed') throw new ApiError(409, 'An invoice is mapped to this order, so it can no longer be edited');
}

/** Only the fields a person edits, so the audit log shows what changed. */
function auditView(o) {
	const keep = ['order_code', 'tool_no', 'order_date', 'vendor_id', 'plan_date', 'remarks', 'description', 'mis_numbers', 'job_code', 'more_job_codes', 'so_no', 'client', 'product',
		'ups', 'ups_mixed', 'dimension_mm', 'spec', 'files', 'plant', 'drop_off', 'received', 'received_date', 'cancelled', 'cancel_reason', 'fms_tool_id', 'fms_more_tool_ids'];
	const d = Object.fromEntries(keep.map((k) => [k, o[k] ?? null]));
	d.measurement_used = o.measurement?.used ?? null;
	d.tentative = o.estimate?.total ?? null;
	return d;
}

/** An order as the screens get it after a save (the PO's printed rows stay on the server). */
function view(o) {
	const d = { ...jsonable(o), status: orderStatus(o) };
	for (const x of d.files?.po_versions || []) delete x.rows;
	return d;
}

router.get('/orders/repeat-source', prepress, h(async (req, res) => {
	// Pre-fill for a repeat: the latest order of that tool number and the repeat count the new one gets.
	const toolNo = Number(req.query.tool_no);
	if (!Number.isInteger(toolNo)) throw new ApiError(422, 'tool_no: expected a number');
	const t = String(req.query.tool_type || 'die');
	if (!REPEAT_TYPES.includes(t)) throw new ApiError(422, `${TOOL_LABELS[t] ?? t} is not ordered as a repeat`);
	const orders = db().collection('orders');
	const last = (await orders.findOne({ tool_type: t, tool_no: toolNo, cancelled: { $ne: true } }, { sort: { repeat_no: -1, order_date: -1 } }))
		|| (await orders.findOne({ tool_type: t, tool_no: toolNo }, { sort: { repeat_no: -1 } }));
	if (!last) throw new ApiError(404, `There is no ${TOOL_LABELS[t].toLowerCase()} ${toolNo}`);
	res.json({ ...jsonable(last), next_repeat_no: await nextRepeatNo(db(), t, toolNo) });
}));

/** Everything of a new order that is checked and worked out before it takes a number. Writes nothing. */
async function prepare(body) {
	splitJobs(body);
	const dropOff = dropOffOf(body.plant, body.drop_off);
	await vendorFor(body.vendor_id);
	const pdf = await fileFor(body.main_pdf, ['keyline', 'artwork'], 'The uploaded PDF');
	if (!pdf && isPackaging(body.tool_type)) throw new ApiError(422, 'Upload the main PDF before saving');
	if (body.repeat_of !== null && body.repeat_of !== undefined && !REPEAT_TYPES.includes(body.tool_type)) throw new ApiError(422, `${TOOL_LABELS[body.tool_type]} is not ordered as a repeat`);
	const extras = [];
	for (const x of body.extra_files) extras.push(await fileFor(x, ['extra', 'keyline', 'artwork'], 'Extra file'));
	const spec = cleanSpec(body.tool_type, body.spec);
	return { dropOff, pdf, extras, spec, ...(await buildMeasurementAndEstimate(body, spec, pdf)) };
}

/** The document of a new order. more: its foil PO number, FMS jobs or shared PO. */
function newOrder(body, { dropOff, pdf, extras, spec, measurement, est }, toolNo, repeatNo, code, user, more) {
	const flat = fields(body, spec, measurement, est, pdf, extras);
	const doc = Object.fromEntries(Object.entries(flat).filter(([k]) => !k.startsWith('files.')));
	doc.drop_off = dropOff;
	doc.description = renumberDescription(doc.description, body.repeat_of ?? body.tool_no, toolNo);
	const now = utcnow();
	return Object.assign(doc, {
		tool_type: body.tool_type, tool_no: toolNo, repeat_no: repeatNo, dup_no: 0, order_code: code,
		files: { main_pdf: flat['files.main_pdf'], extra: flat['files.extra'], po_versions: [] },
		received: false, received_date: null, billing_status: 'unbilled', invoice_id: null, invoice_line_value: null,
		cancelled: false, cancel_reason: null, legacy: false, created_by: user._id, created_at: now, updated_at: now,
		...more,
	});
}

/** The last number of a series is given out again. */
async function giveBackNumber(series, n) {
	await db().collection('counters').updateOne({ _id: series, next_value: n + 1 }, { $set: { next_value: n } });
}

const MAX_TOOLS = 30;
/** What every tool of a shared PO has the same. */
const SHARED = ['vendor_id', 'order_date', 'plan_date', 'plant', 'drop_off'];

const SetIn = z.object({
	shared: z.record(z.string(), z.any()), // the order's fields that are the same for every tool
	tools: z.array(z.object({ copies: z.number().int().min(1).max(MAX_TOOLS).default(1) }).passthrough()).min(1).max(MAX_TOOLS),
});

/** The first of the tool's own messages, saying which tool it is about. */
async function ofTool(i, fn) {
	try {
		return await fn();
	} catch (e) {
		if (e instanceof ApiError) e.message = `Tool ${i + 1}: ${e.message}`;
		throw e;
	}
}

router.post('/orders/set', prepress, h(async (req, res) => {
	// One PO with several tools: { shared: {...}, tools: [{ ...own fields, copies }] }. All of them are saved, or none.
	const input = parse(SetIn, req.body);
	const wanted = [];
	for (const [i, { copies, ...own }] of input.tools.entries()) {
		await ofTool(i, async () => {
			const body = parse(OrderIn, { ...own, ...input.shared });
			if (!isPackaging(body.tool_type)) throw new ApiError(422, `${TOOL_LABELS[body.tool_type]}: one tool on each PO`);
			if ((body.repeat_of !== null && body.repeat_of !== undefined) || body.number_edited) throw new ApiError(422, 'On a PO with several tools each one gets the next new number');
			wanted.push({ body, ready: await prepare(body), copies });
		});
	}
	const each = wanted.flatMap((w) => Array.from({ length: w.copies }, () => w));
	if (each.length < 2) throw new ApiError(422, 'A shared PO needs two tools or more');
	if (each.length > MAX_TOOLS) throw new ApiError(422, `At most ${MAX_TOOLS} tools on one PO`);
	const type = each[0].body.tool_type;
	if (each.some((w) => w.body.tool_type !== type)) throw new ApiError(422, 'Every tool on one PO must be of the same type');
	const orders = db().collection('orders');
	const link = await fmsLink(each[0].body);
	const group = { id: new ObjectId(), no: `MPO-${await nextNumber('po_group')}` };

	let docs = [];
	const undo = async () => {
		await orders.deleteMany({ 'po_group.id': group.id });
		for (const d of [...docs].reverse()) await giveBackNumber(type, d.tool_no);
	};
	try {
		for (let attempt = 0; ; attempt++) {
			docs = [];
			for (const [i, w] of each.entries()) {
				const [toolNo] = await takeNumber(w.body);
				docs.push({ _id: new ObjectId(), ...newOrder(w.body, w.ready, toolNo, 0, orderCode(type, toolNo, 0), req.user, { ...link, po_group: { ...group, line: i + 1 } }) });
			}
			try {
				await orders.insertMany(docs);
				break;
			} catch (e) {
				if (e?.code !== 11000) throw e;
				if (attempt >= 4) throw new ApiError(409, 'Could not take free numbers, please save again');
				await orders.deleteMany({ 'po_group.id': group.id });
			}
		}
		await generatePo(docs[0], req.user, 'order saved');
	} catch (e) {
		await undo();
		throw e;
	}
	for (const d of docs) await audit(req.user, 'order', d._id, 'create', null, d);
	await linkAndStore(docs);
	await syncOrder(docs[0]);
	const saved = await orders.find({ 'po_group.id': group.id }).sort({ 'po_group.line': 1 }).toArray();
	res.json({ po_no: group.no, orders: saved.map(view) });
}));

/** The other tools on this order's shared PO that are not cancelled. */
async function othersOnPo(o) {
	if (!o.po_group) return [];
	return db().collection('orders').find({ 'po_group.id': o.po_group.id, _id: { $ne: o._id }, cancelled: { $ne: true } }).sort({ 'po_group.line': 1 }).toArray();
}

/** A tool left the shared PO (cancelled or deleted): the PO is made again without it. */
async function remakeSharedPo(o, user, reason) {
	const [other] = await othersOnPo(o);
	if (other) await generatePo(other, user, reason);
}

/**
 * The vendor, plant, drop-off and dates of the other tools on the PO, when this
 * edit changes them: -> [{ order, set }]. The tentative value is worked out again,
 * as the vendor and the date decide the rate card.
 */
async function sharedChanges(o, upd) {
	const same = (a, b) => JSON.stringify(jsonable(a ?? null)) === JSON.stringify(jsonable(b ?? null));
	const changed = SHARED.filter((k) => !same(o[k], upd[k]));
	if (!changed.length) return [];
	const out = [];
	for (const x of await othersOnPo(o)) {
		if (x.invoice_id || x.billing_status === 'billed') throw new ApiError(409, `${x.order_code} on the same PO is billed, so the vendor, plant, drop-off and dates can no longer be changed`);
		const set = Object.fromEntries(SHARED.map((k) => [k, upd[k]]));
		if (changed.includes('vendor_id') || changed.includes('order_date')) {
			const body = { tool_type: x.tool_type, vendor_id: String(upd.vendor_id), order_date: upd.order_date, figures: x.measurement?.used ?? {}, ups: x.ups };
			set.estimate = (await buildMeasurementAndEstimate(body, x.spec || {}, null)).est;
		}
		out.push({ order: x, set });
	}
	return out;
}

router.post('/orders', prepress, h(async (req, res) => {
	const body = parse(OrderIn, req.body);
	const ready = await prepare(body);
	const orders = db().collection('orders');
	const link = await fmsLink(body);
	for (let attempt = 0; attempt < 5; attempt++) {
		let toolNo;
		let repeatNo = 0;
		let code;
		let po = null;
		if (body.tool_type === 'foil_work') {
			const [fy, n] = await takeFoilWorkNumber(body);
			toolNo = n;
			code = foilWorkCode(fy, n);
			po = { po_no: `CDC/FOIL-PO/${n}/${fy}`, po_fy: fy };
		} else {
			[toolNo, repeatNo] = await takeNumber(body);
			code = orderCode(body.tool_type, toolNo, repeatNo);
		}
		if (await orders.findOne({ order_code: code }, { projection: { _id: 1 } })) {
			if ((body.repeat_of === null || body.repeat_of === undefined) && body.number_edited) throw new ApiError(409, `${code} already exists`);
			continue;
		}
		const doc = newOrder(body, ready, toolNo, repeatNo, code, req.user, { ...(po || {}), ...link });
		try {
			doc._id = (await orders.insertOne(doc)).insertedId;
		} catch (e) {
			if (e?.code === 11000) {
				delete doc._id;
				continue;
			}
			throw e;
		}
		await audit(req.user, 'order', doc._id, 'create', null, doc);
		await generatePo(doc, req.user, 'order saved');
		await linkAndStore([doc]);
		await syncOrder(doc);
		return res.json(view(await orders.findOne({ _id: doc._id })));
	}
	throw new ApiError(409, 'Could not take a free number, please save again');
}));

router.put('/orders/:id', prepress, h(async (req, res) => {
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	editable(o);
	const body = parse(OrderIn, req.body);
	if (body.tool_type !== o.tool_type) throw new ApiError(422, 'The tool type of an order cannot be changed');
	// a PO from before the Job number box took several jobs keeps the FMS jobs picked for it then:
	// their job numbers join the box (a job with only a sales order number stays as it is)
	let keepTools = [];
	if (o.more_job_codes === undefined && o.fms_more_tool_ids?.length) {
		const linked = await db().collection('fms_tools').find({ _id: { $in: o.fms_more_tool_ids } }, { projection: { job_no: 1 } }).toArray();
		body.more_job_codes = [...(body.more_job_codes ?? []), ...linked.map((t) => t.job_no).filter(Boolean)];
		keepTools = linked.filter((t) => !t.job_no).map((t) => t._id);
	}
	splitJobs(body, o);
	// an order from before drop-off locations may be edited without one, unless its plant changes
	const dropOff = dropOffOf(body.plant, body.drop_off, { keepNull: !o.drop_off && body.plant === o.plant });
	await vendorFor(body.vendor_id);
	const pdf = await fileFor(body.main_pdf, ['keyline', 'artwork'], 'The uploaded PDF');
	if (!pdf && !o.legacy && isPackaging(o.tool_type)) throw new ApiError(422, 'The main PDF is required');
	const extras = [];
	for (const x of body.extra_files) extras.push(await fileFor(x, ['extra', 'keyline', 'artwork'], 'Extra file'));
	const spec = cleanSpec(body.tool_type, body.spec);
	const { measurement, est } = await buildMeasurementAndEstimate(body, spec, pdf);
	const upd = fields(body, spec, measurement, est, pdf, extras);
	upd.drop_off = dropOff;
	if (o.legacy && !pdf) {
		delete upd['files.main_pdf'];
		if (isPackaging(o.tool_type) && !Object.keys(body.figures).length && !['width_cm', 'height_cm'].some((k) => spec[k])) {
			delete upd.measurement;
			delete upd.estimate;
		}
	}

	// changing the number: only a first order whose number no other order shares
	if (body.tool_no && body.tool_no !== o.tool_no) {
		if (o.tool_type === 'foil_work') throw new ApiError(422, 'The PO number of foil job work cannot be changed');
		if (o.repeat_no || o.dup_no) throw new ApiError(422, 'A repeat keeps the number of the tool it repeats');
		if (await orders.findOne({ tool_type: o.tool_type, tool_no: o.tool_no, _id: { $ne: o._id } }, { projection: { _id: 1 } })) {
			throw new ApiError(422, 'Other orders use this number, so it cannot be changed');
		}
		if (await orders.findOne({ tool_type: o.tool_type, tool_no: body.tool_no }, { projection: { _id: 1 } })) throw new ApiError(409, `Number ${body.tool_no} is already used`);
		upd.tool_no = body.tool_no;
		upd.order_code = orderCode(o.tool_type, body.tool_no, 0);
		upd.description = renumberDescription(upd.description, o.tool_no, body.tool_no);
		await db().collection('counters').updateOne({ _id: o.tool_type }, { $max: { next_value: body.tool_no + 1 } }, { upsert: true });
	}
	// the Create PO job's number was on the PO and is taken off: that job is no longer on it
	let before = o;
	if (o.fms_tool_id) {
		const no = parseJobCode((await toolById(o.fms_tool_id))?.job_no)?.no;
		const has = (x) => jobCodesOf(x).some((c) => parseJobCode(c)?.no === no);
		if (no && has(o) && !has(body)) {
			upd.fms_tool_id = null;
			before = { ...o, fms_tool_id: null };
		}
	}
	upd.fms_more_tool_ids = await moreToolsFor(body, before);
	for (const id of keepTools) if (!upd.fms_more_tool_ids.some((x) => String(x) === String(id))) upd.fms_more_tool_ids.push(id);
	upd.updated_at = utcnow();
	upd.updated_by = req.user._id;
	const others = await sharedChanges(o, upd);
	await orders.updateOne({ _id: o._id }, { $set: upd });
	for (const { order, set } of others) {
		await orders.updateOne({ _id: order._id }, { $set: { ...set, updated_at: upd.updated_at, updated_by: req.user._id } });
		await audit(req.user, 'order', order._id, 'edit', auditView(order), auditView({ ...order, ...set }));
	}
	let after = await orders.findOne({ _id: o._id });
	await audit(req.user, 'order', o._id, 'edit', auditView(o), auditView(after));
	// a job added to the PO becomes Ordered, one taken off goes back to Required
	if (JSON.stringify(toolIdsOf(o).map(String)) !== JSON.stringify(toolIdsOf(after).map(String))) await syncOrder(o, after);
	if (!after.legacy && (await poChanged(after))) await generatePo(after, req.user, 'order edited');
	if (['job_code', 'more_job_codes', 'mis_numbers', 'order_date', 'plant', 'description'].some((k) => JSON.stringify(o[k] ?? null) !== JSON.stringify(after[k] ?? null)) || !o.erp) {
		await linkAndStore([after]);
	}
	if (others.length) await linkAndStore(others.map(({ order, set }) => ({ ...order, ...set })));
	after = await orders.findOne({ _id: o._id });
	res.json(view(after));
}));

router.delete('/orders/:id', requireRole('prepress'), h(async (req, res) => {
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	const bill = await openBillOf(o);
	const why = deleteBlock(o, req.user, bill ? bill.invoice_no || 'in progress' : null);
	if (why) throw new ApiError(409, why);
	await orders.deleteOne({ _id: o._id });
	// the last number of its series is given out again
	if (!o.repeat_no && !o.dup_no && o.tool_no) {
		const series = o.tool_type === 'foil_work' ? `foil_work:${o.po_fy}` : o.tool_type;
		await giveBackNumber(series, o.tool_no);
	}
	await audit(req.user, 'order', o._id, 'delete', o, null);
	await syncOrder(o);
	await remakeSharedPo(o, req.user, `${o.order_code} deleted`);
	res.json({ ok: true, deleted: o.order_code });
}));

router.post('/orders/:id/cancel', requireRole('admin'), h(async (req, res) => {
	const body = parse(z.object({ reason: z.string().trim().min(3).max(500) }), req.body);
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	editable(o);
	const upd = { cancelled: true, cancel_reason: body.reason, cancelled_by: req.user._id, cancelled_at: utcnow() };
	await orders.updateOne({ _id: o._id }, { $set: upd });
	await audit(req.user, 'order', o._id, 'cancel', { cancelled: false }, upd);
	await syncOrder(o);
	await remakeSharedPo(o, req.user, `${o.order_code} cancelled`);
	res.json({ ok: true, status: 'cancelled' });
}));

router.post('/orders/:id/discard', requireRole('prepress', 'coordinator'), h(async (req, res) => {
	// The die or block is thrown away: it can no longer be used (or undo that).
	const body = parse(z.object({ discarded: z.boolean().default(true), reason: z.string().trim().max(500).default(''), date: isoDate.nullish() }), req.body);
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	if (o.tool_type === 'foil_work') throw new ApiError(422, 'Foil job work is a service, there is nothing to discard');
	if (o.cancelled) throw new ApiError(409, 'The order is cancelled');
	const upd = body.discarded
		? { discarded: true, discarded_date: body.date || todayIST(), discard_reason: body.reason || null, discarded_by: req.user._id, discarded_by_name: req.user.name ?? null }
		: { discarded: false, discarded_date: null, discard_reason: null, discarded_by: null, discarded_by_name: null };
	await orders.updateOne({ _id: o._id }, { $set: upd });
	await audit(req.user, 'order', o._id, body.discarded ? 'discard' : 'undo_discard',
		{ discarded: o.discarded ?? false, discarded_date: o.discarded_date ?? null, discard_reason: o.discard_reason ?? null }, upd);
	res.json({ ok: true, ...upd, status: orderStatus({ ...o, ...upd }) });
}));

router.post('/orders/:id/received', requireRole('prepress', 'coordinator'), h(async (req, res) => {
	// Mark a tool received by hand before its bill arrives (or undo that).
	const body = parse(z.object({ received: z.boolean().default(true), received_date: isoDate.nullish() }), req.body);
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	if (o.cancelled) throw new ApiError(409, 'The order is cancelled');
	if (o.billing_status === 'billed') throw new ApiError(409, 'A passed bill already marks this order received');
	let upd;
	if (body.received) {
		const rd = body.received_date || todayIST();
		if (o.order_date && rd < o.order_date) throw new ApiError(422, 'The received date is before the order date');
		upd = { received: true, received_date: rd };
	} else {
		upd = { received: false, received_date: null };
	}
	await orders.updateOne({ _id: o._id }, { $set: upd });
	await audit(req.user, 'order', o._id, body.received ? 'received' : 'not_received', { received: o.received ?? null, received_date: o.received_date ?? null }, upd);
	await syncOrder(o);
	res.json({ ok: true, ...upd, status: body.received ? 'received' : orderStatus({ ...o, ...upd }) });
}));

export default router;

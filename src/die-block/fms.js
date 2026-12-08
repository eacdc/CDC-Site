/**
 * The Prepress FMS's tooling: the tools each job on the artwork worklist needs.
 *
 * Prepress picks, per job, which tools it needs (by the job's segment, see
 * toolsForSegment) and sets each to NA, Old (use the existing tool) or
 * Required. A Required tool gets a "Create PO" link to the portal's order form;
 * the order saved from it carries fms_tool_id. From then on the tool's status
 * comes from its POs only: Ordered, then Received once every PO is received
 * (by hand or by a passed bill). Ordered and Received are never set from the FMS.
 *
 * The worklist itself keeps two columns, Tooling - Die and Tooling - Block. The
 * portal works them out from the tool list (dies in the Die column, every
 * other tool in the Block column) and writes them back whenever a tool or one
 * of its POs changes; see syncJob. A job with no tools picked in a column is
 * left as it is.
 *
 * Collection fms_tools: one document per worklist job and tool type
 *   { source, fms_id, tool_type, status: 'na'|'old'|'required',
 *     plant, job_no, so_no, client, mis, job_name, segment, executive, plan_date, remarks,
 *     ledgerid, username, updated_at, created_at }
 * Collection fms_sync: what was last written to the worklist for a job
 *   { _id: '<source>:<fms_id>', die, block, at, error }
 */

import { db, utcnow } from './db.js';
import { ApiError } from './errors.js';
import { TOOL_LABELS } from './config.js';

export const FMS_SOURCES = ['KOL_SQL', 'AMD_SQL', 'MONGO_UNORDERED'];
export const PACKAGING_TOOLS = ['die', 'emboss_block', 'foil_block', 'film', 'neg_film', 'foil_work'];
export const COMMERCIAL_TOOLS = ['com_die', 'com_emboss', 'com_foil', 'film', 'neg_film', 'foil_work'];
const DIE_COLUMN = new Set(['die', 'com_die']);
const SET_STATUSES = ['na', 'old', 'required'];
const CANON = { required: 'Required', ordered: 'Ordered', received: 'Received', old: 'Old', na: 'NA' };
const RANK = ['required', 'ordered', 'received', 'old', 'na'];

/** Packaging jobs get the packaging tools; commercial, books and anything else the commercial ones. */
export function toolsForSegment(segment) {
	return /packag/i.test(String(segment || '')) ? PACKAGING_TOOLS : COMMERCIAL_TOOLS;
}

export function columnOf(toolType) {
	return DIE_COLUMN.has(toolType) ? 'die' : 'block';
}

/** The plant of a worklist row. */
export function plantOf(source, site) {
	if (source === 'AMD_SQL') return 'ahmedabad';
	if (source === 'MONGO_UNORDERED' && /ahm/i.test(String(site || ''))) return 'ahmedabad';
	return 'kolkata';
}

/** A tool's status: what prepress set, or, once Required, what its POs say. */
export function toolStatus(tool, orders) {
	if (tool.status !== 'required') return tool.status;
	const live = orders.filter((o) => !o.cancelled);
	if (!live.length) return 'required';
	return live.every((o) => o.received || o.billing_status === 'billed') ? 'received' : 'ordered';
}

/** One worklist column from its tools: the least finished status wins. Null: no tool picked. */
export function columnStatus(statuses) {
	if (!statuses.length) return null;
	return CANON[RANK.find((r) => statuses.includes(r)) ?? 'na'];
}

const orderView = (o) => ({
	id: String(o._id), order_code: o.order_code,
	status: o.cancelled ? 'cancelled' : o.received || o.billing_status === 'billed' ? 'received' : 'ordered',
	order_date: o.order_date ?? null,
});

async function ordersByTool(toolIds) {
	if (!toolIds.length) return new Map();
	const rows = await db().collection('orders')
		.find({ fms_tool_id: { $in: toolIds } }, { projection: { fms_tool_id: 1, order_code: 1, cancelled: 1, received: 1, billing_status: 1, order_date: 1 } })
		.sort({ created_at: 1 }).toArray();
	const out = new Map();
	for (const o of rows) {
		const k = String(o.fms_tool_id);
		if (!out.has(k)) out.set(k, []);
		out.get(k).push(o);
	}
	return out;
}

function toolView(t, orders) {
	return {
		id: String(t._id), tool_type: t.tool_type, label: TOOL_LABELS[t.tool_type], set: t.status,
		status: toolStatus(t, orders), orders: orders.map(orderView),
	};
}

/**
 * The tool lists of a page of worklist rows: rows [{ source, fms_id, segment }]
 * -> { '<source>:<fms_id>': { offer: [tool types], tools: [...] } }.
 */
export async function lookup(rows) {
	const keys = rows.filter((r) => FMS_SOURCES.includes(r.source) && r.fms_id);
	const docs = keys.length
		? await db().collection('fms_tools').find({ $or: keys.map((r) => ({ source: r.source, fms_id: String(r.fms_id) })) }).toArray()
		: [];
	const orders = await ordersByTool(docs.map((d) => d._id));
	const out = {};
	for (const r of keys) {
		const k = `${r.source}:${r.fms_id}`;
		const offer = toolsForSegment(r.segment);
		const mine = docs.filter((d) => d.source === r.source && d.fms_id === String(r.fms_id));
		out[k] = {
			offer: offer.map((t) => ({ tool_type: t, label: TOOL_LABELS[t] })),
			tools: mine.map((d) => toolView(d, orders.get(String(d._id)) ?? [])),
		};
	}
	return out;
}

/** Prepress sets a tool of a job to NA, Old or Required (from the FMS). */
export async function setTool(body) {
	if (!FMS_SOURCES.includes(body.source)) throw new ApiError(422, 'source: KOL_SQL, AMD_SQL or MONGO_UNORDERED');
	if (!body.fms_id) throw new ApiError(422, 'fms_id: required');
	if (!SET_STATUSES.includes(body.status)) {
		throw new ApiError(422, 'Ordered and Received come from the Die Block portal; the FMS sets NA, Old or Required');
	}
	if (!toolsForSegment(body.job?.segment).includes(body.tool_type)) {
		throw new ApiError(422, `${TOOL_LABELS[body.tool_type] ?? body.tool_type} is not a tool for this job's segment`);
	}
	const col = db().collection('fms_tools');
	const fmsId = String(body.fms_id);
	const old = await col.findOne({ source: body.source, fms_id: fmsId, tool_type: body.tool_type });
	if (old && body.status !== 'required') {
		const live = (await ordersByTool([old._id])).get(String(old._id))?.filter((o) => !o.cancelled) ?? [];
		if (live.length) throw new ApiError(409, `A PO is already made for this tool (${live.map((o) => o.order_code).join(', ')}); cancel it in the Die Block portal first`);
	}
	const j = body.job || {};
	// a job with no job card yet comes from the worklist with its sales order number (SL06969_26_27),
	// or, not even in the ERP yet, the artwork portal's unordered number (UN-004300)
	const isSo = (v) => /^\s*(SL|UN-)/i.test(String(v || ''));
	const jobNo = j.job_no && !isSo(j.job_no) ? j.job_no : null;
	const soNo = j.so_no || (isSo(j.job_no) ? j.job_no : null);
	const now = utcnow();
	const set = {
		status: body.status, plant: plantOf(body.source, j.site), job_no: jobNo, so_no: soNo ? String(soNo).trim().toUpperCase() : null, client: j.client || null, mis: j.mis || null,
		job_name: j.job_name || null, segment: j.segment || null, executive: j.executive || null, plan_date: j.plan_date || null,
		remarks: j.remarks || null, ledgerid: body.ledgerid ? Number(body.ledgerid) : old?.ledgerid ?? null,
		username: body.username || old?.username || null, updated_at: now,
	};
	await col.updateOne(
		{ source: body.source, fms_id: fmsId, tool_type: body.tool_type },
		{ $set: set, $setOnInsert: { created_at: now } },
		{ upsert: true },
	);
	const t = await col.findOne({ source: body.source, fms_id: fmsId, tool_type: body.tool_type });
	const sync = await syncJob(body.source, fmsId);
	return { tool: toolView(t, (await ordersByTool([t._id])).get(String(t._id)) ?? []), sync };
}

export async function toolById(id) {
	return db().collection('fms_tools').findOne({ _id: id });
}

// ---------------------------------------------------------------- the worklist's two columns

let writer = null;
/** Tests replace the worklist writer; the default is the FMS's own update (routes-prepress-pending.js). */
export function setFmsWriter(fn) {
	writer = fn;
}
async function write(args) {
	if (!writer) writer = (await import('../routes-prepress-pending.js')).writeToolingStatus;
	return writer(args);
}

/**
 * Work out the job's Die and Block columns from its tools and write the ones
 * that changed. Never throws: a failed write is kept in fms_sync.error and
 * tried again on the next change.
 */
export async function syncJob(source, fmsId) {
	const tools = await db().collection('fms_tools').find({ source, fms_id: String(fmsId) }).toArray();
	const orders = await ordersByTool(tools.map((t) => t._id));
	const want = { die: [], block: [] };
	for (const t of tools) want[columnOf(t.tool_type)].push(toolStatus(t, orders.get(String(t._id)) ?? []));
	const key = `${source}:${fmsId}`;
	const syncCol = db().collection('fms_sync');
	const last = (await syncCol.findOne({ _id: key })) || {};
	const who = tools.find((t) => t.ledgerid) || tools[0] || {};
	const out = { die: last.die ?? null, block: last.block ?? null, error: null };
	for (const column of ['die', 'block']) {
		const status = columnStatus(want[column]);
		if (!status || (status === last[column] && !last.error)) continue;
		try {
			await write({ source, id: fmsId, ledgerid: who.ledgerid, username: who.username, column, status });
			out[column] = status;
		} catch (e) {
			out.error = `${column}: ${e.message}`;
		}
	}
	await syncCol.updateOne({ _id: key }, { $set: { die: out.die, block: out.block, error: out.error, at: utcnow() } }, { upsert: true });
	return out;
}

/** After an order from the FMS is saved, received, billed, cancelled or deleted. */
export async function syncOrder(o) {
	if (!o?.fms_tool_id) return null;
	const t = await toolById(o.fms_tool_id);
	return t ? syncJob(t.source, t.fms_id) : null;
}

/**
 * The Prepress FMS's tooling: the tools each job on the artwork worklist needs.
 *
 * Prepress picks, per job, which tools it needs (by the job's segment, see
 * toolsForSegment) and sets each to NA, Old (use the existing tool) or
 * Required. A Required tool gets a "Create PO" link to the portal's order form;
 * the order saved from it carries fms_tool_id. One PO can serve several jobs:
 * every job number typed in the order's Job number box whose tool of this type
 * the FMS marks Required (same plant, not on another live PO) is kept in
 * fms_more_tool_ids; see matchJobs.
 * From then on the tool's status comes from its POs only: Ordered, then
 * Received once every PO is received (by hand or by a passed bill). Ordered
 * and Received are never set from the FMS.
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

import { ObjectId } from 'mongodb';
import { db, utcnow } from './db.js';
import { ApiError } from './errors.js';
import { TOOL_LABELS } from './config.js';
import { jobCodesOf, jobKeys, parseJobCode } from './erp.js';

export const FMS_SOURCES = ['KOL_SQL', 'AMD_SQL', 'MONGO_UNORDERED'];
export const PACKAGING_TOOLS = ['die', 'emboss_block', 'foil_block', 'film', 'neg_film', 'ep', 'foil_work'];
export const COMMERCIAL_TOOLS = ['com_die', 'com_emboss', 'com_foil', 'film', 'neg_film', 'ep', 'foil_work'];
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

/** The FMS tools an order is for: the one its Create PO came from, and the jobs of its Job number box. */
export function toolIdsOf(o) {
	return [o?.fms_tool_id, ...(o?.fms_more_tool_ids || [])].filter(Boolean);
}

async function ordersByTool(toolIds) {
	if (!toolIds.length) return new Map();
	const wanted = new Set(toolIds.map(String));
	const rows = await db().collection('orders')
		.find({ $or: [{ fms_tool_id: { $in: toolIds } }, { fms_more_tool_ids: { $in: toolIds } }] },
			{ projection: { fms_tool_id: 1, fms_more_tool_ids: 1, order_code: 1, cancelled: 1, received: 1, billing_status: 1, order_date: 1, po_group: 1 } })
		.sort({ created_at: 1 }).toArray();
	const out = new Map();
	for (const o of rows) {
		for (const id of new Set(toolIdsOf(o).map(String))) {
			if (!wanted.has(id)) continue;
			if (!out.has(id)) out.set(id, []);
			out.get(id).push(o);
		}
	}
	return out;
}

const samePlant = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** How a job is named in messages: its job number, else its sales order. */
export function jobLabel(t) {
	return t.job_no ? `Job ${t.job_no}` : t.so_no ? `${/^UN-/i.test(t.so_no) ? 'Unordered job' : 'Sales order'} ${t.so_no}` : 'A job with no number';
}

/** Another PO than this order's: not the order itself, nor a tool on the same shared PO. */
const onOtherPo = (o, order) => !order || (String(o._id) !== String(order._id) && !(order.po_group && String(o.po_group?.id) === String(order.po_group.id)));

function pickView(t, live, order) {
	const others = live.filter((o) => onOtherPo(o, order));
	return {
		id: String(t._id), tool_type: t.tool_type, label: TOOL_LABELS[t.tool_type], plant: t.plant,
		job_no: t.job_no ?? null, so_no: t.so_no ?? null, client: t.client ?? null, job_name: t.job_name ?? null, mis: t.mis ?? null,
		plan_date: t.plan_date ?? null, executive: t.executive ?? null, set: t.status,
		on_this_po: !!order && toolIdsOf(order).some((id) => String(id) === String(t._id)),
		from_create_po: !!order?.fms_tool_id && String(order.fms_tool_id) === String(t._id),
		other_pos: others.map((o) => o.order_code),
	};
}

/**
 * The order form's list of FMS jobs: every job of the plant whose tool of this
 * type is Required, and the jobs already on the order. Jobs on another live PO
 * come with that PO (other_pos), so the form can say so; jobs whose tool has
 * already been received are left out.
 */
export async function jobsForOrder({ toolType, plant, order }) {
	const mine = order ? toolIdsOf(order) : [];
	const or = [{ _id: { $in: mine } }];
	if (toolType) or.push({ tool_type: toolType, status: 'required' });
	const tools = (await db().collection('fms_tools').find({ $or: or }).sort({ plan_date: 1, updated_at: -1 }).limit(2000).toArray())
		.filter((t) => mine.some((id) => String(id) === String(t._id)) || !plant || samePlant(t.plant, plant));
	const orders = await ordersByTool(tools.map((t) => t._id));
	const out = [];
	for (const t of tools) {
		const live = (orders.get(String(t._id)) ?? []).filter((o) => !o.cancelled);
		const v = pickView(t, live, order);
		if (!v.on_this_po && toolStatus(t, live) === 'received') continue;
		out.push(v);
	}
	return out;
}

const escapeRx = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The Prepress FMS jobs behind job numbers typed on an order: for each number,
 * the FMS tools of this type and plant on that job that are Required (or
 * already on this order). A number without its year ('1234-1', 'J01234')
 * matches a job of the order date's financial year or the one before. Each
 * tool comes with the other live POs it is on (other_pos): such a job keeps
 * its own PO. -> [{ code, tools: [{ id, job_no, job_name, client, from_create_po, other_pos }] }]
 */
export async function matchJobs({ toolType, plant, date, codes, order = null }) {
	const parsed = codes.map((code) => ({ code, p: parseJobCode(code) }));
	const nos = [...new Set(parsed.filter((x) => x.p).map((x) => x.p.no))];
	if (!toolType || !nos.length) return codes.map((code) => ({ code, tools: [] }));
	const mine = order ? toolIdsOf(order) : [];
	const rx = new RegExp(`^\\s*J?0*(${nos.map((n) => escapeRx(n)).join('|')})([_/]\\d{2}[_-]\\d{2})?\\s*$`, 'i');
	const tools = (await db().collection('fms_tools')
		.find({ tool_type: toolType, job_no: rx, $or: [{ status: 'required' }, { _id: { $in: mine } }] }).toArray())
		.filter((t) => mine.some((id) => String(id) === String(t._id)) || !plant || samePlant(t.plant, plant));
	const orders = await ordersByTool(tools.map((t) => t._id));
	const day = date || utcnow().toISOString().slice(0, 10);
	return parsed.map(({ code, p }) => {
		if (!p) return { code, tools: [] };
		const keys = new Set(jobKeys(p, day));
		const hits = tools.filter((t) => {
			const q = parseJobCode(t.job_no);
			return q && q.no === p.no && (!q.fyear || keys.has(`${q.no}|${q.fyear}`));
		});
		return {
			code,
			tools: hits.map((t) => ({
				id: String(t._id), job_no: t.job_no, job_name: t.job_name ?? null, client: t.client ?? null,
				from_create_po: !!order?.fms_tool_id && String(order.fms_tool_id) === String(t._id),
				other_pos: (orders.get(String(t._id)) ?? []).filter((o) => !o.cancelled && onOtherPo(o, order)).map((o) => o.order_code),
			})),
		};
	});
}

/**
 * The FMS jobs a PO is for besides its Create PO (fms_more_tool_ids): the
 * matching jobs of every number in its Job number box that are on no other
 * live PO. body: the order as saved (tool_type, plant, order_date, job_code,
 * more_job_codes, fms_tool_id); current: the order being edited.
 */
export async function moreToolsFor(body, current = null) {
	const primary = current?.fms_tool_id ?? body.fms_tool_id ?? null;
	const order = current ? { _id: current._id, fms_tool_id: primary, fms_more_tool_ids: current.fms_more_tool_ids, po_group: current.po_group } : null;
	const found = await matchJobs({ toolType: body.tool_type, plant: body.plant, date: body.order_date, codes: jobCodesOf(body), order });
	const ids = [];
	for (const t of found.flatMap((x) => x.tools)) {
		if (t.other_pos.length || (primary && t.id === String(primary)) || ids.some((x) => String(x) === t.id)) continue;
		ids.push(new ObjectId(t.id));
	}
	return ids;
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

/**
 * After an order from the FMS is saved, received, billed, cancelled or deleted:
 * every job it is for. Edited: pass the order before and after, so a job taken
 * off the PO goes back to Required. -> the last job's sync (null: no FMS job).
 */
export async function syncOrder(...orders) {
	const ids = [...new Map(orders.flatMap(toolIdsOf).map((id) => [String(id), id])).values()];
	if (!ids.length) return null;
	const tools = await db().collection('fms_tools').find({ _id: { $in: ids } }, { projection: { source: 1, fms_id: 1 } }).toArray();
	const jobs = new Map(tools.map((t) => [`${t.source}:${t.fms_id}`, t]));
	let out = null;
	for (const t of jobs.values()) out = await syncJob(t.source, t.fms_id);
	return out;
}

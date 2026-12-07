/** Write a parsed register into MongoDB. Running it again with the same file updates, never duplicates. */

import { financialYear, daysBetween, CODE_PREFIX } from './parse.js';
import { roundHalfUp } from '../money.js';
import { utcnow } from '../db.js';
import { ApiError } from '../errors.js';

const OPEN_DAYS = 30; // unbilled orders newer than this stay open for bill mapping

/** The order type of an old bill's line, from its order code ('C-DIE-12' -> com_die). */
const PREFIXES = Object.entries(CODE_PREFIX).sort((a, b) => b[1].length - a[1].length);
export function lineType(line) {
	if (line.tool_type) return line.tool_type;
	const code = String(line.order_code || '');
	return PREFIXES.find(([, p]) => code.startsWith(`${p}-`))?.[0] ?? null;
}

export const norm = (x) => String(x ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function splitCombined(raw) {
	const parts = raw.split(/&|\bAND\b/i).map((p) => p.trim()).filter(Boolean);
	return parts.length ? parts : [raw];
}

/** Python's str.title(): 'ZETA DIE WORKS' -> 'Zeta Die Works'. */
export const titleCase = (x) => x.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (m, a, b) => a + b.toUpperCase());

export function matchVendor(raw, vendors) {
	const key = norm(raw);
	if (!key) return null;
	return vendors.find((v) => key === norm(v.name) || (v.aliases || []).some((a) => norm(a) === key)) || null;
}

/** [matched vendor, proposal]: a vendor id, 'new' for an unknown name, 'none' for N/A or a number. */
export function proposedChoice(raw, vendors) {
	const v = matchVendor(raw, vendors) || matchVendor(splitCombined(raw)[0], vendors);
	if (v) return [v, String(v._id)];
	if (!/[A-Za-z]{2}/.test(raw) || norm(raw) === 'NA') return [null, 'none'];
	return [null, 'new'];
}

/** One row per vendor name found in the register, with the proposed mapping (most used first). */
export function vendorReport(names, vendors) {
	return [...names.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([raw, count]) => {
			const [v, proposal] = proposedChoice(raw, vendors);
			return {
				raw, count,
				combined: splitCombined(raw).length > 1 && matchVendor(raw, vendors) === null,
				vendor_id: v ? String(v._id) : null,
				vendor_name: v ? v.name : null,
				proposed: proposal,
			};
		});
}

async function bulk(coll, ops, batch = 500) {
	for (let i = 0; i < ops.length; i += batch) {
		const chunk = ops.slice(i, i + batch).map(([filter, update, upsert]) => ({ updateOne: { filter, update, upsert } }));
		if (chunk.length) await coll.bulkWrite(chunk, { ordered: false });
	}
}

/** vendorMap: register vendor name -> vendor id | 'new' | 'none'. */
export async function runImport(d, parsed, vendorMap, today, user) {
	const vendors = await d.collection('vendors').find().toArray();
	const byId = new Map(vendors.map((v) => [String(v._id), v]));

	// 1. vendors: create the ones the admin chose to create
	const resolved = new Map();
	let created = 0;
	for (const raw of parsed.vendorNames.keys()) {
		let choice = vendorMap[raw];
		if (choice === undefined || choice === null) choice = proposedChoice(raw, vendors)[1];
		if (choice === 'none') {
			resolved.set(raw, null);
		} else if (choice === 'new') {
			const name = matchVendor(raw, vendors) === null ? titleCase(splitCombined(raw)[0].trim()) : raw;
			const existing = matchVendor(name, vendors);
			if (existing) {
				resolved.set(raw, existing._id);
				continue;
			}
			const doc = {
				name, aliases: raw !== name ? [raw] : [], address: '', gstin: '', state: '', email: '', tool_types: [], active: true,
				created_at: utcnow(), created_by: user._id, source: 'initialise',
			};
			doc._id = (await d.collection('vendors').insertOne(doc)).insertedId;
			vendors.push(doc);
			byId.set(String(doc._id), doc);
			resolved.set(raw, doc._id);
			created += 1;
		} else {
			const v = byId.get(String(choice));
			if (!v) throw new ApiError(422, `vendor id ${choice} for '${raw}' not found`);
			resolved.set(raw, v._id);
			if (!(v.aliases || []).some((a) => norm(a) === norm(raw)) && norm(raw) !== norm(v.name)) {
				await d.collection('vendors').updateOne({ _id: v._id }, { $addToSet: { aliases: raw } });
			}
		}
	}

	// tool types each vendor supplies, learned from the register
	const supplies = new Map();
	for (const o of parsed.orders) {
		const vid = o.vendor_raw ? resolved.get(o.vendor_raw) : null;
		if (!vid) continue;
		const k = String(vid);
		if (!supplies.has(k)) supplies.set(k, { vid, types: new Set() });
		supplies.get(k).types.add(o.tool_type);
	}
	for (const { vid, types } of supplies.values()) {
		await d.collection('vendors').updateOne({ _id: vid }, { $addToSet: { tool_types: { $each: [...types].sort() } } });
	}

	// 2. legacy invoices, grouped on vendor + invoice number + financial year (written first so
	//    each order is written once, already linked to its invoice)
	const portalCodes = new Set((await d.collection('orders').find({ legacy: { $ne: true } }, { projection: { order_code: 1 } }).toArray()).map((x) => x.order_code));
	const rowsIn = parsed.orders.filter((o) => !portalCodes.has(o.order_code));
	const skipped = parsed.orders.length - rowsIn.length;
	const now = utcnow();
	const vendorOf = (o) => (o.vendor_raw ? resolved.get(o.vendor_raw) ?? null : null);
	const invKey = (o) => `${vendorOf(o) === null ? 'None' : String(vendorOf(o))}|${norm(o.inv_no)}|${financialYear(o.inv_date || o.order_date)}`;

	const groups = new Map();
	for (const o of rowsIn) {
		if (!o.inv_no) continue;
		const k = invKey(o);
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(o);
	}
	// a vendor's bill may be in two registers: keep the lines the other registers gave it
	const kinds = new Set(Object.keys(parsed.tabs));
	const before = new Map((await d.collection('invoices').find({ legacy_key: { $in: [...groups.keys()] } }, { projection: { legacy_key: 1, lines: 1 } }).toArray())
		.map((x) => [x.legacy_key, x]));
	const invLines = new Map();
	const invOps = [];
	for (const [legacyKey, rows] of groups) {
		const first = rows[0];
		const kept = (before.get(legacyKey)?.lines || []).filter((ln) => !kinds.has(lineType(ln)));
		const lines = [
			...kept,
			...rows.map((o) => ({
				order_id: null, order_code: o.order_code, tool_type: o.tool_type, description: o.description, items: [], line_total: o.inv_val, tentative: null, variance_pct: null,
			})),
		];
		invLines.set(legacyKey, lines);
		const doc = {
			vendor_id: vendorOf(first),
			invoice_no: first.inv_no,
			invoice_date: first.inv_date,
			fy: financialYear(first.inv_date || first.order_date),
			lines,
			header_charges: [],
			taxable_value: roundHalfUp(lines.reduce((t, ln) => t + (ln.line_total || 0), 0), 2),
			tax: null, round_off: null, total: null, checks: [], status: 'passed', legacy: true, legacy_key: legacyKey, imported_at: now,
		};
		invOps.push([{ legacy_key: legacyKey }, { $set: doc }, true]);
	}
	await bulk(d.collection('invoices'), invOps);
	const invIds = new Map((await d.collection('invoices').find({ legacy: true }, { projection: { legacy_key: 1 } }).toArray()).map((x) => [x.legacy_key, x._id]));

	// 3. orders
	const ops = [];
	const counts = { billed: 0, unbilled: 0, closed_legacy: 0 };
	for (const o of rowsIn) {
		let billing;
		if (o.inv_no) billing = 'billed';
		else if (o.order_date && daysBetween(o.order_date, today) <= OPEN_DAYS) billing = 'unbilled';
		else billing = 'closed_legacy';
		counts[billing] += 1;
		const doc = orderDoc(o, vendorOf(o), billing);
		doc.invoice_id = o.inv_no ? invIds.get(invKey(o)) ?? null : null;
		ops.push([{ order_code: o.order_code }, { $set: { ...doc, imported_at: now }, $setOnInsert: { created_at: now, created_by: user._id } }, true]);
	}
	await bulk(d.collection('orders'), ops);

	const ids = new Map((await d.collection('orders').find({ legacy: true }, { projection: { order_code: 1 } }).toArray()).map((x) => [x.order_code, x._id]));
	const lineOps = [...invLines].map(([legacyKey, lines]) => [
		{ _id: invIds.get(legacyKey) },
		{ $set: Object.fromEntries(lines.map((ln, i) => [`lines.${i}.order_id`, ids.get(ln.order_code) ?? ln.order_id ?? null])) },
		false,
	]);
	await bulk(d.collection('invoices'), lineOps);

	// 4. counters: highest number found plus one (never moved backwards); foil job work POs
	//    start again each financial year, so they keep a counter per year
	const nextNumbers = {};
	for (const [toolType, rep] of Object.entries(parsed.tabs)) {
		if (rep.max_by_fy) {
			for (const [fy, max] of Object.entries(rep.max_by_fy)) {
				const id = `${toolType}:${fy}`;
				const cur = await d.collection('counters').findOne({ _id: id });
				const nxt = Math.max(max + 1, cur ? Number(cur.next_value) : 1);
				await d.collection('counters').updateOne({ _id: id }, { $set: { next_value: nxt } }, { upsert: true });
				nextNumbers[id] = nxt;
			}
			continue;
		}
		const cur = await d.collection('counters').findOne({ _id: toolType });
		const nxt = Math.max(rep.next_number, cur ? Number(cur.next_value) : 1);
		await d.collection('counters').updateOne({ _id: toolType }, { $set: { next_value: nxt } }, { upsert: true });
		nextNumbers[toolType] = nxt;
	}

	return {
		orders: ops.length, skipped_portal_orders: skipped, billed: counts.billed, open_unbilled: counts.unbilled,
		closed_legacy: counts.closed_legacy, invoices: invOps.length, vendors_created: created, next_numbers: nextNumbers,
	};
}

function orderDoc(o, vendorId, billing) {
	return {
		tool_type: o.tool_type, tool_no: o.tool_no, repeat_no: o.repeat_no, dup_no: o.dup_no, order_code: o.order_code,
		plant: 'kolkata', order_date: o.order_date, vendor_id: vendorId, vendor_raw: o.vendor_raw, description: o.description,
		mis_numbers: o.mis_numbers, job_code: o.job_code, client: null, product: null,
		ups: o.ups, ups_text: o.ups_text, ups_mixed: o.ups_mixed, dimension_mm: o.dimension_mm, dimension_text: o.dimension_text,
		spec: o.spec, files: { main_pdf: null, extra: [], po_versions: [] }, measurement: null,
		estimate: { available: false, lines: [], total: null },
		plan_date: o.plan_date, received: o.received, received_date: o.received_date,
		billing_status: billing, invoice_id: null, invoice_line_value: o.inv_no ? o.inv_val : null,
		legacy_invoice: o.inv_no ? { no: o.inv_no, date: o.inv_date, value: o.inv_val } : null,
		cancelled: false, cancel_reason: null, legacy: true, legacy_data: o.legacy_data, number_text: o.number_text,
		...(o.extra || {}), // foil job work: client, PO number and year, the agreed amount
	};
}

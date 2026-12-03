/**
 * Reading a supplier's bill with Claude, and matching its lines (Manu, 3 Dec 2026).
 *
 *   1. readBill: the bill's pages (PDF or photos) → supplier, bill no. and
 *      date, item lines, charges, taxes, total, exactly as printed.
 *   2. matchLines: each line against the supplier's pending PO lines first,
 *      then the plant's machines, with how sure the model is (0–100).
 *   3. decideMatches (no model): a match is applied only at 95 or more AND
 *      when the checks agree: the PO line is one of the candidates offered,
 *      it still has quantity pending, the machine is in the plant. Anything
 *      else stays a suggestion for the admin. A rate above the PO's, or more
 *      than is pending, is flagged.
 *
 * The model decides nothing on its own: its "95" is one of two conditions.
 */

import { askJson, mediaBlock, MODELS, envModel } from '../../lib/claude.js';

export const SURE = 95;

const model = () => envModel(['MAINT_BILL_MODEL'], MODELS.strong);

/*
  The API compiles at most 16 nullable (union-typed) fields per schema, and
  a bill has more, so nothing here is nullable: "" and 0 stand for "not
  printed" and are read back that way.
*/
const str = { type: 'string' };
const num = { type: 'number' };

const BILL_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['isBill', 'supplier', 'buyerGstin', 'billNo', 'billDate', 'currency', 'poRefs', 'lines',
		'discount', 'packing', 'freight', 'otherCharges', 'cgst', 'sgst', 'igst', 'roundOff', 'total', 'notes'],
	properties: {
		isBill: { type: 'boolean' },
		supplier: {
			type: 'object',
			additionalProperties: false,
			required: ['name', 'gstin', 'address', 'city', 'state', 'pin'],
			properties: { name: str, gstin: str, address: str, city: str, state: str, pin: str },
		},
		buyerGstin: str,
		billNo: str,
		billDate: str,
		currency: str,
		poRefs: { type: 'array', items: { type: 'string' } },
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['description', 'hsn', 'qty', 'unit', 'rate', 'discPct', 'amount', 'gstRate', 'machineHint'],
				properties: { description: { type: 'string' }, hsn: str, qty: num, unit: str, rate: num, discPct: num, amount: num, gstRate: num, machineHint: str },
			},
		},
		discount: num, packing: num, freight: num, otherCharges: num,
		cgst: num, sgst: num, igst: num, roundOff: num, total: num,
		notes: str,
	},
};

const READ_SYSTEM = `You read supplier bills (tax invoices) sent to CDC Printers Pvt. Ltd., a printing company with plants in Panchla / Kolkata (West Bengal) and Ahmedabad (Gujarat). The bills are for machine spare parts, repairs, electrical and electronic items, chemicals, courier and engineers' service visits.

Copy what is printed; do not work anything out or correct it.
- isBill: false if the pages are not a bill or invoice (a quotation, a delivery challan, a PO, a photo of something else).
- supplier: the seller who issued the bill, not CDC. buyerGstin: CDC's GSTIN as printed on the bill (starts 19 for West Bengal, 24 for Gujarat).
- billNo: the invoice number exactly as printed. billDate: as YYYY-MM-DD; Indian bills write dates day first (05/12/2026 is 5 December 2026).
- currency: INR unless the bill is in another currency (USD, EUR...).
- poRefs: every purchase order number printed on the bill (CDC's look like PO/CDC-K/298/26-27), as printed.
- lines: one per item or service row of the bill's item table, in order. description: the item text in full, with any part number. qty, rate, amount: numbers without commas or currency signs; rate is the rate before discount, amount is the row's value after its discount and before GST. discPct: the row's discount % (a "Disc %" column, "less 10%"); if the row gives a discount amount instead, the % it is of qty × rate; 0 if none. gstRate: the row's total GST % (18 for 9% CGST + 9% SGST) if printed.
- A discount on the whole bill (not on one row) goes in discount, as an amount.
- Freight, courier, packing and forwarding, discount and round-off go in their own fields, not in lines, even when printed as rows of the item table. Charges that fit none of these go in otherCharges.
- cgst, sgst, igst: the tax amounts. total: the grand total payable.
- machineHint: a machine named for that row or for the whole bill (make, model, serial, "for Heidelberg CD 102"), else "".
- Anything not printed or not readable: "" for text, 0 for numbers. notes: anything a person checking the bill should know (a page missing, a figure unreadable, totals that do not add up), else "".`;

/** The bill's pages, read. `files`: [{ buffer, type }] or [{ url, type }] (a signed storage link). */
export async function readBill(files) {
	const blocks = [];
	for (const f of files) blocks.push(await mediaBlock(f.buffer || f.url, f.type));
	blocks.push({ type: 'text', text: files.length > 1 ? `These ${files.length} files are the pages of one bill. Read the bill.` : 'Read this bill.' });
	const { data, model: used } = await askJson({
		model: model(), system: READ_SYSTEM, content: blocks, schema: BILL_SCHEMA,
		maxTokens: 32000, effort: 'high', feature: 'maintenance-bill-read',
	});
	return { bill: data, model: used };
}

const MATCH_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['matches'],
	properties: {
		matches: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['line', 'poNo', 'poLine', 'assetId', 'confidence', 'reason'],
				properties: {
					line: { type: 'integer' }, poNo: str, poLine: { type: 'integer' }, assetId: str,
					confidence: { type: 'number' }, reason: { type: 'string' },
				},
			},
		},
	},
};

const MATCH_SYSTEM = `You match the lines of a supplier's bill to what CDC Printers ordered, for its maintenance department.

For each bill line give either the purchase order line it bills (poNo and poLine), or, when no PO line is for it, the machine it is for (assetId), or neither.
- Try the PO lines first. A PO line matches when it is the same item or service: the same part (part numbers agree when both show one), the same job. Wording differs between a PO and a bill; quantities may be part of what was ordered; rates should be close.
- Use a machine only when no PO line fits, and only when the line or the bill names it or it can only be for one machine (the make and model on the line or bill, a part that fits only one machine listed).
- A machine named on the bill (printed or handwritten, misspelt or short: "Royabi" for Ryobi, "Heidelberg 2 col" for a 2-colour Heidelberg) that fits exactly one machine in the list is a sure match: 95 or more. A part or service for something mounted on that machine (its compressor, motor, roller) still goes to that machine, unless the list has that unit as a machine of its own. When the name fits two or more machines (several folders, two Ryobis), or none, it is not sure: give your best guess below 95, or nothing.
- Generic parts (a contactor, a sensor, a motor) with no machine named are not sure for any machine: leave them for a person.
- A PO line listed with no machine (machine: null) needs one: when you give such a PO line, also give its machine (assetId) if the bill line or the bill names it and you are sure which one it is; otherwise assetId "" and a person picks it. A PO line "for stock" needs none. This machine is extra: it does not change the confidence of the PO line match.
- Never invent a PO, line or machine: use only the ones listed. One PO line can take several bill lines only if the quantities allow it.
- Fields not used: poNo "", poLine 0, assetId "".
- confidence: 0 to 100, how likely the PO line (or, without one, the machine) you chose is the right one. 95 or more only when you are sure: a person checking it would agree without hesitation. When unsure, give your best guess with a lower confidence; when there is nothing to go on, return empty fields with confidence 0.
- reason: a short sentence a person can check (which words, part number or machine name matched).`;

/**
 * The model's matches. `lines`: the bill's lines; `poLines`: candidate PO lines
 * [{ poNo, line, description, qtyPending, unit, rate, machine }]; `machines`:
 * [{ assetId, name, make, model, type, department }].
 */
export async function matchLines({ supplierName, billPoRefs, lines, poLines, machines }) {
	const payload = {
		supplier: supplierName,
		poNumbersPrintedOnBill: billPoRefs,
		billLines: lines.map((l, i) => ({ line: i + 1, description: l.description, qty: l.qty, unit: l.unit, rate: netRate(l), machineHint: l.machineHint || null })),
		pendingPoLines: poLines,
		machines,
	};
	const { data, model: used } = await askJson({
		model: model(), system: MATCH_SYSTEM, schema: MATCH_SCHEMA,
		content: `Match these bill lines.\n\n${JSON.stringify(payload)}`,
		maxTokens: 16000, effort: 'high', feature: 'maintenance-bill-match',
	});
	return { matches: data.matches || [], model: used };
}

const near = (a, b) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.005);

/** A line's rate after its discount: what is compared with the PO's rate. */
export function netRate(l) {
	return Math.round((Number(l.rate) || 0) * (1 - (Number(l.discPct) || 0) / 100) * 10000) / 10000;
}

/** qty × rate less the line's discount, to the paisa. */
export function lineNet(l) {
	return Math.round((Number(l.qty) || 0) * (Number(l.rate) || 0) * (1 - (Number(l.discPct) || 0) / 100) * 100) / 100;
}

/**
 * Turns the model's answers into each line's mapping (no model here).
 *
 * `candidates`: Map of "poNo#line" → { poNo, line, qtyPending, rate, assetId, machineName, stock };
 * `machineIds`: Map assetId → name, the plant's machines.
 * Returns, per bill line: { kind: 'po' | 'machine' | '', poNo, poLine, assetId,
 * machineName, confidence, reason, by: 'ai', applied, flags }.
 */
export function decideMatches(lines, matches, candidates, machineIds) {
	const byLine = new Map(matches.map((m) => [m.line, m]));
	const usedQty = new Map();
	return lines.map((l, i) => {
		const m = byLine.get(i + 1) || {};
		const confidence = Math.max(0, Math.min(100, Number(m.confidence) || 0));
		const base = { kind: '', poNo: '', poLine: null, assetId: '', machineName: '', confidence, reason: String(m.reason || ''), by: 'ai', applied: false, flags: [] };
		if (m.poNo && m.poLine) {
			const key = `${m.poNo}#${m.poLine}`;
			const c = candidates.get(key);
			if (!c) return { ...base, reason: `${base.reason} (PO line ${key} is not one of this supplier's pending lines)`.trim() };
			// The PO line's own machine; for one with none (old register POs), the model's if it is a machine of the plant.
			const own = c.assetId || '';
			const given = !own && m.assetId && machineIds.has(String(m.assetId).toUpperCase()) ? String(m.assetId).toUpperCase() : '';
			const out = { ...base, kind: 'po', poNo: c.poNo, poLine: c.line, assetId: own || given, machineName: c.machineName || (given ? machineIds.get(given) : '') };
			const qty = Number(l.qty) || 0;
			const left = c.qtyPending - (usedQty.get(key) || 0);
			if (qty > left + 1e-9) out.flags.push(`More than the PO has pending (${left} left)`);
			const rate = netRate(l);
			if (rate > 0 && c.rate > 0 && rate > c.rate && !near(rate, c.rate)) out.flags.push(`Rate ${rate}${Number(l.discPct) ? ` (after ${l.discPct}% discount)` : ''} is above the PO rate ${c.rate}`);
			out.applied = confidence >= SURE && qty <= left + 1e-9;
			if (out.applied) usedQty.set(key, (usedQty.get(key) || 0) + qty);
			return out;
		}
		if (m.assetId) {
			const id = String(m.assetId).toUpperCase();
			if (!machineIds.has(id)) return { ...base, reason: `${base.reason} (${id} is not a machine of this plant)`.trim() };
			return { ...base, kind: 'machine', assetId: id, machineName: machineIds.get(id), applied: confidence >= SURE };
		}
		return base;
	});
}

/** Sum checks on what was read: lines vs the bill's figures. */
export function billChecks(b) {
	const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
	const lineSum = r2((b.lines || []).reduce((s, l) => s + (Number(l.amount) || lineNet(l)), 0));
	const taxable = r2(lineSum - (Number(b.discount) || 0) + (Number(b.packing) || 0) + (Number(b.freight) || 0) + (Number(b.otherCharges) || 0));
	const taxes = r2((Number(b.cgst) || 0) + (Number(b.sgst) || 0) + (Number(b.igst) || 0));
	const worked = r2(taxable + taxes + (Number(b.roundOff) || 0));
	const total = Number(b.total) || 0;
	const lineMaths = (b.lines || []).filter((l) => l.qty && l.rate && l.amount && Math.abs(lineNet(l) - l.amount) > Math.max(1, l.amount * 0.01)).length;
	return {
		lineSum, taxable, taxes, worked,
		totalOk: total > 0 && Math.abs(worked - total) <= 1.5,
		badLines: lineMaths,
	};
}

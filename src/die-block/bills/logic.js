/**
 * Bills: tidy the read data, split plate bills per order, propose the order
 * mapping, run the 13 checks.
 *
 * Pure functions. Money is compared to the paisa, with a Rs 1 allowance where
 * the spec says "off by more than Rs 1".
 */

import { FORMULA_BLOCK, FORMULA_DIE, FORMULA_PLATE, FORMULA_SQ_INCH, NO_RATE_CARD_TYPES } from '../config.js';
import { money } from '../money.js';
import { pyRound } from '../measure/round.js';
import { financialYear, parseFoilPo } from '../initialise/parse.js';

const ONE_RUPEE = 1.0;
export const ESTIMATED = {
	[FORMULA_DIE]: new Set(['rule', 'perforation', 'corner_clips', 'plywood']),
	[FORMULA_BLOCK]: new Set(['block']),
	[FORMULA_PLATE]: new Set(['male', 'female']),
	[FORMULA_SQ_INCH]: new Set(['sq_inch']),
};
export const CHECK_LABELS = {
	no_rate_card: 'Vendor has a rate card',
	line_variance: 'Billed value within tolerance of the tentative value',
	special_item: 'Only items the estimate covers',
	no_estimate: 'Order has a tentative value',
	unmapped_line: 'Every line mapped to an order',
	already_billed: 'Order not already billed',
	order_after_invoice: 'Order dated on or before the invoice',
	duplicate_invoice: 'Invoice number is new for this vendor and year',
	line_arithmetic: 'Line arithmetic',
	rate_mismatch: 'Rates match the rate card',
	invoice_arithmetic: 'Invoice arithmetic',
	header_charge: 'Header charges allowed',
	gst: 'GST rate and split',
};
/** Checks a written reason cannot release. */
export const BLOCKING = new Set(['no_rate_card']);

const escapeRx = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 1234.5 -> "1,234.50" */
const fmt2 = (v) => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** like Python's {:g}: 5.5 -> "5.5", 20.0 -> "20" */
const g = (v) => String(Number(Number(v).toPrecision(6)));
const signed1 = (v) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(1)}`;

/** A number from what was read or typed ("1,234.50", "Rs 900"); null when there is none. */
export function f(v) {
	if (v === null || v === undefined || v === '') return null;
	if (typeof v === 'number') return Number.isFinite(v) ? v : null;
	const s = String(v).replace(/,/g, '').replace(/₹/g, '').trim();
	if (!s || !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
	return Number(s);
}

export const r2 = (v) => (v === null || v === undefined ? null : money(v));

/** The bill's own serial without the financial year: 'A101/26-27' -> '101', 'GF/26-27/412' -> '412'. */
export function invoiceSerial(no) {
	if (!no) return null;
	const s = String(no).replace(/\d{4}\s*-\s*\d{2,4}|\d{2}\s*-\s*\d{2}/g, ' ');
	const groups = s.match(/\d+/g);
	if (groups) return groups[groups.length - 1].replace(/^0+/, '') || '0';
	return String(no).toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
}

export function parseDate(v) {
	if (!v) return null;
	const s = String(v).slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/** '62' after '1261' is 1262: bills shorten the numbers that follow the first. */
const complete = (first, short) => (short.length < first.length ? first.slice(0, first.length - short.length) + short : short);

/** '1201 TO 1203' in a text -> every number of the range. Anything that is not a short upward range is left as it is. */
function expandRanges(text, sep) {
	return text.replace(/(?<![\d./*-])(\d{3,6})\s*TO\s*(\d{2,6})(?![\d.*])/gi, (all, a, b) => {
		const [from, to] = [Number(a), Number(complete(a, b))];
		if (to <= from || to - from > 30) return all;
		return Array.from({ length: to - from + 1 }, (_, i) => String(from + i)).join(sep);
	});
}

/** What the reader returned (or the coordinator typed) -> the invoice fields stored on the document. */
export function normalise(raw) {
	const lines = (raw.lines || []).map((ln) => {
		const items = (ln.items || []).map((it) => {
			const size = it.size_cm;
			return {
				label: String(it.label || '').trim(), qty: f(it.qty), unit: it.unit ?? null, rate: f(it.rate), amount: r2(f(it.amount)),
				size_cm: Array.isArray(size) && size.length >= 2 ? size.slice(0, 2).map(Number) : null,
			};
		});
		let total = r2(f(ln.line_total));
		if (total === null && items.length && items.every((i) => i.amount !== null)) total = r2(items.reduce((s, i) => s + i.amount, 0));
		return {
			description: String(ln.description || '').trim(), items, line_total: total, order_id: ln.order_id ?? null,
			needs_pick: Boolean(ln.needs_pick), options: ln.options || [], split_from: ln.split_from ?? null,
		};
	});
	const tax = raw.tax || {};
	const pick = (k) => (raw[k] !== undefined ? raw[k] : tax[k]);
	return {
		vendor_name_on_bill: raw.vendor_name ?? null,
		vendor_gstin_on_bill: raw.vendor_gstin ?? null,
		vendor_state_on_bill: raw.vendor_state ?? null,
		invoice_no: String(raw.invoice_no || '').trim() || null,
		invoice_date: parseDate(raw.invoice_date),
		po_numbers: [...new Set((raw.po_numbers || []).flatMap((p) => expandRanges(String(p).trim(), '\n').split('\n')))].filter(Boolean),
		lines,
		header_charges: (raw.header_charges || []).map((hc) => ({ label: String(hc.label || '').trim(), amount: r2(f(hc.amount)) })),
		taxable_value: r2(f(raw.taxable_value)),
		tax: { cgst: r2(f(pick('cgst'))) || 0, sgst: r2(f(pick('sgst'))) || 0, igst: r2(f(pick('igst'))) || 0 },
		round_off: r2(f(raw.round_off)) || 0,
		total: r2(f(raw.total)),
	};
}

/**
 * Totals some bills print in a way the checks would misread. -> notes for the coordinator.
 *
 * - "Total amount before tax" printed without the freight or delivery charge,
 *   although the GST is charged on both: the taxable value is the lines plus
 *   the charges (only when the total then adds up).
 * - A round-off the bill does not print (total 2,597.00 for 2,596.94).
 */
export function reconcileTotals(inv) {
	const notes = [];
	const lines = inv.lines.reduce((s, ln) => s + (ln.line_total || 0), 0);
	const charges = inv.header_charges.reduce((s, hc) => s + (hc.amount || 0), 0);
	const tax = (inv.tax?.cgst || 0) + (inv.tax?.sgst || 0) + (inv.tax?.igst || 0);
	const total = inv.total;
	if (charges > 0 && inv.taxable_value !== null && total !== null
		&& Math.abs(lines - inv.taxable_value) <= ONE_RUPEE && Math.abs(lines + charges - inv.taxable_value) > ONE_RUPEE
		&& Math.abs(lines + charges + tax + (inv.round_off || 0) - total) <= ONE_RUPEE) {
		const was = inv.taxable_value;
		inv.taxable_value = money(lines + charges);
		notes.push(`The bill's amount before tax (${fmt2(was)}) leaves out ${inv.header_charges.map((hc) => hc.label).join(', ')}, but the tax is charged on it too: taxable value set to ${fmt2(inv.taxable_value)}.`);
	}
	if (!inv.round_off && inv.taxable_value !== null && total !== null) {
		const gap = money(total - inv.taxable_value - tax);
		if (Math.abs(gap) >= 0.01 && Math.abs(gap) < ONE_RUPEE) {
			inv.round_off = gap;
			notes.push(`The bill does not print its round-off: set to ${gap > 0 ? '+' : ''}${fmt2(gap)} so the total adds up.`);
		}
	}
	return notes;
}

// ---------- item classification ----------

/** Rate-card item code for a billed sub-item, from the card's aliases (whole-word match). */
export function classify(label, card, nItems) {
	if (!card) return null;
	const text = String(label || '').toLowerCase();
	for (const [code, aliases] of Object.entries(card.item_aliases || {})) {
		for (const a of aliases) {
			if (new RegExp(`(?<![a-z])${escapeRx(a.toLowerCase())}(?![a-z])`).test(text)) return code;
		}
	}
	const est = ESTIMATED[card.formula] || new Set();
	if (nItems === 1 && est.size === 1) return [...est][0]; // one priced row on a single-item formula, e.g. a foil block
	return null;
}

export function cardRate(card, code) {
	const r = card.rates || {};
	const byCode = { rule: 'rule_per_in', perforation: 'perforation_per_in', corner_clips: 'corner_clips_per_die', plywood: 'plywood_per_sqft', block: 'per_sqcm', male: 'male_per_sqcm', female: 'female_per_sqcm', sq_inch: 'per_sq_inch' };
	if (byCode[code] && r[byCode[code]] !== undefined) return Number(r[byCode[code]]);
	for (const s of card.special_items || []) if (String(s.label).toLowerCase() === String(code || '').toLowerCase()) return Number(s.rate);
	return null;
}

// ---------- splitting a plate bill into one line per order ----------

const SIZE_RX = /(\d+)\s*\*\s*(\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)/g;
const PAREN_JOBS_RX = /\(\s*(\d{3,5}(?:-\d)?(?:\s*[/,&]\s*\d{3,5}(?:-\d)?)*)\s*\)/;
/** The same list without brackets: 'JOBS 1234/5678', 'JOB NO: 1234 & 5678', 'JOBS 1234/35'. */
const NAMED_JOBS_RX = /\bJOBS?\b\s*(?:NOS?\b)?[\s.:-]*(\d{3,5}(?:-\d)?(?![\d.*])(?:\s*[/,&]\s*\d{2,5}(?:-\d)?(?![\d.*]))*)/i;

/** The job numbers printed on a plate bill, one per plate size, in the order printed. */
function plateJobs(text, count) {
	const paren = PAREN_JOBS_RX.exec(text);
	if (paren) return paren[1].split(/\s*[/,&]\s*/);
	const named = NAMED_JOBS_RX.exec(expandRanges(text, '/'));
	if (!named) return [];
	const jobs = named[1].split(/\s*[/,&]\s*/);
	// they go to the sizes by position, so only when there is one for each
	return jobs.length === count ? jobs.map((j) => (j.length === 2 ? complete(jobs[0].split('-')[0], j) : j)) : [];
}

/** The PO numbers printed on a plate bill, when there is one for each plate size. */
function platePos(text, inv, count) {
	for (const list of [hints(text).pos.map(stripZeros), (inv.po_numbers || []).map(poNumber)]) {
		const pos = [...new Set(list)];
		if (pos.length === count) return pos;
	}
	return [];
}

/**
 * Some plate makers price the male and female plates as two lines totalled
 * across all the orders on the bill ("1*21.5*15.5/1*21.5*15 CM (job/job)").
 * Split them into one line per order using the plate sizes and job codes
 * printed in the description. -> notes for the coordinator.
 */
export function splitPlateLines(inv, card) {
	if (!card || card.formula !== FORMULA_PLATE || !inv.lines.length) return [];
	if (inv.lines.some((ln) => ln.split_from)) return [];
	const text = inv.lines.map((ln) => ln.description).join(' ');
	const sizes = [...text.matchAll(SIZE_RX)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
	if (!sizes.length) return [];
	const jobs = plateJobs(text, sizes.length);
	const pos = platePos(text, inv, sizes.length);
	const rates = {};
	for (const ln of inv.lines) {
		for (const it of ln.items) {
			let code = classify(it.label || ln.description, card, ln.items.length);
			if (code === null) code = classify(ln.description, card, 1);
			if ((code === 'male' || code === 'female') && it.rate) rates[code] = it.rate;
		}
	}
	if (!(rates.male && rates.female)) return ['Could not split the bill per order: male and female plate rates not both found.'];
	const original = inv.lines.reduce((s, ln) => s + (ln.line_total || 0), 0);
	const newLines = sizes.map(([n, w, hgt], i) => {
		const area = Number((n * w * hgt).toPrecision(12));
		const job = i < jobs.length ? jobs[i] : null;
		return {
			description: `${n} x ${g(w)} x ${g(hgt)} cm${job ? ` (job ${job})` : ''}`,
			items: [
				{ label: 'Male plate', qty: area, unit: 'sq cm', rate: rates.male, amount: money(area * rates.male), size_cm: [w, hgt] },
				{ label: 'Female plate', qty: area, unit: 'sq cm', rate: rates.female, amount: money(area * rates.female), size_cm: [w, hgt] },
			],
			line_total: money(area * (rates.male + rates.female)),
			order_id: null, needs_pick: false, options: [], split_from: text.slice(0, 300), job_hint: job, po_hint: pos[i] ?? null,
		};
	});
	const splitTotal = newLines.reduce((s, x) => s + x.line_total, 0);
	if (Math.abs(splitTotal - original) > ONE_RUPEE) {
		return [`Could not split the bill per order: sizes add up to ${splitTotal.toFixed(2)}, the bill to ${original.toFixed(2)}.`];
	}
	inv.lines = newLines;
	return [newLines.length === 1
		? 'Read as one plate size at the two plate rates.'
		: `Split into ${newLines.length} lines, one per plate size, at the two plate rates.`];
}

// ---------- mapping ----------

/** Order codes on a bill: DIE-12, EMB-3-R1, C-DIE-2562, FILM-6160, NFILM-4-R1, EP-7, FJW-25-26-405. */
const CODE_RX = /(?<![A-Z0-9-])(?:(?:(?:C-)?(?:DIE|EMB|FOIL)|N?FILM|EP)-\d+(?:-R\d+)?|FJW-\d{2}-\d{2}-\d+)(?!\d)/g;

/** A PO with several tools: MPO-12. Its number is not a tool's own number. */
const GROUP_RX = /\bMPO[\s:.-]*0*(\d+)(?!\d)/gi;
const groupsIn = (text) => new Set([...String(text || '').matchAll(GROUP_RX)].map((m) => `MPO-${m[1]}`));

function hints(desc) {
	const up = desc.toUpperCase().replace(GROUP_RX, ' ');
	const noYears = up.replace(/\/\s*(?:\d{2})?\d{2}\s*-\s*\d{2}(?!\d)/g, ' '); // 'PO/405/25-26' -> 'PO/405'
	return {
		groups: groupsIn(desc),
		codes: new Set(up.match(CODE_RX) || []),
		dies: new Set([...up.matchAll(/\bDIE[\s_-]*(?:NO[\s.:-]*)?(\d{1,5})(?!\d)/g)].map((m) => Number(m[1]))),
		pos: [...expandRanges(noYears, '/').matchAll(/PO\s*(?:NOS?)?[\s.:/-]*([\d][\d\s/&,]*)/g)].flatMap((m) => m[1].split(/[\s/&,]+/).filter(Boolean)),
		jobs: new Set([
			...[...up.matchAll(/(?<![\d.])(\d{4})(?:-\d)?(?![\d.])/g)].map((m) => m[1]),
			// commercial: 'J07646', 'JOB NO-7646'
			...[...up.matchAll(/(?<![A-Z0-9])J0*(\d{3,5})(?!\d)/g)].map((m) => m[1]),
			...[...up.matchAll(/JOB\s*NO[\s.:-]*J?0*(\d{3,5})(?!\d)/g)].map((m) => m[1]),
		]),
		mis: new Set([...up.matchAll(/(?<!\d)(\d{5})(?!\d)/g)].map((m) => m[1])),
	};
}

function jobBase(o) {
	const out = new Set();
	const codes = [o.job_code, ...(o.more_job_codes || [])].map((x) => String(x ?? ''));
	for (const s of [...codes, String(o.description || '').slice(0, 12)]) {
		const m = /^\s*(\d{4})(?:-\d)?/.exec(s);
		if (m) out.add(m[1]);
	}
	for (const c of codes) {
		const j = /^\s*(?:J0*|JOB\s*NO[\s.:-]*J?0*)?(\d{3,5})(?:[_/]\d{2}[_-]\d{2})?\s*$/i.exec(c);
		if (j) out.add(j[1]);
	}
	return out;
}

/** A PO number as the order carries it: 'CDC/FOIL-PO/405/25-26' -> '405', '0042' -> '42'. */
const poNumber = (p) => String(parseFoilPo(p)?.no ?? p.replace(/^0+/, ''));

const stripZeros = (p) => p.replace(/^0+/, '');
const intersects = (a, b) => [...a].some((x) => b.has(x));

/** A line's own PO number names this order, and the job number printed with it (if any) is not another job's. */
function samePo(ln, hh, o) {
	if (!ln.po_hint || String(o.tool_no) !== ln.po_hint) return false;
	const own = new Set([...jobBase(o), ...(o.mis_numbers || []).map(String)]);
	return !ln.job_hint || !own.size || intersects(own, new Set([...hh.jobs, ...hh.mis]));
}

/** Fill each line's order_id / options. Never chooses silently between several orders of one number. */
export function proposeMapping(inv, candidates) {
	const headerPos = new Set((inv.po_numbers || []).map(poNumber));
	const headerGroups = groupsIn((inv.po_numbers || []).join(' , '));
	const invDate = inv.invoice_date || '9999-12-31';
	const used = new Set(inv.lines.filter((ln) => ln.order_id).map((ln) => String(ln.order_id)));
	for (const ln of inv.lines) {
		if (ln.order_id) continue;
		const hh = hints(ln.description);
		if (ln.job_hint) hh.jobs.add(String(ln.job_hint).split('-')[0]);
		const linePos = new Set(hh.pos.map(stripZeros));
		const pos = linePos.size ? linePos : headerPos;
		const groups = hh.groups.size ? hh.groups : headerGroups;
		const inGroup = (o) => groups.has(o.po_group?.no);
		const tiers = [
			candidates.filter((o) => hh.codes.has(o.order_code)),
			candidates.filter((o) => linePos.size === 1 && linePos.has(String(o.tool_no))),
			candidates.filter((o) => (o.tool_type === 'die' || o.tool_type === 'com_die') && hh.dies.has(o.tool_no)),
			candidates.filter((o) => intersects(hh.jobs, jobBase(o))),
			candidates.filter((o) => intersects(hh.mis, new Set(o.mis_numbers || []))),
			candidates.filter((o) => inv.lines.length === 1 && headerPos.size === 1 && headerPos.has(String(o.tool_no))),
			candidates.filter((o) => samePo(ln, hh, o)),
			candidates.filter(inGroup), // the shared PO's number: any of its tools
		];
		let found = [];
		let tier = -1;
		for (let i = 0; i < tiers.length; i++) {
			let t = tiers[i];
			if (!t.length) continue;
			if (i >= 3 && (pos.size || groups.size)) {
				// a job or MIS match inside the quoted PO numbers wins
				const inside = t.filter((o) => pos.has(String(o.tool_no)) || inGroup(o));
				t = inside.length ? inside : t;
			}
			found = t;
			tier = i;
			break;
		}
		const unused = found.filter((o) => !used.has(String(o._id)));
		const free = unused.length ? unused : found;
		if (!free.length) continue;
		// a job or MIS match (not the tool's own number) to orders all placed after
		// the bill is a later job of the same product: the coordinator picks by hand
		if (tier >= 3 && !free.some((o) => (o.order_date || '') <= invDate)) continue;
		const ordered = [...free].sort((a, b) => {
			const da = a.order_date || '';
			const db = b.order_date || '';
			return da < db ? -1 : da > db ? 1 : (a.repeat_no || 0) - (b.repeat_no || 0);
		});
		if (free.length === 1) {
			ln.order_id = String(free[0]._id);
		} else {
			const onOrBefore = ordered.filter((o) => (o.order_date || '') <= invDate);
			ln.order_id = String((onOrBefore.length ? onOrBefore : ordered)[0]._id);
			ln.needs_pick = true;
			ln.options = ordered.map((o) => String(o._id));
		}
		used.add(ln.order_id);
	}
}

/** The tool numbers a line prints: what to look its orders up by. */
export function toolNumbersOf(ln) {
	const hh = hints(ln.description);
	const fromCodes = [...hh.codes].map((c) => Number(/-(\d+)(?:-R\d+)?$/.exec(c)[1]));
	return [...new Set([...fromCodes, ...hh.dies, ...hh.pos.map(Number)])].filter((n) => n > 0);
}

/**
 * The orders a line names by the tool's own number (order code, die number or
 * its one PO number). Not by job or MIS number: those also fit older tools of
 * the same product.
 */
export function namedOrders(ln, orders) {
	const hh = hints(ln.description);
	const pos = new Set(hh.pos.map(stripZeros));
	return orders.filter((o) => hh.codes.has(o.order_code)
		|| ((o.tool_type === 'die' || o.tool_type === 'com_die') && hh.dies.has(o.tool_no))
		|| (pos.size === 1 && pos.has(String(o.tool_no))));
}

/** The vendor's other bills with this bill's number, in the same financial year. */
export function sameBills(inv, otherInvoices) {
	const serial = invoiceSerial(inv.invoice_no);
	const fy = inv.invoice_date ? financialYear(inv.invoice_date) : null;
	return otherInvoices.filter((x) => serial && invoiceSerial(x.invoice_no) === serial && x.fy === fy);
}

// ---------- checks ----------

function check(code, passed, message = '', line = null, expected = null, actual = null) {
	return {
		code, label: CHECK_LABELS[code], line, passed, expected, actual, message, blocking: BLOCKING.has(code) && !passed,
		reason: null, reason_by: null, reason_by_name: null, reason_at: null,
	};
}

/** The first two digits of a GSTIN are the state (official GST state codes). */
const GST_STATES = {
	'01': 'jammu and kashmir', '02': 'himachal pradesh', '03': 'punjab', '04': 'chandigarh', '05': 'uttarakhand', '06': 'haryana', '07': 'delhi',
	'08': 'rajasthan', '09': 'uttar pradesh', 10: 'bihar', 11: 'sikkim', 12: 'arunachal pradesh', 13: 'nagaland', 14: 'manipur', 15: 'mizoram',
	16: 'tripura', 17: 'meghalaya', 18: 'assam', 19: 'west bengal', 20: 'jharkhand', 21: 'odisha', 22: 'chhattisgarh', 23: 'madhya pradesh',
	24: 'gujarat', 25: 'daman and diu', 26: 'dadra and nagar haveli and daman and diu', 27: 'maharashtra', 28: 'andhra pradesh', 29: 'karnataka',
	30: 'goa', 31: 'lakshadweep', 32: 'kerala', 33: 'tamil nadu', 34: 'puducherry', 35: 'andaman and nicobar islands', 36: 'telangana',
	37: 'andhra pradesh', 38: 'ladakh', 97: 'other territory',
};

/** The vendor's state, from the GSTIN where its code is known, else from the state written down. */
export function gstState(gstin, state) {
	const code = gstin && /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : null;
	if (code && GST_STATES[code]) return GST_STATES[code];
	const s = String(state || '').trim().toLowerCase();
	if (s) return s;
	return code ? `code ${code}` : null;
}

/**
 * cards: tool type -> rate card in force on the invoice date (null if none).
 * orders: order id -> order. otherInvoices: this vendor's other non-rejected invoices (for duplicates).
 */
export function runChecks(inv, vendor, cards, orders, otherInvoices, settings) {
	const checks = [];
	const tolDefault = Number(settings.tolerance_pct ?? 7) || 7;
	const gstPct = Number(settings.gst_pct ?? 18) || 18;
	const homeName = String(settings.home_state || '').trim();
	const home = homeName.toLowerCase();
	const invDate = inv.invoice_date;
	const orderOf = (ln) => (ln.order_id ? orders[String(ln.order_id)] : undefined);

	// no_rate_card (per tool type on the bill)
	let types = [...new Set(inv.lines.map((ln) => orderOf(ln)?.tool_type).filter(Boolean))].sort();
	if (!types.length) {
		// no line is mapped yet: the vendor's other tool types are not this bill's
		// problem, so only a vendor with no card at all is stopped here
		const all = Object.keys(cards).sort();
		const withCard = all.filter((t) => cards[t]);
		types = withCard.length ? withCard : all;
	}
	for (const t of types.filter((x) => !NO_RATE_CARD_TYPES.has(x))) {
		const ok = cards[t] !== null && cards[t] !== undefined;
		checks.push(check('no_rate_card', ok, ok ? '' : `No rate card for ${t.replace(/_/g, ' ')} from this vendor on ${invDate}. An admin must post one before this bill can be processed.`));
	}

	const seenOrders = new Map();
	inv.lines.forEach((ln, i) => {
		const oid = ln.order_id ? String(ln.order_id) : null;
		const o = oid ? orders[oid] : undefined;
		const cardList = Object.values(cards);
		const card = o ? cards[o.tool_type] ?? null : cardList.length === 1 ? cardList[0] : null;
		const n = ln.items.length;
		const codes = ln.items.map((it) => {
			let code = classify(it.label, card, n);
			if (code === null && n === 1) code = classify(ln.description, card, 1);
			it.code = code;
			return code;
		});

		if (!o) {
			checks.push(check('unmapped_line', false, 'This line is not mapped to an order.', i));
		} else {
			checks.push(check('unmapped_line', true, '', i, null, o.order_code));
			// already_billed
			const otherBill = o.billing_status === 'billed' && String(o.invoice_id || '') !== String(inv._id || '');
			const twice = seenOrders.has(oid);
			let msg = '';
			if (otherBill) msg = `${o.order_code} is already on another bill.`;
			else if (twice) msg = `${o.order_code} is mapped to line ${seenOrders.get(oid) + 1} too.`;
			checks.push(check('already_billed', !(otherBill || twice), msg, i));
			if (!seenOrders.has(oid)) seenOrders.set(oid, i);
			// order_after_invoice
			const od = o.order_date;
			const ok = !(od && invDate && od > invDate);
			checks.push(check('order_after_invoice', ok, ok ? '' : `${o.order_code} was ordered on ${od}, after the invoice date ${invDate}.`, i, `on or before ${invDate}`, od ?? null));
			// no_estimate / line_variance
			const est = o.estimate || {};
			const tentative = est.available ? est.total ?? null : null;
			ln.tentative = tentative;
			if (tentative === null) {
				ln.variance_pct = null;
				checks.push(check('no_estimate', false, o.tool_type === 'ep'
					? `EP has no fixed rate, so the amount of ${o.order_code} cannot be checked. Check it yourself and write a reason.`
					: `${o.order_code} has no tentative value (no size or amount on the order, for example an order from an old register).`, i));
			} else {
				checks.push(check('no_estimate', true, '', i));
				const billed = ln.line_total || 0;
				const variance = tentative ? ((billed - tentative) / tentative) * 100 : 0;
				ln.variance_pct = pyRound(variance, 1);
				const tol = card && card.tolerance_pct !== null && card.tolerance_pct !== undefined ? Number(card.tolerance_pct) : tolDefault;
				const within = billed <= tentative * (1 + tol / 100) + 0.005;
				checks.push(check('line_variance', within, within ? '' : `Billed ${fmt2(billed)} is ${signed1(variance)}% against the tentative ${fmt2(tentative)} (allowed up to +${g(tol)}%).`, i, tentative, billed));
			}
		}

		// special_item
		const estCodes = card ? ESTIMATED[card.formula] || new Set() : new Set();
		const specials = ln.items.filter((it, k) => !estCodes.has(codes[k])).map((it) => it.label || '(no label)');
		if (card) checks.push(check('special_item', !specials.length, specials.length ? `Not covered by the estimate: ${specials.join(', ')}` : '', i));

		// line_arithmetic
		const problems = [];
		for (const it of ln.items) {
			const { qty: q, rate, amount: amt } = it;
			if (q === null || rate === null || amt === null) continue;
			let calc = q * rate;
			if (it.size_cm && Math.abs(calc - amt) > ONE_RUPEE) calc = it.size_cm[0] * it.size_cm[1] * q * rate;
			if (Math.abs(calc - amt) > ONE_RUPEE) problems.push(`${it.label}: ${g(q)} x ${g(rate)} = ${fmt2(calc)}, billed ${fmt2(amt)}`);
		}
		const amounts = ln.items.map((it) => it.amount).filter((a) => a !== null);
		const sumAmounts = amounts.reduce((s, a) => s + a, 0);
		if (ln.line_total !== null && ln.line_total !== undefined && amounts.length && Math.abs(sumAmounts - ln.line_total) > ONE_RUPEE) {
			problems.push(`items add up to ${fmt2(sumAmounts)}, line total ${fmt2(ln.line_total)}`);
		}
		checks.push(check('line_arithmetic', !problems.length, problems.join('; '), i));

		// rate_mismatch
		if (card) {
			const wrong = [];
			ln.items.forEach((it, k) => {
				const c = codes[k];
				if (!c) return;
				const want = cardRate(card, c);
				let got = it.rate;
				if (c === 'corner_clips' && got === null) got = it.amount;
				if (want === null || got === null || c === 'plywood') return;
				if (Math.abs(got - want) > 0.001) wrong.push(`${it.label}: billed ${g(got)}, rate card ${g(want)}`);
			});
			checks.push(check('rate_mismatch', !wrong.length, wrong.join('; '), i));
		}
	});

	// duplicate_invoice
	const fy = invDate ? financialYear(invDate) : null;
	const dups = sameBills(inv, otherInvoices);
	checks.push(check('duplicate_invoice', !dups.length, dups.length
		? `Invoice ${inv.invoice_no} from this vendor in ${fy} is already in the portal${dups.some((x) => x.legacy) ? ' (from the old register).' : '.'}`
		: '', null, null, inv.invoice_no ?? null));

	// invoice_arithmetic
	const linesSum = inv.lines.reduce((s, ln) => s + (ln.line_total || 0), 0);
	const headSum = inv.header_charges.reduce((s, hc) => s + (hc.amount || 0), 0);
	const tax = inv.tax || {};
	const taxSum = (tax.cgst || 0) + (tax.sgst || 0) + (tax.igst || 0);
	const taxable = inv.taxable_value ?? null;
	const total = inv.total ?? null;
	const problems = [];
	if (taxable === null || Math.abs(linesSum + headSum - taxable) > ONE_RUPEE) {
		problems.push(`lines ${fmt2(linesSum)} + charges ${fmt2(headSum)} = ${fmt2(linesSum + headSum)}, taxable value ${taxable !== null ? taxable : 'missing'}`);
	}
	if (total === null || taxable === null || Math.abs(taxable + taxSum + (inv.round_off || 0) - total) > ONE_RUPEE) {
		const calc = (taxable || 0) + taxSum + (inv.round_off || 0);
		problems.push(`taxable + tax + round-off = ${fmt2(calc)}, total ${total !== null ? total : 'missing'}`);
	}
	checks.push(check('invoice_arithmetic', !problems.length, problems.join('; ')));

	// header_charge
	const allowed = Object.values(cards).filter(Boolean).flatMap((c) => c.header_charges || []);
	for (const hc of inv.header_charges) {
		const label = String(hc.label || '').toLowerCase();
		const rule = allowed.find((a) => [String(a.label).split(/\s+/)[0], ...(a.aliases || [])].some((w) => new RegExp(`(?<![a-z])${escapeRx(String(w).toLowerCase())}`).test(label)));
		if (!rule) {
			checks.push(check('header_charge', false, `${hc.label} is not a charge the rate card allows.`, null, null, hc.amount));
		} else {
			const ok = (hc.amount || 0) <= Number(rule.max) + 0.005;
			checks.push(check('header_charge', ok, ok ? '' : `${hc.label} ${fmt2(hc.amount)} is above the allowed ${fmt2(rule.max)}.`, null, rule.max, hc.amount));
		}
	}

	// gst
	const vstate = gstState(vendor?.gstin || inv.vendor_gstin_on_bill, vendor?.state || inv.vendor_state_on_bill);
	const base = taxable || 0;
	const wantTax = (base * gstPct) / 100;
	if (vstate === null) {
		checks.push(check('gst', false, "The vendor's state is not known, so the GST split cannot be checked."));
	} else if (home && vstate === home) {
		const half = wantTax / 2;
		const ok = Math.abs((tax.cgst || 0) - half) <= ONE_RUPEE && Math.abs((tax.sgst || 0) - half) <= ONE_RUPEE && (tax.igst || 0) <= 0.005;
		checks.push(check('gst', ok, ok ? '' : `Expected CGST and SGST of ${fmt2(half)} each (${g(gstPct / 2)}% of ${fmt2(base)}) and no IGST.`, null, r2(wantTax), r2(taxSum)));
	} else {
		const ok = Math.abs((tax.igst || 0) - wantTax) <= ONE_RUPEE && (tax.cgst || 0) <= 0.005 && (tax.sgst || 0) <= 0.005;
		checks.push(check('gst', ok, ok ? '' : `Expected IGST of ${fmt2(wantTax)} (${g(gstPct)}% of ${fmt2(base)}) for a vendor outside ${homeName || 'the home state'}, and no CGST or SGST.`, null, r2(wantTax), r2(taxSum)));
	}
	return checks;
}

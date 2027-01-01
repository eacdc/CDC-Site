/**
 * Editing a bill after it has passed: for 7 days from the first time it
 * passed, then never again, for anyone. Passing again after an edit does not
 * start a new week. A bill that an edit put back to held can still be finished
 * later, or it would be stuck.
 */

import { inMoney } from '../packet.js';
import { ddmmyyyy } from '../po.js';

export const EDIT_DAYS = 7;
const PASSED = ['passed', 'passed_with_remarks'];

/** When the bill first passed (bills from before this rule have only approved_at). */
export const firstPassed = (inv) => inv.first_passed_at || inv.approved_at || null;

/** The last moment a passed bill can be edited, or null when it never passed. */
export function editUntil(inv) {
	const at = firstPassed(inv);
	return at ? new Date(new Date(at).getTime() + EDIT_DAYS * 86400_000) : null;
}

export function inEditWeek(inv, now = new Date()) {
	const until = editUntil(inv);
	return PASSED.includes(inv.status) && until !== null && now <= until;
}

const blank = (v) => (v === undefined || v === '' ? null : v);
const lineFacts = (ln) => ({
	description: blank(ln.description), line_total: blank(ln.line_total), order_id: ln.order_id ? String(ln.order_id) : null,
	items: (ln.items || []).map((it) => ['label', 'qty', 'unit', 'rate', 'amount', 'size_cm'].map((k) => blank(it[k]))),
});
const headFacts = (inv) => ({
	invoice_no: blank(inv.invoice_no), invoice_date: blank(inv.invoice_date), po_numbers: (inv.po_numbers || []).map(String),
	header_charges: (inv.header_charges || []).map((c) => [blank(c.label), blank(c.amount)]), taxable_value: blank(inv.taxable_value),
	cgst: inv.tax?.cgst || 0, sgst: inv.tax?.sgst || 0, igst: inv.tax?.igst || 0, round_off: inv.round_off || 0, total: blank(inv.total),
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What an edit changed, in words. codes: order id -> order code. */
export function changesOf(before, after, codes = {}) {
	const out = [];
	const a = headFacts(before);
	const b = headFacts(after);
	const say = (label, x, y, show = (v) => v ?? 'blank') => { if (!same(x, y)) out.push(`${label}: ${show(x)} to ${show(y)}`); };
	say('Bill number', a.invoice_no, b.invoice_no);
	say('Bill date', a.invoice_date, b.invoice_date, (v) => (v ? ddmmyyyy(v) : 'blank'));
	say('PO numbers', a.po_numbers, b.po_numbers, (v) => v.join(', ') || 'blank');
	say('Charges', a.header_charges, b.header_charges, (v) => v.map(([l, x]) => `${l} ${inMoney(x)}`).join(', ') || 'none');
	for (const [k, label] of [['taxable_value', 'Taxable value'], ['cgst', 'CGST'], ['sgst', 'SGST'], ['igst', 'IGST'], ['round_off', 'Round off'], ['total', 'Total']]) say(label, a[k], b[k], inMoney);
	const la = (before.lines || []).map(lineFacts);
	const lb = (after.lines || []).map(lineFacts);
	if (la.length !== lb.length) out.push(`Lines: ${la.length} to ${lb.length}`);
	const order = (id) => (id ? codes[id] || 'another order' : 'no order');
	for (let i = 0; i < Math.min(la.length, lb.length); i += 1) {
		say(`Line ${i + 1} order`, la[i].order_id, lb[i].order_id, order);
		say(`Line ${i + 1} amount`, la[i].line_total, lb[i].line_total, inMoney);
		if (!same(la[i].description, lb[i].description)) out.push(`Line ${i + 1}: description changed`);
		if (!same(la[i].items, lb[i].items)) out.push(`Line ${i + 1}: items changed`);
	}
	return out;
}

/**
 * A reason written before the edit still stands where nothing it was about has
 * changed: the same failed check, and the same line (or, for a check on the
 * whole bill, the same number, date and amounts). Changes `checks`.
 */
export function keepReasons(before, after, checks) {
	const sameHead = same(headFacts(before), headFacts(after));
	for (const c of checks) {
		if (c.passed || c.blocking) continue;
		const old = (before.checks || []).find((x) => !x.passed && x.reason && x.code === c.code && x.line === c.line && x.message === c.message);
		if (!old) continue;
		const unchanged = c.line === null ? sameHead
			: before.lines?.[c.line] && after.lines?.[c.line] && same(lineFacts(before.lines[c.line]), lineFacts(after.lines[c.line]));
		if (unchanged) Object.assign(c, { reason: old.reason, reason_by: old.reason_by, reason_by_name: old.reason_by_name, reason_at: old.reason_at });
	}
}

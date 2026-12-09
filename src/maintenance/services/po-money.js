/**
 * Purchase order sums and numbers, worked out as the register's PO sheet does
 * (PO Format INR):
 *
 *   line amount   = qty × rate less the line's discount %
 *   Total Basic   = Σ line amounts
 *   taxable       = Total Basic − Discount + Packing + Freight
 *   CGST / SGST / IGST = taxable × rate, each rounded to the paisa
 *   Total Amount  = everything, rounded to the rupee
 *
 * Pure functions, so the screens' preview and the PDF agree with the server.
 */

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** The financial year a YYYY-MM-DD date falls in, as printed in PO numbers: 2026-12-02 → "26-27". */
export function fyOf(ymd) {
	const [y, m] = String(ymd).split('-').map(Number);
	const start = m >= 4 ? y : y - 1;
	return `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** PO/CDC-K/298/26-27 */
export function formatPoNo(series, seq, fy) {
	return `PO/${series}/${seq}/${fy}`;
}

/** { series, seq, fy } from a PO number, or null. */
export function parsePoNo(poNo) {
	const m = /^PO\/([A-Z]+-[A-Z]+)\/(\d+)\/(\d{2}-\d{2})$/.exec(String(poNo || '').trim());
	return m ? { series: m[1], seq: Number(m[2]), fy: m[3] } : null;
}

/** qty × rate less the line's discount %, to the paisa. */
export function lineAmount(line) {
	return round2((Number(line.qty) || 0) * (Number(line.rate) || 0) * (1 - (Number(line.discPct) || 0) / 100));
}

/** The rate after the line's discount: what a bill's rate is checked against, and what stock is valued at. */
export function lineNetRate(line) {
	return Math.round((Number(line.rate) || 0) * (1 - (Number(line.discPct) || 0) / 100) * 10000) / 10000;
}

/** Every figure printed at the foot of the PO. */
export function poTotals(po) {
	const basic = round2((po.lines || []).reduce((s, l) => s + lineAmount(l), 0));
	const qty = round2((po.lines || []).reduce((s, l) => s + (Number(l.qty) || 0), 0));
	// A discount on the whole PO (old POs); new POs discount each line.
	const discount = round2(po.discount || 0);
	const packing = round2(po.packing || 0);
	const freight = round2(po.freight || 0);
	const taxable = round2(basic - discount + packing + freight);
	const cgst = round2(taxable * (Number(po.cgst) || 0) / 100);
	const sgst = round2(taxable * (Number(po.sgst) || 0) / 100);
	const igst = round2(taxable * (Number(po.igst) || 0) / 100);
	const total = Math.round(taxable + cgst + sgst + igst);
	return { qty, basic, discount, packing, freight, taxable, cgst, sgst, igst, total };
}

/** Same state as the plant → CGST + SGST (half each); another state → IGST. */
export function gstSplit(rate, supplierState, plantState) {
	const r = Number(rate) || 0;
	const same = normState(supplierState) === normState(plantState);
	return same ? { cgst: r / 2, sgst: r / 2, igst: 0 } : { cgst: 0, sgst: 0, igst: r };
}

function normState(s) {
	const x = String(s || '').toLowerCase().replace(/[^a-z]/g, '');
	return x === 'newdelhi' ? 'delhi' : x;
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
	'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function upTo99(n) {
	if (n < 20) return ONES[n];
	return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`;
}

function upTo999(n) {
	const h = Math.floor(n / 100);
	const rest = n % 100;
	return [h ? `${ONES[h]} Hundred` : '', rest ? upTo99(rest) : ''].filter(Boolean).join(' ');
}

/** Whole rupees in words, Indian style: 2502 → "Rupees Two Thousand Five Hundred Two Only". */
export function rupeesInWords(amount) {
	let n = Math.round(Math.abs(Number(amount) || 0));
	if (!n) return 'Rupees Zero Only';
	const parts = [];
	const crore = Math.floor(n / 1e7); n %= 1e7;
	const lakh = Math.floor(n / 1e5); n %= 1e5;
	const thousand = Math.floor(n / 1e3); n %= 1e3;
	if (crore) parts.push(`${crore > 999 ? rupeesInWords(crore).replace(/^Rupees | Only$/g, '') : upTo999(crore)} Crore`);
	if (lakh) parts.push(`${upTo99(lakh)} Lakh`);
	if (thousand) parts.push(`${upTo99(thousand)} Thousand`);
	if (n) parts.push(upTo999(n));
	return `Rupees ${parts.join(' ')} Only`;
}

/** Whole dollars in words, as the register's USD sheet: 22000 → "USD Twenty Two Thousand". */
export function dollarsInWords(amount) {
	let n = Math.round(Math.abs(Number(amount) || 0));
	if (!n) return 'USD Zero';
	const parts = [];
	for (const [size, name] of [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand']]) {
		const k = Math.floor(n / size);
		if (k) parts.push(`${upTo999(k)} ${name}`);
		n %= size;
	}
	if (n) parts.push(upTo999(n));
	return `USD ${parts.join(' ')}`;
}

/** The amount in words for the PO's currency. */
export function amountInWords(amount, currency = 'INR') {
	return currency === 'USD' ? dollarsInWords(amount) : rupeesInWords(amount);
}

/** International digit grouping with two decimals (for USD POs): 1234567.5 → "1,234,567.50". */
export function usd(n) {
	const v = round2(n);
	const [whole, frac] = Math.abs(v).toFixed(2).split('.');
	return `${v < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

/** An amount grouped for the PO's currency. */
export function money(n, currency = 'INR') {
	return currency === 'USD' ? usd(n) : inr(n);
}

/** Indian digit grouping with two decimals: 1234567.5 → "12,34,567.50". */
export function inr(n) {
	const v = round2(n);
	const [whole, frac] = Math.abs(v).toFixed(2).split('.');
	const last3 = whole.slice(-3);
	const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
	return `${v < 0 ? '-' : ''}${rest ? `${rest},` : ''}${last3}.${frac}`;
}

/** Every line billed in full. */
export function poFullyBilled(po) {
	const lines = po.lines || [];
	return lines.length > 0 && lines.every((l) => (l.billedQty || 0) >= (l.qty || 0) - 1e-9 && l.qty > 0);
}

/**
 * Where a PO stands: Closed (by hand, or every line billed in full: Manu,
 * 3 Dec 2026), Part billed, or Open (nothing billed yet). Fully billed is
 * worked out from the lines, not stored, so a bill cancelled or changed
 * opens the PO again by itself. A fully billed PO that was reopened stays
 * open until it is closed by hand.
 */
export function poStatus(po) {
	if (po.closed || (poFullyBilled(po) && !po.reopened)) return 'Closed';
	return (po.lines || []).some((l) => (l.billedQty || 0) > 0) ? 'Part billed' : 'Open';
}

export const PO_STATUSES = ['Open', 'Part billed', 'Closed'];

/** A name compared without case, spaces or punctuation differences. */
export function nameKey(s) {
	return String(s || '').toLowerCase().replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
}

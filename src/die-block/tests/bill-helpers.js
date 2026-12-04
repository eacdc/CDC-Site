/** Bill test helpers: a fake reader, upload, the confirm body, failed checks. */

import assert from 'node:assert/strict';
import { form } from './helpers.js';
import { vendorId } from './order-helpers.js';
import { setExtractor } from '../bills/extract.js';

/** The reader returns this (as Claude would) for the next uploads. */
export function reader(data) {
	setExtractor(async () => structuredClone(data));
}

export function noReader() {
	setExtractor(null);
}

export async function uploadBill(c, vendor, data, filename = 'bill.jpg') {
	if (data !== undefined) reader(data);
	const r = await c.post('/invoices', form({ vendor_id: await vendorId(c, vendor) }, { data: Buffer.from([0xff, 0xd8, 0xff, 0x20, 0x66, 0x61, 0x6b, 0x65]), name: filename, type: 'image/jpeg' }));
	assert.equal(r.status, 200, r.text);
	return r.body;
}

/** What the screen sends on Confirm, from the bill as it was read. */
export function bodyFrom(v, over = {}) {
	return {
		invoice_no: v.invoice_no, invoice_date: v.invoice_date, po_numbers: v.po_numbers,
		lines: v.lines.map((ln) => ({ description: ln.description, items: ln.items, line_total: ln.line_total, order_id: ln.order_id, split_from: ln.split_from ?? null })),
		header_charges: v.header_charges, taxable_value: v.taxable_value, cgst: v.tax.cgst, sgst: v.tax.sgst, igst: v.tax.igst,
		round_off: v.round_off, total: v.total, ...over,
	};
}

/** The failed checks as [code, line], sorted. */
export function failed(v) {
	return v.checks.filter((c) => !c.passed).map((c) => [c.code, c.line]).sort((a, b) => (`${a[0]}|${a[1]}` < `${b[0]}|${b[1]}` ? -1 : 1));
}

export const hasFailed = (v, code, line = null) => failed(v).some(([c, l]) => c === code && l === line);

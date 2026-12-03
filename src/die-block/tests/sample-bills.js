/** Made-up bills and the orders they are for, shared by the bill and report tests. */

import assert from 'node:assert/strict';
import { sampleFoil, sampleEmboss } from './samples.js';
import { upload, vendorId, dieBody } from './order-helpers.js';

// ---------- made-up bills (amounts worked out by hand from the made-up rate cards) ----------

export const dieLine = (no, ruleIn) => ({
	description: `DIE_${no}_SAMPLE CARTON_50X28X87_9 UPS`,
	items: [
		{ label: '2pt Cutting & Creasing', qty: ruleIn, unit: 'inch', rate: 5, amount: ruleIn * 5, size_cm: null },
		{ label: 'Perforation', qty: 5, unit: 'inch', rate: 8, amount: 40, size_cm: null },
		{ label: 'Corner Clip(4Pcs)', qty: null, unit: null, rate: null, amount: 40, size_cm: null },
		{ label: '18mm Plywood-(28x40)', qty: null, unit: null, rate: null, amount: 777.78, size_cm: null },
	],
	line_total: null,
});

/** Two dies: 1201 billed at its tentative value (2,357.78), 1202 at +10.0% (2,593.78). */
export const DIE_BILL = {
	vendor_name: 'ACME DIE WORKS', vendor_gstin: '99BBBBB1111B1Z1', vendor_state: 'Home State',
	invoice_no: 'A-101/26-27', invoice_date: '2026-11-28', po_numbers: [],
	lines: [dieLine(1201, 300), dieLine(1202, 347.2)],
	header_charges: [{ label: 'DELIVERY CHARGE', amount: 400 }],
	taxable_value: 5351.56, cgst: 481.64, sgst: 481.64, igst: 0, round_off: 0.16, total: 6315.0,
};

/** Male and female plates for two jobs in two lines, to be split per order. */
export const PLATE_BILL = {
	vendor_name: 'Beta Plate Engravers', vendor_gstin: '99CCCCC2222C1Z2', vendor_state: 'Home State',
	invoice_no: 'B-0055/26-27', invoice_date: '2026-11-25', po_numbers: ['701', '702'],
	lines: [
		{ description: 'Flexo Printing Blocks male 1*20.5*18.5/1*20.5*18.5 CM (1234/5678) CHNO 55 PO NO 701/702', items: [{ label: 'Printing Block male', qty: 758.5, unit: 'sqcm', rate: 1.0, amount: 758.5, size_cm: null }], line_total: 758.5 },
		{ description: 'FLEXO BLOCK (female)', items: [{ label: 'Flexo Block female', qty: 758.5, unit: 'sqcm', rate: 2.0, amount: 1517.0, size_cm: null }], line_total: 1517.0 },
	],
	header_charges: [], taxable_value: 2275.5, cgst: 204.8, sgst: 204.8, igst: 0, round_off: -0.1, total: 2685.0,
};

/** A foil block from a vendor in another state: IGST, and freight within the allowed amount. */
export const FOIL_BILL = {
	vendor_name: 'Gamma Foil Works', vendor_gstin: '88DDDDD3333D1Z3', vendor_state: 'Other State',
	invoice_no: 'GF/26-27/412', invoice_date: '2026-11-17', po_numbers: ['72'],
	lines: [{ description: '5678-1_51746_SAMPLE LABEL FOIL BLOCK 7.4cm x 11.6cm PO NO 72', items: [{ label: 'Foil Block', qty: 9, unit: 'pcs', rate: 10, amount: 7725.6, size_cm: [7.4, 11.6] }], line_total: 7725.6 }],
	header_charges: [{ label: 'FREIGHT', amount: 500 }],
	taxable_value: 8225.6, cgst: 0, sgst: 0, igst: 1480.61, round_off: -0.21, total: 9706.0,
};


// ---------- the orders these bills are for ----------

export const dieOrder = async (c, no) => (await c.post('/orders', await dieBody(c, { tool_no: no, number_edited: true, description: `DIE_${no}_SAMPLE` }))).body;

export async function plateOrders(c) {
	const out = [];
	for (const [no, job] of [[701, '1234-1'], [702, '5678-1']]) {
		const up = await upload(c, 'emboss_block', await sampleEmboss());
		const r = await c.post('/orders', {
			tool_type: 'emboss_block', order_date: '2026-11-20', tool_no: no, number_edited: true, job_code: job, vendor_id: await vendorId(c, 'Beta Plates'),
			spec: { width_cm: up.measurement.width_cm, height_cm: up.measurement.height_cm }, description: `${job}_SAMPLE_EMBOSS BLOCK`, main_pdf: up.file_id,
		});
		assert.equal(r.status, 200, r.text);
		out.push(r.body);
	}
	return out;
}

export async function foilOrder(c) {
	const up = await upload(c, 'foil_block', await sampleFoil());
	const m = up.measurement;
	const r = await c.post('/orders', {
		tool_type: 'foil_block', order_date: '2026-11-09', tool_no: 72, number_edited: true, job_code: '5678-1', vendor_id: await vendorId(c, 'Gamma Foils'),
		spec: { width_cm: m.width_cm, height_cm: m.height_cm, pieces: m.pieces, thickness: '7 MM', metal: 'BRASS' }, description: '5678-1_SAMPLE_FOIL BLOCK', main_pdf: up.file_id,
	});
	assert.equal(r.status, 200, r.text);
	return r.body;
}

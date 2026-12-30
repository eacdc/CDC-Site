/**
 * The commercial register, positive films and foil job work: reading the
 * registers, new orders, and their bills. Made-up vendors, jobs and bills.
 */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { startPortal, form } from './helpers.js';
import { vendorId } from './order-helpers.js';
import { uploadBill, bodyFrom, hasFailed } from './bill-helpers.js';
import { parseWorkbook, parseFoilPo, foilWorkCode } from '../initialise/parse.js';

const TODAY = '2026-12-01';
let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

/** A date cell as Google Sheets exports it. */
const D = (y, m, d) => ({ t: 'n', v: (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000, z: 'yyyy-mm-dd' });

function toSheet(rows) {
	const ws = {};
	let maxC = 0;
	rows.forEach((row, r) => row.forEach((v, c) => {
		if (v === null || v === undefined) return;
		maxC = Math.max(maxC, c);
		const ref = XLSX.utils.encode_cell({ r, c });
		if (typeof v === 'object') ws[ref] = { ...v };
		else if (typeof v === 'number') ws[ref] = { t: 'n', v };
		else ws[ref] = { t: 's', v: String(v) };
	}));
	ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: maxC } });
	return ws;
}

function book(tabs) {
	const wb = XLSX.utils.book_new();
	for (const [name, rows] of Object.entries(tabs)) XLSX.utils.book_append_sheet(wb, toSheet(rows), name);
	return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const COM_DIE_HEAD = ['SL NO', 'DATE', 'Job No', 'JOB NAME', 'VENDOR', 'Request By', 'RECEIVED', 'PLAN DATE', 'RECEIVED DATE', 'Unit Sq Inch', 'Rate', 'Tentative Val', 'Inv No', 'Inv Val', 'Inv Date'];
const COM_BLOCK_HEAD = ['SERIAL NO', 'DATE', 'Job No', 'PARTICULERS', 'VENDOR', 'Request By', 'RECEIVED', 'PLAN DATE', 'RECEIVED DATE', 'Rate', 'Tentative Val', 'Inv No', 'Inv Val'];

function commercial() {
	return book({
		'DIE ORDER DATA': [
			COM_DIE_HEAD,
			[11, D(2026, 10, 8), 'J01234', 'DIE NO-11_JOB NO-1234_SAMPLE TRAY', 'ACME DIES', 'Asha', null, null, null, 120, 3.5, 420, 'X-55', 600, D(2026, 11, 2)],
			[12, D(2026, 11, 20), 'J01240', 'J01240_SAMPLE ENVELOPE KEYLINE', 'ACME DIES', 'Ravi', 'Yes', null, D(2026, 11, 22)],
		],
		'FOIL BLOCK ORDER DATA': [COM_BLOCK_HEAD, [3, D(2026, 9, 1), 'J01100', 'J01100_SAMPLE CARD FOIL BLOCK', 'GAMMA FOILS', 'Ravi']],
		'EMBOSS BLOCK ORDER DATA': [COM_BLOCK_HEAD, [2, D(2026, 9, 2), 'J01101', 'J01101_SAMPLE CARD EMBOSS', 'BETA PLATES', null]],
	});
}

function films() {
	const head = ['Sl No', 'DATE', 'JOB NAME', 'DETAIL', 'OPERATOR', 'Job Area', 'Rate/Sq Inch', 'Job Value', 'Inv No', 'Inv Value', 'Inv Date'];
	return book({
		'KEYLINE DRAWING_POSITIVE': [
			head,
			[6100, D(2026, 11, 10), '1234-1_50808_SAMPLE CARTON_EMBOSS KEYLINE', 'DRAWING', 'OPERATOR A'],
			[6101, D(2026, 11, 10), '1234-1_50808_SAMPLE CARTON_SPOT UV FILM', 'FILM', 'ACME DIES', null, null, null, 'X-55', 400, D(2026, 11, 2)],
			[6102, D(2026, 11, 11), 'JOB NO-1240_SAMPLE CLIENT_SPOT UV_POSITIVE FILM', 'FLIM ', 'ACME DIES'],
			[6103, D(2022, 3, 1), 'OLD FILM', 'FILM', 'MAIL'],
			[6104, D(2026, 11, 12), 'IN-HOUSE FILM', 'FILM', 'Operator A'],
		],
	});
}

function foilPos() {
	const head = ['PO NO', 'PO Date', 'Supplier Name', 'Address', 'GST No', 'Job No: ', 'Client Name: ', 'Job Name:', 'Sales Person: ', 'Foil Type: ', 'Foil Colour: ',
		'Foil Descriptions: ', null, 'Quantity', 'Ups', 'Rate', 'Amount', 'Order Date', 'Delivery Date', null, 'Inv No', 'Amount', 'Inv Date'];
	const row = (po, job, qty, ups, rate, date, inv = [null, null, null]) => [po, null, 'GAMMA FOILS', null, null, job, 'Sample Client', 'Sample Card', 'Seller A', 'Gloss', 'Gold', null, null,
		qty, ups, rate, qty * ups * rate, date, date, null, ...inv];
	return book({
		Data: [
			head,
			row('002/2020-21', '1359', 500, 1, 1.4, '18/09/2020', ['002', null, null]),
			row('CDC/FOIL-PO/250/25-26', 'J00950_25_26', 1000, 2, 0.5, D(2026, 3, 20), ['77', 1000, D(2026, 3, 25)]),
			row('CDC/FOIL-PO/251/25-26', 'J01234_26_27', 1000, 2, 1.25, D(2026, 11, 20)),
		],
	});
}

test('the commercial register, the films and the foil POs are each read as their own series', () => {
	let p = parseWorkbook(commercial(), TODAY);
	assert.equal(p.kind, 'commercial');
	assert.deepEqual(p.orders.map((o) => [o.order_code, o.job_code, o.mis_numbers.length]),
		[['C-DIE-11', 'J01234', 0], ['C-DIE-12', 'J01240', 0], ['C-FOIL-3', 'J01100', 0], ['C-EMB-2', 'J01101', 0]]);
	assert.deepEqual(p.orders[0].spec, { requested_by: 'Asha', sq_inch: 120 });
	assert.equal(p.tabs.com_die.next_number, 13);

	p = parseWorkbook(films(), TODAY);
	assert.equal(p.kind, 'film');
	assert.deepEqual(p.orders.map((o) => [o.order_code, o.job_code]), [['FILM-6101', '1234-1'], ['FILM-6102', '1240']], 'drawings, films by mail and in-house films are left out');
	assert.equal(p.tabs.film.skipped, 3);

	p = parseWorkbook(foilPos(), TODAY);
	assert.equal(p.kind, 'foil_work');
	assert.deepEqual(p.orders.map((o) => [o.order_code, o.order_date, o.inv_no]),
		[['FJW-20-21-2', '2020-09-18', null], ['FJW-25-26-250', '2026-03-20', '77'], ['FJW-25-26-251', '2026-11-20', null]],
		'a typed date is read; a bill column with no amount or date is not a bill');
	assert.deepEqual(p.orders[2].extra.estimate.total, 2500);
	assert.deepEqual(p.tabs.foil_work.max_by_fy, { '20-21': 2, '25-26': 250, '26-27': 251 }, 'numbers counted by the year of the order date');
	assert.deepEqual(parseFoilPo('CDC/FOIL-PO/405/25-26'), { no: 405, fy: '25-26' });
	assert.deepEqual(parseFoilPo('CDC/2/2022-23'), { no: 2, fy: '22-23' });
	assert.equal(foilWorkCode('26-27', 7), 'FJW-26-27-7');
});

async function importFile(c, data, vendorMap) {
	const dry = await c.post('/initialise/dry-run', form({}, { data, name: 'register.xlsx' }));
	assert.equal(dry.status, 200, dry.text);
	const map = Object.fromEntries(dry.body.vendors.map((v) => [v.raw, vendorMap[v.raw] ?? v.proposed]));
	const r = await c.post(`/initialise/${dry.body.file_id}/import`, { vendor_map: map });
	assert.equal(r.status, 200, r.text);
	return [dry.body, r.body];
}

test('importing the registers: own counters, and a bill in two registers keeps the lines of both', async () => {
	const c = t.client();
	await c.login();
	const acme = await vendorId(c, 'Acme Dies');
	const [dry] = await importFile(c, commercial(), { 'ACME DIES': acme });
	assert.equal(dry.register, 'Die Block Register - Commercial');
	await importFile(c, films(), { 'ACME DIES': acme });
	const [, res] = await importFile(c, foilPos(), {});
	assert.equal(res.next_numbers['foil_work:26-27'], 252);

	const inv = await t.db.collection('invoices').findOne({ legacy: true, invoice_no: 'X-55' });
	assert.deepEqual(inv.lines.map((l) => l.order_code).sort(), ['C-DIE-11', 'FILM-6101']);
	assert.equal(inv.taxable_value, 1000);
	assert.ok(inv.lines.every((l) => l.order_id));

	await importFile(c, commercial(), { 'ACME DIES': acme });
	const again = await t.db.collection('invoices').findOne({ legacy: true, invoice_no: 'X-55' });
	assert.deepEqual(again.lines.map((l) => l.order_code).sort(), ['C-DIE-11', 'FILM-6101'], 'importing again does not drop the other register\'s line');

	const counters = Object.fromEntries((await t.db.collection('counters').find().toArray()).map((x) => [x._id, x.next_value]));
	assert.equal(counters.com_die, 13);
	assert.equal(counters.film, 6103);
	const fjw = await t.db.collection('orders').findOne({ order_code: 'FJW-25-26-251' });
	assert.equal(fjw.po_no, 'CDC/FOIL-PO/251/25-26');
	assert.equal(fjw.estimate.total, 2500);
	assert.equal(fjw.client, 'Sample Client');
});

async function sqInchCard(c, vendor, toolType, rate) {
	const r = await c.post('/rate-cards', { vendor_id: await vendorId(c, vendor), tool_type: toolType, formula: 'per_sq_inch', valid_from: '2026-04-01', rates: { per_sq_inch: rate } });
	assert.equal(r.status, 200, r.text);
}

async function foilVendor(c) {
	const r = await c.post('/vendors', { name: 'Delta Foiling', state: 'Home State', tool_types: ['foil_work'] });
	assert.equal(r.status, 200, r.text);
}

const foilOrder = (vendor, over = {}) => ({
	tool_type: 'foil_work', order_date: '2026-11-26', vendor_id: vendor, job_code: 'J01234_26_27', client: 'Sample Client', ups: 2,
	description: 'Sample Card', spec: { sales_person: 'Seller A', foil_type: 'Gloss', foil_colour: 'Gold', quantity: 1000, rate: 1.25, delivery_date: '2026-11-28' },
	...over,
});

test('new orders: a commercial die priced per square inch, and foil job work numbered per year', async () => {
	const c = t.client();
	await c.login();
	await sqInchCard(c, 'Acme Dies', 'com_die', 3.5);
	let r = await c.post('/orders', {
		tool_type: 'com_die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), job_code: 'J01234',
		description: 'J01234_SAMPLE TRAY KEYLINE', spec: { requested_by: 'Asha', sq_inch: 100 },
	});
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.order_code, 'C-DIE-1');
	assert.equal(r.body.estimate.total, 350);
	assert.equal(r.body.files.po_versions.length, 1);
	r = await c.post('/orders', { tool_type: 'die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), description: 'DIE_1_X' });
	assert.equal(r.status, 422, 'a packaging die still needs its PDF');
	r = await c.post('/orders', {
		tool_type: 'com_die', repeat_of: 1, order_date: '2026-11-27', vendor_id: await vendorId(c, 'Acme Dies'), job_code: 'J01234',
		description: 'J01234_SAMPLE TRAY KEYLINE', spec: { requested_by: 'Asha', sq_inch: 100 },
	});
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.order_code, 'C-DIE-1-R1', 'a commercial die can be repeated');

	await foilVendor(c);
	const delta = await vendorId(c, 'Delta Foiling');
	r = await c.post('/orders', foilOrder(delta));
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.order_code, r.body.po_no, r.body.estimate.total], ['FJW-26-27-1', 'CDC/FOIL-PO/1/26-27', 2500]);
	r = await c.post('/orders', foilOrder(delta));
	assert.equal(r.body.order_code, 'FJW-26-27-2');
	r = await c.post('/orders', foilOrder(delta, { order_date: '2027-04-02' }));
	assert.equal(r.body.order_code, 'FJW-27-28-1', 'a new financial year starts again at 1');
	r = await c.post('/orders', foilOrder(delta, { spec: { quantity: 0, rate: 1 } }));
	assert.equal(r.status, 422);
	r = await c.post('/orders', foilOrder(delta, { repeat_of: 1 }));
	assert.equal(r.status, 422, 'foil job work is not repeated');
	r = await c.get('/orders?q=FOIL-PO/2/');
	assert.deepEqual(r.body.rows?.map((o) => o.order_code) ?? r.body.map((o) => o.order_code), ['FJW-26-27-2']);
});

test('bills: EP has no rate, so its bill waits for a written reason, not for a rate card', async () => {
	const c = t.client();
	await c.login();
	await c.post('/vendors', { name: 'Epsilon Works', state: 'Home State', tool_types: ['ep'] });
	const ep = (await c.post('/orders', {
		tool_type: 'ep', order_date: '2026-11-20', vendor_id: await vendorId(c, 'Epsilon Works'), job_code: 'J01234', description: 'J01234_SAMPLE CARD', spec: { sq_inch: 50 },
	})).body;
	assert.equal(ep.order_code, 'EP-1');
	const v = await uploadBill(c, 'Epsilon Works', {
		invoice_no: 'E-7', invoice_date: '2026-11-29', po_numbers: [],
		lines: [{ description: 'EP-1 SAMPLE CARD', items: [{ label: 'EP', qty: 1, rate: 1200, amount: 1200 }], line_total: 1200 }],
		header_charges: [], taxable_value: 1200, cgst: 108, sgst: 108, igst: 0, round_off: 0, total: 1416,
	});
	assert.equal(v.lines[0].order_id, ep.id);
	let r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v));
	assert.equal(r.status, 200, r.text);
	const open = r.body.checks.filter((x) => !x.passed);
	assert.deepEqual(open.map((x) => [x.code, x.blocking]), [['no_estimate', false]]);
	assert.match(open[0].message, /EP has no fixed rate/);
	assert.equal(r.body.status, 'held');
	r = await c.post(`/invoices/${v.id}/reasons`, { reasons: { [open[0].key]: 'Amount agreed with the vendor' } });
	assert.equal(r.status, 200, r.text);
	assert.match(r.body.status, /^passed/);
});

test('bills: foil job work is matched by its PO number and checked against the PO amount; a commercial die by its die number', async () => {
	const c = t.client();
	await c.login();
	await foilVendor(c);
	const delta = await vendorId(c, 'Delta Foiling');
	const fjw = (await c.post('/orders', foilOrder(delta))).body;
	await c.post('/orders', foilOrder(delta));
	let v = await uploadBill(c, 'Delta Foiling', {
		invoice_no: 'DF/41', invoice_date: '2026-11-29', po_numbers: ['CDC/FOIL-PO/1/26-27'],
		lines: [{ description: 'Foiling Gold, Sample Card', items: [{ label: 'Foiling', qty: 2000, rate: 1.25, amount: 2500 }], line_total: 2500 }],
		header_charges: [], taxable_value: 2500, cgst: 225, sgst: 225, igst: 0, round_off: 0, total: 2950,
	});
	assert.equal(v.lines[0].order_id, fjw.id);
	let r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v));
	assert.equal(r.status, 200, r.text);
	assert.ok(!hasFailed(r.body, 'no_rate_card'), 'foil job work needs no rate card');
	assert.ok(!hasFailed(r.body, 'line_variance', 0));
	assert.equal(r.body.lines[0].tentative, 2500);

	await sqInchCard(c, 'Acme Dies', 'com_die', 3.5);
	const die = (await c.post('/orders', {
		tool_type: 'com_die', order_date: '2026-11-20', vendor_id: await vendorId(c, 'Acme Dies'), job_code: 'J01234',
		description: 'J01234_SAMPLE TRAY KEYLINE', spec: { sq_inch: 200 },
	})).body;
	v = await uploadBill(c, 'Acme Dies', {
		invoice_no: 'A-301', invoice_date: '2026-11-29', po_numbers: [],
		lines: [{ description: 'DIE NO-1_JOB NO-1234_SAMPLE TRAY', items: [{ label: 'Die', qty: 200, unit: 'sq inch', rate: 3.5, amount: 700 }], line_total: 700 }],
		header_charges: [], taxable_value: 700, cgst: 63, sgst: 63, igst: 0, round_off: 0, total: 826,
	});
	assert.equal(v.lines[0].order_id, die.id);
	r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v));
	assert.ok(!hasFailed(r.body, 'rate_mismatch', 0));
	assert.ok(!hasFailed(r.body, 'special_item', 0));
	assert.ok(!hasFailed(r.body, 'line_variance', 0));
});

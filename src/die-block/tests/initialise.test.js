/**
 * Initialise: register import. The synthetic workbook (made-up vendors, jobs and bills)
 * always runs; the real-register tests run when the private files are present.
 */

import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { startPortal, form, REAL, SKIP_REAL } from './helpers.js';
import { parseWorkbook, parseNumberCell, cleanUps, cleanDimension, cleanWood, parseMisNumbers, cleanMoney } from '../initialise/parse.js';
import { runImport } from '../initialise/importer.js';
import { nextRepeatNo } from '../routes/orders.js';

const TODAY = '2026-12-01';
const ADMIN = { _id: 'test-admin', name: 'Test' };

const DIE_HEAD = ['Die No', 'DATE', 'PARTICULARS', 'UPS', 'JOB DIMENTION', 'BOARD GSM', 'MACHINE', 'PARTINEX', 'NICK', 'WOOD SIZE', 'EMBOSS', 'ATTACHED', 'VENDOR', 'RECEIVED', 'PLAN DATE', 'RECEIVED DATE', 'Rool Length', 'Rate', 'Tentative Val', 'Inv No', 'Inv Val', 'Inv Date', 'Enrty Date'];
const BLOCK_HEAD = ['Die No', 'Date', 'ITEM NAME', 'No of Ups', 'Attached File', 'Vendor Name', 'REMARKS', 'Received', 'Plan Date', 'Actual Recvd', 'Inv No', 'Inv Amount', 'Date', 'Entry Date'];

/** A date cell as Google Sheets exports it: a serial number with a date format. */
const D = (y, m, d) => ({ t: 'n', v: (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000, z: 'yyyy-mm-dd' });

function dieRow(no, date, name, { ups = '2 UPS', dim = '92X49X230', wood = '1040X724 MM', vendor = 'ACMEDIES', rec = null, inv = null, val = null, invd = null } = {}) {
	return [no, date, name, ups, dim, '300 GSM', 'CUTTER ONE', 'NO', 'NO', wood, 'NO', ' PDF', vendor, rec, null, null, null, null, null, inv, val, invd, null];
}

function toSheet(rows) {
	const ws = {};
	let maxC = 0;
	rows.forEach((row, r) => row.forEach((v, c) => {
		if (v === null || v === undefined) return;
		maxC = Math.max(maxC, c);
		const ref = XLSX.utils.encode_cell({ r, c });
		if (typeof v === 'object') ws[ref] = { ...v };
		else if (typeof v === 'number') ws[ref] = { t: 'n', v };
		else if (typeof v === 'string' && v.startsWith('=')) ws[ref] = { t: 'n', f: v.slice(1) };
		else ws[ref] = { t: 's', v: String(v) };
	}));
	ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: maxC } });
	return ws;
}

function workbook() {
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(wb, toSheet([
		DIE_HEAD,
		dieRow(null, 0.0, 'TEST_1_MIX'),
		dieRow(1201, D(2026, 7, 1), 'DIE_1201_MIS_50808_X_50X28X87_9 UPS', { ups: '9UPS', inv: 'A-101', val: 1000.5, invd: D(2026, 7, 10), rec: 'Yes' }),
		dieRow('1201(RPT ORDER)', D(2026, 10, 27), 'DIE_1201 again', { inv: 'A-150', val: 1100.25, invd: D(2026, 11, 1) }),
		dieRow('1201(RPT ORDER 4)', D(2026, 11, 26), 'DIE_1201_MIS_50808 09 & 10 & 51257_Y', { inv: 'A-167', val: 1200.75, invd: D(2026, 11, 18) }),
		dieRow(1240, D(2026, 11, 18), 'DIE_1240_MIS_51610_CLIENTA', { inv: 'A-167', val: 1300.1, invd: D(2026, 11, 18), vendor: 'ACMEDIES & DELTA TOOLS' }),
		dieRow(888, D(2021, 9, 22), 'DIE 888 first'),
		dieRow(888, D(2021, 9, 22), 'DIE 888 duplicate'),
		dieRow(null, D(2025, 1, 5), 'No number die'),
		dieRow(1295, '24/112026', 'DIE_1295_MIS_51402_ROUND TIN_74X74X64_6 UPS', { ups: '6+6 (JUMBLE)', dim: '74X74X64', wood: '1040X725', vendor: 'ZETA DIE' }),
		dieRow(1314, D(2026, 11, 20), 'DIE_1314 new open', { dim: 'MIXED', wood: '940X625MM' }),
		[null, null, null, null, null],
		[null, null, null, '=1+1'],
	]), 'DIE ORDER DATA');
	XLSX.utils.book_append_sheet(wb, toSheet([
		[...BLOCK_HEAD, null, 'Tentative Value'],
		[745, D(2026, 11, 23), '1234-1_51402_PM000001_EMBOSS BLOCK', '6 UPS', 'PDF', 'Beta Plates', null, null, null, null, 'B-509', 800, D(2026, 11, 23), null],
		['M', D(2023, 8, 1), '3324-1_3325-1_CLIENT-X_EMBOSS', 'MIXED', 'PDF', 'BETA PLATES'],
	]), 'EMBOSS BLOCK ORDER');
	XLSX.utils.book_append_sheet(wb, toSheet([
		[...BLOCK_HEAD, 'Job Number'],
		[72, D(2026, 11, 9), '5678-1_51746_PM000002_FOIL BLOCK 7 MM', '9 UPS', 'PDF', 'GAMMA FOILS', null, 'Yes', null, D(2026, 11, 19), 'GF/26-27/412', 2000.4, D(2026, 11, 17)],
		[73, D(2026, 11, 9), '5679-1_51748_FOIL BLOCK 7 MM', '9 UPS', 'PDF', 'GAMMA FOILS', null, null, null, null, 'GF/26-27/412', 2000.4, D(2026, 11, 17)],
	]), 'FOIL BLOCK ORDER DATA');
	XLSX.utils.book_append_sheet(wb, toSheet([['ignored']]), 'Pending Invoice');
	return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// ------------------------------------------------------------- cleaning rules

test('number cell', () => {
	const cases = [
		[1201.0, [1201, null, false, null]],
		['1240(RPT ORDER)', [1240, '1240(RPT ORDER)', true, null]],
		['1201(RPT ORDER 4)', [1201, '1201(RPT ORDER 4)', true, 4]],
		['1288(RP)', [1288, '1288(RP)', true, null]],
		['1682(RP ODR)', [1682, '1682(RP ODR)', true, null]],
		['322(REPEAT ORDER)', [322, '322(REPEAT ORDER)', true, null]],
		['889(RPT)', [889, '889(RPT)', true, null]],
		['1234(RPT ORDER3)', [1234, '1234(RPT ORDER3)', true, 3]],
		[null, [null, null, false, null]],
	];
	for (const [cell, want] of cases) assert.deepEqual(parseNumberCell(cell), want, String(cell));
});

test('ups', () => {
	const cases = [['2 UPS', [2, false]], ['2UPS', [2, false]], [2.0, [2, false]], ['1 UP', [1, false]], ['6+6 (JUMBLE)', [null, true]], ['10+4+2', [null, true]], ['MIXED', [null, true]], ['1 UP MIXED', [1, true]]];
	for (const [text, want] of cases) {
		const [ups, , mixed] = cleanUps(text);
		assert.deepEqual([ups, mixed], want, String(text));
	}
});

test('dimension, wood and money', () => {
	assert.deepEqual(cleanDimension('92X49X230'), { l: 92, b: 49, h: 230 });
	assert.equal(cleanDimension('MIXED'), null);
	assert.equal(cleanDimension('NA'), null);
	for (const w of ['1040X725 MM', '1040X725', '1040X724 MM']) assert.equal(cleanWood(w), '1040X724 MM');
	for (const w of ['940X625MM', '940X625 MM']) assert.equal(cleanWood(w), '940X625 MM');
	assert.equal(cleanWood('NA'), null);
	// as Python's round() did on the stored number; an exact half (2.125) goes to the even paisa
	assert.deepEqual([cleanMoney(1.975)[0], cleanMoney(2.125)[0], cleanMoney(2.135)[0], cleanMoney('1,250.00')[0]], [1.98, 2.12, 2.13, 1250]);
	assert.match(cleanMoney('abc')[1], /not a number/);
});

test('MIS numbers', () => {
	assert.deepEqual(parseMisNumbers('DIE_1201_MIS_50808 09 & 10 & 51257_AB_CD'), ['50808', '50809', '50810', '51257']);
	assert.deepEqual(parseMisNumbers('DIE_1312_MIS_51946_51949_BIRD'), ['51946', '51949']);
	assert.deepEqual(parseMisNumbers('1234-1_51402_PM000001_NEW'), ['51402']);
	assert.deepEqual(parseMisNumbers('MIS-2674_SAMPLE'), ['2674']);
	assert.deepEqual(parseMisNumbers('DIE_1201_50808 09 & 10_AB_CD'), ['50808', '50809', '50810']);
	assert.deepEqual(parseMisNumbers('51371 & 51372_BRAND_X'), ['51371', '51372']);
});

// ------------------------------------------------------------- workbook

test('parse the synthetic workbook', () => {
	const r = parseWorkbook(workbook(), TODAY);
	const die = r.tabs.die;
	assert.deepEqual([die.rows_read, die.will_import, die.rejected, die.next_number], [10, 9, 1, 1315]);
	assert.equal(r.tabs.emboss_block.next_number, 746);
	const codes = Object.fromEntries(r.orders.map((o) => [o.order_code, o]));
	for (const c of ['DIE-1201', 'DIE-1201-R1', 'DIE-1201-R4', 'DIE-888', 'DIE-888-D2', 'EMB-745']) assert.ok(codes[c], c);
	assert.equal(codes['DIE-1295'].order_date, null);
	assert.ok(codes['DIE-1295'].ups_mixed);
	assert.equal(codes['DIE-1295'].spec.wood_size, '1040X724 MM');
	assert.ok(codes['DIE-1201'].received);
	assert.equal(codes['DIE-1201'].ups, 9);
	assert.equal(codes['DIE-1201'].order_date, '2026-07-01');
	assert.equal(codes['DIE-1201'].spec.attached, 'PDF');
	const reasons = r.issues.map((i) => i.reason).join(' | ');
	for (const x of ['test row', 'no order number', 'duplicate D2', '24/112026', 'before the order date']) assert.ok(reasons.includes(x), x);
	assert.equal(r.orders.filter((o) => o.order_code.startsWith('EMB-X-')).length, 1); // the 'M' row
	assert.equal(r.issues.find((i) => i.reason.includes('duplicate D2')).order_code, 'DIE-888-D2');
});

describe('with a database', () => {
	let t;
	before(async () => { t = await startPortal(); });
	after(async () => { await t?.stop(); });
	beforeEach(async () => { await t.reset(); });

	test('import and re-import', async () => {
		const d = t.db;
		const res = await runImport(d, parseWorkbook(workbook(), TODAY), {}, TODAY, ADMIN);
		assert.equal(res.orders, 13);
		assert.deepEqual(res.next_numbers, { die: 1315, emboss_block: 746, foil_block: 74 });
		const orders = d.collection('orders');
		assert.equal((await orders.findOne({ order_code: 'DIE-1314' })).billing_status, 'unbilled'); // within 30 days, no invoice
		assert.equal((await orders.findOne({ order_code: 'DIE-888' })).billing_status, 'closed_legacy');
		const inv = await d.collection('invoices').findOne({ invoice_no: 'A-167' });
		assert.deepEqual(inv.lines.map((l) => l.order_code).sort(), ['DIE-1201-R4', 'DIE-1240']); // grouped
		assert.equal(inv.taxable_value, 2500.85);
		const gf = await d.collection('invoices').findOne({ invoice_no: 'GF/26-27/412' });
		assert.equal(gf.lines.length, 2);
		assert.ok(gf.legacy);
		assert.deepEqual(gf.checks, []);
		assert.equal(String((await orders.findOne({ order_code: 'FOIL-72' })).invoice_id), String(gf._id));
		assert.ok(gf.lines.every((l) => l.order_id));
		assert.ok(await d.collection('vendors').findOne({ name: 'Zeta Die' })); // unknown name created
		const acme = await d.collection('vendors').findOne({ name: 'Acme Dies' });
		assert.equal(String((await orders.findOne({ order_code: 'DIE-1240' })).vendor_id), String(acme._id)); // combined -> first

		const nOrders = await orders.countDocuments();
		const nInv = await d.collection('invoices').countDocuments();
		await runImport(d, parseWorkbook(workbook(), TODAY), {}, TODAY, ADMIN);
		assert.equal(await orders.countDocuments(), nOrders);
		assert.equal(await d.collection('invoices').countDocuments(), nInv);
		assert.equal(await nextRepeatNo(d, 'die', 1201), 5);
	});

	test('initialise API, then the register search', async () => {
		const c = t.client();
		await c.login();
		let r = await c.post('/initialise/dry-run', form({}, { data: workbook(), name: 'register.xlsx' }));
		assert.equal(r.status, 200, r.text);
		const rep = r.body;
		const die = rep.tabs.find((x) => x.tool_type === 'die');
		assert.equal(die.rows_read, 10);
		assert.equal(die.next_number, 1315);
		const vend = Object.fromEntries(rep.vendors.map((v) => [v.raw, v]));
		assert.equal(vend.ACMEDIES.vendor_name, 'Acme Dies');
		assert.equal(vend['ZETA DIE'].proposed, 'new');
		assert.ok(vend['ACMEDIES & DELTA TOOLS'].combined);
		assert.equal((await c.post('/initialise/dry-run', form({}, { data: Buffer.from('x'), name: 'register.csv' }))).status, 422);

		const x = await c.get(`/initialise/${rep.file_id}/issues.xlsx`);
		assert.equal(x.status, 200);
		assert.equal(x.bytes.subarray(0, 2).toString(), 'PK');
		const issues = XLSX.read(x.bytes, { type: 'buffer' });
		assert.equal(XLSX.utils.sheet_to_json(issues.Sheets['Warnings and rejections'], { header: 1 })[0][4], 'Reason');

		r = await c.post(`/initialise/${rep.file_id}/import`, { vendor_map: { 'ZETA DIE': 'none' } });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.body.vendors_created, 0);

		const rows = (await c.get('/orders?q=1201')).body;
		assert.equal(rows.total, 3);
		assert.equal(rows.rows[0].order_code, 'DIE-1201-R4');
		assert.equal(rows.rows[0].vendor_name, 'Acme Dies');
		assert.equal(rows.rows[0].status, 'billed');
		assert.equal((await c.get('/orders?q=50809')).body.total, 1);
		assert.equal((await c.get('/orders?q=round%20tin')).body.total, 1);
		assert.equal((await c.get('/orders?tool_type=foil_block&billed=true')).body.total, 2);
		assert.equal((await c.get('/orders?billed=maybe')).status, 422);
		const dims = (await c.get('/orders/dimension-search?l=74&b=74&h=64&tol=2')).body;
		assert.deepEqual(dims.map((x2) => x2.tool_no), [1295]);
		assert.deepEqual((await c.get('/orders/next-number?tool_type=die&repeat_of=1201')).body, { tool_no: 1201, repeat_no: 5 });
		assert.equal((await c.get('/orders/next-number?tool_type=die')).body.tool_no, 1315);
		const exp = await c.get('/orders/export.xlsx?tool_type=die');
		assert.equal(exp.status, 200);
		assert.equal(exp.bytes.subarray(0, 2).toString(), 'PK');

		const one = (await c.get(`/orders/${rows.rows[0].id}`)).body;
		assert.equal(one.order_code, 'DIE-1201-R4');
		assert.deepEqual(one.siblings.map((s) => s.order_code), ['DIE-1201', 'DIE-1201-R1', 'DIE-1201-R4']);
		assert.equal(one.invoice.invoice_no, 'A-167');
		assert.equal((await c.get('/orders/0123456789abcdef01234567')).status, 404);
	});
});

// ------------------------------------------------------------- the real register (private files)

describe('real register', { skip: SKIP_REAL || (!REAL.has('register.xlsx') && 'register.xlsx not present') }, () => {
	let t;
	before(async () => { t = await startPortal(); });
	after(async () => { await t?.stop(); });

	test('dry-run counts and unique codes', () => {
		const x = REAL.expected.register;
		const r = parseWorkbook(REAL.file('register.xlsx'), x.today);
		assert.deepEqual(Object.fromEntries(Object.entries(r.tabs).map(([k, tab]) => [k, [tab.rows_read, tab.next_number]])), x.tabs);
		assert.equal(new Set(r.orders.map((o) => o.order_code)).size, r.orders.length);
	});

	test('imports every row, re-import adds nothing, the size search finds the die', async () => {
		const x = REAL.expected.register;
		const d = t.db;
		const parsed = parseWorkbook(REAL.file('register.xlsx'), x.today);
		await runImport(d, parsed, {}, x.today, ADMIN);
		const n = await d.collection('orders').countDocuments();
		assert.equal(n, parsed.orders.length);
		await runImport(d, parseWorkbook(REAL.file('register.xlsx'), x.today), {}, x.today, ADMIN);
		assert.equal(await d.collection('orders').countDocuments(), n);
		assert.equal(await nextRepeatNo(d, 'die', x.repeat_of), x.next_repeat);
		const { l, b, h, die } = x.dimension;
		const hits = await d.collection('orders').find({
			tool_type: 'die', 'dimension_mm.l': { $gte: l[0], $lte: l[1] }, 'dimension_mm.b': { $gte: b[0], $lte: b[1] }, 'dimension_mm.h': { $gte: h[0], $lte: h[1] },
		}).toArray();
		assert.ok(hits.some((o) => o.tool_no === die));
	});
});

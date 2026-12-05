/** The approval packet, the reports and the Excel exports, on made-up vendors, orders and bills. */

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { startPortal, form } from './helpers.js';
import { vendorId, dieBody } from './order-helpers.js';
import { reader, noReader, uploadBill, bodyFrom } from './bill-helpers.js';
import { DIE_BILL, PLATE_BILL, FOIL_BILL, dieOrder, plateOrders, foilOrder } from './sample-bills.js';
import { openPdf, getText } from '../measure/pdf.js';
import { inMoney } from '../packet.js';

function pages(data) {
	const doc = openPdf(data);
	return Array.from({ length: doc.countPages() }, (_, i) => getText(doc.loadPage(i)));
}

async function workbook(bytes) {
	const wb = new ExcelJS.Workbook();
	await wb.xlsx.load(bytes);
	return wb;
}

test('rupees in Indian grouping', () => {
	assert.equal(inMoney(1234567.891), '12,34,567.89');
	assert.equal(inMoney(999), '999.00');
	assert.equal(inMoney(-2500), '-2,500.00');
	assert.equal(inMoney(null), '-');
});

describe('packet and reports', () => {
	let t;
	let c;
	const s = {};
	before(async () => {
		t = await startPortal();
		c = t.client();
		await c.login();
		// a plate bill that passes
		[s.o701, s.o702] = await plateOrders(c);
		let v = await uploadBill(c, 'Beta Plates', PLATE_BILL);
		s.plate = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		// a die bill held on one line, passed with a reason
		s.o1201 = await dieOrder(c, 1201);
		s.o1202 = await dieOrder(c, 1202);
		v = await uploadBill(c, 'Acme Dies', DIE_BILL);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		const key = v.checks.find((ch) => !ch.passed).key;
		s.die = (await c.post(`/invoices/${v.id}/reasons`, { reasons: { [key]: 'Extra rule agreed with prepress' } })).body;
		// a foil bill held on a wrong rate, uploaded as a real image
		s.o72 = await foilOrder(c);
		const bad = structuredClone(FOIL_BILL);
		bad.lines[0].items[0].rate = 12;
		reader(bad);
		const png = await sharp({ create: { width: 200, height: 300, channels: 3, background: '#ffffff' } }).png().toBuffer();
		const r = await c.post('/invoices', form({ vendor_id: await vendorId(c, 'Gamma Foils') }, { data: png, name: 'bill.png', type: 'image/png' }));
		v = r.body;
		s.foil = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		noReader();
	});
	after(async () => {
		noReader();
		await t?.stop();
	});

	test('the bills ended as planned', () => {
		assert.deepEqual([s.plate.status, s.die.status, s.foil.status], ['passed', 'passed_with_remarks', 'held']);
		assert.ok(s.plate.packet_file && s.die.packet_file);
		assert.equal(s.foil.packet_file, undefined);
	});

	test('the packet of a passed bill: sheet, the scan, each PO', async () => {
		let r = await c.get(`/invoices/${s.plate.id}/packet`);
		assert.equal(r.status, 200);
		assert.match(r.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''Approval%20Beta%20Plates%20B-0055-26-27\.pdf$/);
		let p = pages(r.bytes);
		// the sheet (two pages: the list of checks runs on), a note in place of the made-up scan, the two POs
		assert.equal(p.length, 5);
		for (const want of ['Test Company Pvt. Ltd. - Tooling bill approval', 'PASSED', 'EMB-701', 'EMB-702', '1,137.75', '2,685.00', '+0.0%', 'Extraction', 'confirmed', 'Admin', 'All checks']) {
			assert.ok(p[0].includes(want), want);
		}
		assert.ok(p[1].includes('Result') && p[1].includes('GST rate and split')); // the header row again, then the rest
		assert.ok(p[2].includes('could not be added'));
		assert.equal(p.filter((x) => x.includes('EMBOSS BLOCK ORDER CONFIRMATION')).length, 2);
		assert.match((await c.get(`/invoices/${s.plate.id}/packet?inline=true`)).headers.get('content-disposition'), /^inline;/);

		r = await c.get(`/invoices/${s.die.id}/packet`);
		p = pages(r.bytes);
		const sheet = p.slice(0, p.findIndex((x) => x.includes('could not be added'))).join('\n');
		for (const want of ['PASSED WITH REMARKS', 'Extra rule agreed with prepress', 'Exceptions and the reasons written for them', '6,315.00', '+10.0%', 'DELIVERY CHARGE', 'CGST']) {
			assert.ok(sheet.includes(want), want);
		}
		assert.equal(p.filter((x) => x.includes('DIE ORDER CONFIRMATION')).length, 2);

		// made again on request; none for a held bill
		const again = await c.post(`/invoices/${s.die.id}/packet`);
		assert.equal(again.status, 200);
		assert.notEqual(again.body.packet_file, s.die.packet_file);
		assert.equal((await c.get(`/invoices/${s.foil.id}/packet`)).status, 409);
		assert.equal((await c.post(`/invoices/${s.foil.id}/packet`)).status, 409);
	});

	test('an image scan becomes a page of the packet', async () => {
		const { mergePacket } = await import('../packet.js');
		const { PDFDocument } = await import('pdf-lib');
		const sheet = Buffer.from(await (await PDFDocument.create()).save().then(async () => {
			const d = await PDFDocument.create();
			d.addPage();
			return d.save();
		}));
		const jpg = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();
		const out = await mergePacket(sheet, [jpg, 'image/jpeg'], [['DIE-9', null]]);
		const p = pages(out);
		assert.equal(p.length, 3);
		assert.ok(!p[1].includes('could not be added'));
		assert.ok(p[2].includes('DIE-9: no PO in the portal'));
	});

	test('held bills, pending orders, exceptions', async () => {
		const held = (await c.get('/reports/held')).body;
		assert.deepEqual(held.rows.map((r) => r.invoice_no), ['GF/26-27/412']);
		assert.ok(held.rows[0].failed.includes('Rates match the rate card (line 1)'));
		assert.equal(held.rows[0].waiting_for, 'reason');
		assert.equal(held.link, '/bills/');

		const pending = (await c.get('/reports/pending')).body;
		assert.deepEqual(pending.rows.map((r) => r.order_code), ['FOIL-72']); // the held bill leaves its order unbilled
		assert.ok(pending.rows.every((r) => r.age_days !== null));
		assert.equal(pending.summary[0].orders, 1);
		assert.equal(pending.summary[0].tentative, 7725.6);

		const exc = (await c.get('/reports/exceptions')).body;
		const withReason = exc.rows.filter((r) => r.reason);
		assert.equal(withReason.length, 1);
		assert.deepEqual([withReason[0].order, withReason[0].month, withReason[0].reason_by], ['DIE-1202', '2026-11', 'Admin']);
		assert.ok(exc.rows.some((r) => r.invoice_no === 'GF/26-27/412' && r.check === 'Rates match the rate card'));
		assert.ok(exc.summary.length >= 2);
	});

	test('billed against tentative, vendor spend, the date filter', async () => {
		const bvt = (await c.get('/reports/billed_vs_tentative')).body;
		const acme = bvt.rows.find((r) => r.vendor === 'Acme Dies');
		assert.deepEqual([acme.lines, acme.tentative, acme.billed, acme.variance, acme.variance_pct], [2, 4715.56, 4951.56, 236, 5]);
		const beta = bvt.rows.find((r) => r.vendor === 'Beta Plates');
		assert.deepEqual([beta.lines, beta.variance], [2, 0]);

		const spend = (await c.get('/reports/vendor_spend')).body;
		assert.deepEqual(spend.summary, [{ vendor: 'Acme Dies', billed: 4951.56 }, { vendor: 'Beta Plates', billed: 2275.5 }]);
		assert.deepEqual((await c.get('/reports/vendor_spend?date_from=2026-10-01&date_to=2026-10-31')).body.rows, []);
		assert.equal((await c.get('/reports/vendor_spend?date_from=31-10-2026')).status, 422);
		assert.equal((await c.get('/reports/nothing')).status, 404);
	});

	test('tooling cost per job, repeat dies', async () => {
		assert.equal((await c.get('/reports/job_cost')).status, 422);
		const job = (await c.get('/reports/job_cost?mis=1234')).body;
		assert.deepEqual(job.rows.map((r) => r.order_code), ['EMB-701']);
		assert.equal(job.totals.billed, 1137.75);
		assert.equal(job.title, 'Tooling cost for 1234');

		await c.post('/orders', await dieBody(c, { repeat_of: 1201 }));
		const rd = (await c.get('/reports/repeat_dies')).body;
		assert.deepEqual([rd.rows[0].die, rd.rows[0].orders, rd.rows[0].repeats], [1201, 2, 1]);
		assert.equal(rd.rows[0].dates, '26/11/26, 26/11/26');
	});

	test('every report exports to Excel, with a Summary tab where it has one', async () => {
		for (const name of ['pending', 'held', 'exceptions', 'billed_vs_tentative', 'vendor_spend', 'repeat_dies']) {
			const r = await c.get(`/reports/${name}?format=xlsx`);
			assert.equal(r.status, 200, name);
			assert.ok((await workbook(r.bytes)).worksheets[0].rowCount >= 1, name);
		}
		const wb = await workbook((await c.get('/reports/pending?format=xlsx')).bytes);
		assert.deepEqual(wb.worksheets.map((ws) => ws.name), ['Pending invoice', 'Summary']);
		const ws = wb.worksheets[0];
		assert.equal(ws.getCell(1, 1).value, 'Tool type');
		assert.equal(ws.getCell(1, 1).font.bold, true);
		assert.ok(ws.getCell(2, 5).value instanceof Date); // the order date is a real date
		assert.equal(ws.getCell(2, 5).numFmt, 'DD/MM/YYYY');
		assert.equal(ws.getCell(2, 8).numFmt, '#,##0.00');
		const job = await workbook((await c.get('/reports/job_cost?mis=1234&format=xlsx')).bytes);
		assert.equal(job.worksheets[0].getCell(5, 1).value, 'Total'); // header, one row, a gap, header again, the totals
		assert.equal((await c.get('/reports/pending?format=pdf')).status, 422);
	});

	test('the register in the old sheet layout', async () => {
		const r = await c.get('/reports/register.xlsx');
		assert.equal(r.status, 200);
		const wb = await workbook(r.bytes);
		assert.deepEqual(wb.worksheets.map((ws) => ws.name), ['DIE ORDER DATA', 'EMBOSS BLOCK ORDER', 'FOIL BLOCK ORDER DATA']);
		const die = wb.getWorksheet('DIE ORDER DATA');
		assert.deepEqual(die.getRow(1).values.slice(1, 6), ['Die No', 'Date', 'Particulars', 'Ups', 'Job Dimension']);
		const rows = {};
		die.eachRow((row, n) => { if (n > 1) rows[String(row.getCell(1).value)] = row; });
		assert.ok(rows['1201(RPT ORDER 1)']);
		const r1202 = rows['1202'];
		assert.deepEqual([r1202.getCell(20).value, r1202.getCell(21).value, r1202.getCell(14).value], ['A-101/26-27', 2593.78, 'Yes']);
		assert.equal(r1202.getCell(5).value, '50X28X87');
		const emb = wb.getWorksheet('EMBOSS BLOCK ORDER');
		assert.deepEqual([emb.getCell(2, 1).value, emb.getCell(2, 11).value], [701, 'B-0055/26-27']);
		assert.equal((await c.get('/reports')).body.length, 9);
	});
});

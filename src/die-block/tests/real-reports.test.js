/**
 * The approval packet and the reports on the real sample bills, scans, keylines
 * and rate cards. Everything real is read from tests/fixtures/private (kept out
 * of git); without it these tests are skipped.
 */

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startPortal, form, REAL, SKIP_REAL } from './helpers.js';
import { upload, vendorId } from './order-helpers.js';
import { reader, noReader, bodyFrom } from './bill-helpers.js';
import { openPdf, getText } from '../measure/pdf.js';

const have = REAL && REAL.has('bills.json') && REAL.expected.reports;
const SKIP = SKIP_REAL || (!have && 'real report expectations not present');
const B = have ? JSON.parse(REAL.file('bills.json').toString('utf8')) : {};
const X = have ? REAL.expected.reports : {};
const V = have ? REAL.expected.vendors : {};

const pages = (data) => {
	const doc = openPdf(data);
	return Array.from({ length: doc.countPages() }, (_, i) => getText(doc.loadPage(i)));
};

describe('real packet and reports', { skip: SKIP }, () => {
	let t;
	let c;
	let savedSeed;
	const s = {};

	async function dieOrder(no, date, repeat = false) {
		const up = await upload(c, 'die', REAL.file(`dies/die_${no}.pdf`), `die_${no}.pdf`);
		const m = up.measurement;
		const r = await c.post('/orders', {
			tool_type: 'die', order_date: date, vendor_id: await vendorId(c, V.die), spec: { wood_size: REAL.expected.wood_size }, description: `DIE_${no}_TEST`,
			main_pdf: up.file_id, figures: { total_in: m.total_in, perforation_in: m.perforation_in }, ...(repeat ? { repeat_of: no } : { tool_no: no, number_edited: true }),
		});
		assert.equal(r.status, 200, r.text);
		return r.body;
	}

	async function bill(vendor, key) {
		reader(B[key]);
		const [file, type] = X.scans[key];
		const r = await c.post('/invoices', form({ vendor_id: await vendorId(c, vendor) }, { data: REAL.file(file), name: file.split('/').pop(), type }));
		assert.equal(r.status, 200, r.text);
		return (await c.post(`/invoices/${r.body.id}/confirm`, bodyFrom(r.body))).body;
	}

	before(async () => {
		savedSeed = process.env.DIE_BLOCK_SEED_FILE;
		process.env.DIE_BLOCK_SEED_FILE = `${REAL.dir}seed.json`;
		t = await startPortal();
		c = t.client();
		await c.login();
		const [no, job, date] = X.setup.plate;
		const up = await upload(c, 'emboss_block', REAL.file(`blocks/emboss_${no}_${job}.pdf`));
		const r = await c.post('/orders', {
			tool_type: 'emboss_block', order_date: date, tool_no: no, number_edited: true, job_code: job, vendor_id: await vendorId(c, V.emboss),
			spec: { width_cm: up.measurement.width_cm, height_cm: up.measurement.height_cm }, description: `${job}_TEST_EMBOSS BLOCK`, main_pdf: up.file_id,
		});
		assert.equal(r.status, 200, r.text);
		s.plate = await bill(V.emboss, 'plate_bill_2');

		for (const n of X.setup.dies_a[0]) await dieOrder(n, X.setup.dies_a[1]);
		const held = await bill(V.die, 'die_bill_1');
		const key = held.checks.find((ch) => !ch.passed).key;
		s.die = (await c.post(`/invoices/${held.id}/reasons`, { reasons: { [key]: X.reason } })).body;

		for (const n of X.setup.dies_b[0]) await dieOrder(n, X.setup.dies_b[1]);
		s.held = await bill(V.die, 'die_bill_2');
		noReader();
	});
	after(async () => {
		process.env.DIE_BLOCK_SEED_FILE = savedSeed;
		noReader();
		await t?.stop();
	});

	test('packets', async () => {
		assert.equal(s.plate.status, 'passed');
		let r = await c.get(`/invoices/${s.plate.id}/packet`);
		assert.ok(r.headers.get('content-disposition').includes(encodeURIComponent(X.packet_plate.name)));
		let p = pages(r.bytes);
		assert.equal(p.length, X.packet_plate.pages); // the sheet, the scan (a photo, one page), the PO
		for (const want of X.packet_plate.texts) assert.ok(p[0].includes(want), want);
		assert.ok(p[p.length - 1].includes(X.packet_plate.po_text));

		r = await c.get(`/invoices/${s.die.id}/packet`);
		p = pages(r.bytes);
		const all = p.join('\n');
		for (const want of X.packet_die.texts) assert.ok(all.includes(want), want);
		assert.equal(p.filter((x) => x.includes(X.packet_die.po_text)).length, X.packet_die.po_count);

		assert.equal((await c.get(`/invoices/${s.held.id}/packet`)).status, 409);
	});

	test('reports', async () => {
		const rep = async (name, q = '') => (await c.get(`/reports/${name}${q}`)).body;
		const held = await rep('held');
		assert.deepEqual(held.rows.map((r) => r.invoice_no), [X.held.invoice_no]);
		assert.ok(held.rows[0].failed.includes(X.held.failed));

		const pending = await rep('pending');
		assert.deepEqual(pending.rows.map((r) => r.order_code).sort(), X.pending_codes);
		assert.equal(pending.summary[0].orders, X.pending_codes.length);

		const exc = await rep('exceptions');
		const reasons = exc.rows.filter((r) => r.reason);
		assert.deepEqual([reasons[0].order, reasons[0].month], [X.exceptions.reason_order, X.exceptions.month]);
		assert.ok(exc.rows.some((r) => r.invoice_no === X.held.invoice_no && r.check === X.exceptions.check));

		const bvt = await rep('billed_vs_tentative');
		const dieRow = bvt.rows.find((r) => r.vendor === V.die);
		assert.deepEqual([dieRow.lines, dieRow.billed], [X.bvt.lines, X.bvt.billed]);
		assert.ok(dieRow.variance > 0);

		const spend = await rep('vendor_spend');
		assert.deepEqual(spend.summary.map((r) => [r.vendor, r.billed]).sort(), [...X.spend].sort());
		assert.deepEqual((await rep('vendor_spend', '?date_from=2026-10-01&date_to=2026-10-31')).rows, []);

		const job = await rep('job_cost', `?mis=${X.job.mis}`);
		assert.deepEqual(job.rows.map((r) => r.order_code), X.job.codes);
		assert.equal(job.totals.billed, X.job.billed);
	});

	test('repeat dies and the register in the sheet layout', async () => {
		const [die, date] = X.setup.repeat;
		await dieOrder(die, date, true);
		const rd = (await c.get('/reports/repeat_dies')).body;
		assert.deepEqual([rd.rows[0].die, rd.rows[0].orders, rd.rows[0].repeats], [die, 2, 1]);

		const wb = new ExcelJS.Workbook();
		await wb.xlsx.load((await c.get('/reports/register.xlsx')).bytes);
		const rows = {};
		wb.getWorksheet('DIE ORDER DATA').eachRow((row, n) => { if (n > 1) rows[String(row.getCell(1).value)] = row; });
		assert.ok(rows[X.register.repeat_key]);
		const r = rows[X.register.die];
		assert.deepEqual([r.getCell(20).value, r.getCell(21).value, r.getCell(14).value], [X.register.die_invoice, X.register.die_value, 'Yes']);
		const emb = wb.getWorksheet('EMBOSS BLOCK ORDER');
		assert.deepEqual([emb.getCell(2, 1).value, emb.getCell(2, 11).value], [X.register.emboss_no, X.register.emboss_invoice]);
	});
});

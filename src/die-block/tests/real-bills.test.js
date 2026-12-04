/**
 * The spec's acceptance tests on the five real sample bills, with the real rate
 * cards, keylines and artwork. Everything real (bills, figures, vendor names) is
 * read from tests/fixtures/private, which is kept out of git; without it these
 * tests are skipped.
 */

import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal, REAL, SKIP_REAL } from './helpers.js';
import { upload, vendorId, makeUser } from './order-helpers.js';
import { reader, noReader, uploadBill, bodyFrom, failed, hasFailed } from './bill-helpers.js';
import { setClaudeClientForTests } from '../../lib/claude.js';
import { claudeExtract, SCHEMA, ExtractionError } from '../bills/extract.js';

const have = REAL && REAL.has('bills.json') && REAL.expected.bills;
const SKIP = SKIP_REAL || (!have && 'bills.json not present');
const B = have ? JSON.parse(REAL.file('bills.json').toString('utf8')) : {};
const X = have ? REAL.expected.bills : {};
const V = have ? REAL.expected.vendors : {};

describe('real sample bills', { skip: SKIP }, () => {
	let t;
	let savedSeed;
	before(async () => {
		savedSeed = process.env.DIE_BLOCK_SEED_FILE;
		process.env.DIE_BLOCK_SEED_FILE = `${REAL.dir}seed.json`; // the real vendors and rate cards
		t = await startPortal();
	});
	after(async () => {
		process.env.DIE_BLOCK_SEED_FILE = savedSeed;
		noReader();
		await t?.stop();
	});
	beforeEach(async () => {
		noReader();
		await t.reset();
	});

	async function dieOrder(c, no, date, repeat = false) {
		const up = await upload(c, 'die', REAL.file(`dies/die_${no}.pdf`), `die_${no}.pdf`);
		const m = up.measurement;
		const body = {
			tool_type: 'die', order_date: date, vendor_id: await vendorId(c, V.die), spec: { wood_size: REAL.expected.wood_size },
			description: `DIE_${no}_TEST`, main_pdf: up.file_id, figures: { total_in: m.total_in, perforation_in: m.perforation_in },
			...(repeat ? { repeat_of: no } : { tool_no: no, number_edited: true }),
		};
		const r = await c.post('/orders', body);
		assert.equal(r.status, 200, r.text);
		return r.body;
	}

	async function blockOrder(c, kind, no, job, date) {
		const prefix = kind === 'emboss_block' ? 'emboss' : 'foil';
		const up = await upload(c, kind, REAL.file(`blocks/${prefix}_${no}_${job}.pdf`));
		const m = up.measurement;
		const spec = { width_cm: m.width_cm, height_cm: m.height_cm };
		if (kind === 'foil_block') Object.assign(spec, { pieces: m.pieces, thickness: '7 MM', metal: 'BRASS' });
		const r = await c.post('/orders', {
			tool_type: kind, order_date: date, tool_no: no, number_edited: true, job_code: job, vendor_id: await vendorId(c, kind === 'emboss_block' ? V.emboss : V.foil),
			spec, description: `${job}_TEST_${prefix.toUpperCase()} BLOCK`, main_pdf: up.file_id,
		});
		assert.equal(r.status, 200, r.text);
		return r.body;
	}

	test('a die bill held on one line, then released with a reason', async () => {
		const x = X.die_bill_1;
		const c = t.client();
		await c.login();
		const o = {};
		for (const n of x.dies) o[n] = await dieOrder(c, n, x.order_date);
		let v = await uploadBill(c, V.die, B.die_bill_1);
		assert.equal(v.status, 'draft');
		assert.equal(v.extraction.error, null);
		assert.deepEqual(v.lines.map((ln) => ln.order_id), x.dies.map((n) => o[n].id));
		assert.deepEqual(v.lines.map((ln) => ln.line_total), x.line_totals);

		let r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v));
		assert.equal(r.status, 200, r.text);
		v = r.body;
		assert.equal(v.status, 'held');
		assert.deepEqual(failed(v), [['line_variance', x.held_line]]);
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), x.variance);
		const held = x.dies[x.held_line];
		assert.equal((await c.get(`/orders/${o[held].id}`)).body.billing_status, 'unbilled'); // a held bill leaves its orders unbilled

		const key = v.checks.find((ch) => !ch.passed).key;
		r = await c.post(`/invoices/${v.id}/reasons`, { reasons: { [key]: 'Vendor counted more perforation; agreed with prepress' } });
		v = r.body;
		assert.equal(v.status, 'passed_with_remarks');
		const got = (await c.get(`/orders/${o[x.billed.die].id}`)).body;
		assert.deepEqual([got.status, got.invoice_line_value, got.received_date, got.has_exception], ['billed', x.billed.value, x.billed.received_date, true]);
		assert.equal((await c.get(`/orders/${o[x.dies[0]].id}`)).body.invoice.invoice_no, x.invoice_no);
	});

	test('a die bill with an extra item, two open orders of one die, and an order after the bill', async () => {
		const x = X.die_bill_2;
		const c = t.client();
		await c.login();
		for (const [n, d] of x.dies) await dieOrder(c, n, d);
		const orig = await dieOrder(c, x.repeat_die, x.orig_date);
		const rep = await dieOrder(c, x.repeat_die, x.rep_date, true);
		let v = await uploadBill(c, V.die, B.die_bill_2);
		const ln = v.lines[x.pick_line];
		// two open orders of the same die: the user must pick; the default is the one dated on or before the bill
		assert.ok(ln.needs_pick);
		assert.deepEqual(ln.options, [orig.id, rep.id]);
		assert.equal(ln.order_id, orig.id);

		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'held');
		assert.deepEqual(failed(v), [['line_variance', x.pick_line], ['special_item', x.pick_line]]);
		assert.ok(v.checks.find((ch) => ch.code === 'special_item' && !ch.passed).message.includes(x.special));
		assert.equal(v.lines[x.pick_line].variance_pct, x.variance_pick_line);

		// mapping that line to the repeat ordered after the bill fails order_after_invoice
		const b = bodyFrom(v);
		b.lines[x.pick_line].order_id = rep.id;
		v = (await c.post(`/invoices/${v.id}/confirm`, b)).body;
		assert.ok(hasFailed(v, 'order_after_invoice', x.pick_line));
	});

	test('a plate bill split per order, which passes', async () => {
		const x = X.plate_bill_1;
		const c = t.client();
		await c.login();
		const o = {};
		for (const [n, job] of x.orders) o[n] = await blockOrder(c, 'emboss_block', n, job, x.order_date);
		let v = await uploadBill(c, V.emboss, B.plate_bill_1);
		assert.deepEqual(v.lines.map((ln) => [ln.line_total, ln.order_id]), x.lines.map(([total, n]) => [total, o[n].id]));
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), x.variance);
		const first = x.lines[0];
		const got = (await c.get(`/orders/${o[first[1]].id}`)).body;
		assert.equal(got.status, 'billed');
		assert.equal(got.invoice_line_value, first[0]);
		assert.ok(!got.has_exception);
	});

	test('a plate bill that passes; the same bill again is a duplicate; rejecting it', async () => {
		const x = X.plate_bill_2;
		const c = t.client();
		await c.login();
		const o = await blockOrder(c, 'emboss_block', x.order[0], x.order[1], x.order_date);
		let v = await uploadBill(c, V.emboss, B.plate_bill_2);
		assert.equal(v.lines[0].order_id, o.id);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed');
		assert.equal(v.lines[0].variance_pct, x.variance);

		let v2 = await uploadBill(c, V.emboss, B.plate_bill_2);
		assert.equal(v2.lines[0].order_id, null); // billed orders are not offered
		const b = bodyFrom(v2);
		b.lines[0].order_id = o.id;
		v2 = (await c.post(`/invoices/${v2.id}/confirm`, b)).body;
		assert.ok(hasFailed(v2, 'duplicate_invoice') && hasFailed(v2, 'already_billed', 0));
		const r = await c.post(`/invoices/${v2.id}/reject`, { reason: 'Sent twice by the vendor' });
		assert.equal(r.body.status, 'rejected');
		assert.equal((await c.get(`/orders/${o.id}`)).body.invoice_id, v.id);
	});

	test('a foil bill from another state: IGST and freight pass', async () => {
		const x = X.foil_bill;
		const c = t.client();
		await c.login();
		const o = [];
		for (const [n, job] of x.orders) o.push(await blockOrder(c, 'foil_block', n, job, x.order_date));
		let v = await uploadBill(c, V.foil, B.foil_bill);
		assert.deepEqual(v.lines.map((ln) => ln.order_id), o.map((y) => y.id));
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), x.variance);
		const codes = new Set(v.checks.map((ch) => ch.code));
		for (const code of ['gst', 'header_charge', 'line_arithmetic', 'rate_mismatch', 'invoice_arithmetic']) assert.ok(codes.has(code), code);
	});

	test('a wrong GST split, a wrong rate and bad sums are caught', async () => {
		const x = X.foil_bill;
		const c = t.client();
		await c.login();
		await blockOrder(c, 'foil_block', x.orders[0][0], x.orders[0][1], x.order_date);
		const bad = structuredClone(B.foil_bill);
		bad.lines = bad.lines.slice(0, 1);
		const { rate, ...sums } = x.bad;
		Object.assign(bad, sums);
		bad.lines[0].items[0].rate = rate;
		let v = await uploadBill(c, V.foil, bad);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		for (const [code, line] of [['gst', null], ['rate_mismatch', 0], ['line_arithmetic', 0], ['invoice_arithmetic', null]]) assert.ok(hasFailed(v, code, line), code);
	});

	test('no rate card blocks release; only the uploader posts reasons', async () => {
		const c = t.client();
		await c.login();
		await makeUser(c, 'co1@example.test', ['coordinator']);
		await makeUser(c, 'co2@example.test', ['coordinator']);
		const co1 = t.client();
		await co1.login('co1@example.test', 'password-1');
		const data = structuredClone(B.die_bill_1);
		data.lines = data.lines.slice(0, 1);
		let v = await uploadBill(co1, V.no_card, data);
		v = (await co1.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.ok(hasFailed(v, 'no_rate_card') && hasFailed(v, 'unmapped_line', 0));
		const reasons = Object.fromEntries(v.checks.filter((ch) => !ch.passed).map((ch) => [ch.key, 'A reason written here']));
		const co2 = t.client();
		await co2.login('co2@example.test', 'password-1');
		assert.equal((await co2.post(`/invoices/${v.id}/reasons`, { reasons })).status, 403);
		assert.equal((await co1.post(`/invoices/${v.id}/reasons`, { reasons })).status, 409);
	});

	test('with no reader set up, the bill is typed in by hand and passes', async () => {
		const x = X.plate_bill_2;
		const c = t.client();
		await c.login();
		const o = await blockOrder(c, 'emboss_block', x.order[0], x.order[1], x.order_date);
		const v = await uploadBill(c, V.emboss); // no fake reader and no API key
		assert.equal(v.status, 'draft');
		assert.match(v.extraction.error, /ANTHROPIC_API_KEY/);
		assert.deepEqual(v.lines, []);
		assert.ok(v.candidate_ids.includes(o.id));
		const typed = structuredClone(X.typed_plate_bill_2);
		typed.lines[0].order_id = o.id;
		const r = (await c.post(`/invoices/${v.id}/confirm`, typed)).body;
		assert.equal(r.status, 'passed', JSON.stringify(failed(r)));
		assert.ok(r.extraction.confirmed_by);
		assert.equal(r.confirmed_by_name, 'Admin');
	});

	test('the real scan types go to Claude in the right shape', async () => {
		const calls = [];
		const fake = {
			beta: { messages: { stream: (params) => ({ finalMessage: async () => { calls.push(params); return { model: params.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(B.plate_bill_2) }], usage: { input_tokens: 1, output_tokens: 1 } }; } }) } },
			messages: { stream: () => { throw new Error('the strong model takes the fallback path'); } },
		};
		const saved = process.env.ANTHROPIC_API_KEY;
		try {
			delete process.env.ANTHROPIC_API_KEY;
			await assert.rejects(claudeExtract(REAL.file(X.scans.jpg), 'image/jpeg', null), ExtractionError);
			process.env.ANTHROPIC_API_KEY = 'test-key';
			setClaudeClientForTests(fake);
			for (const [file, type, block] of [[X.scans.jpg, 'image/jpeg', 'image'], [X.scans.pdf, 'application/pdf', 'document']]) {
				const out = await claudeExtract(REAL.file(file), type, { name: V.foil }, 'Buyer Ltd.');
				assert.equal(out.invoice_no, B.plate_bill_2.invoice_no);
				const p = calls[calls.length - 1];
				assert.equal(p.content?.[0]?.type ?? p.messages[0].content[0].type, block);
				assert.equal(p.output_config.format.schema, SCHEMA);
				assert.equal(p.output_config.effort, 'high');
				assert.equal(p.fallbacks, 'default');
				assert.ok(p.betas.includes('server-side-fallback-2026-07-01'));
				const text = p.messages[0].content.at(-1).text;
				assert.ok(text.includes(V.foil) && text.includes('Buyer Ltd. (the buyer)'));
			}
		} finally {
			setClaudeClientForTests(null);
			if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = saved;
		}
	});
});

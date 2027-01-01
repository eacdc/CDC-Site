/**
 * Bills on made-up vendors, rate cards and bills (safe for a public repository):
 * read, split, map, the 13 checks, pass, hold, reasons, reject.
 */

import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal, form } from './helpers.js';
import { sampleFoil } from './samples.js';
import { vendorId, makeUser } from './order-helpers.js';
import { dieLine, DIE_BILL, PLATE_BILL, FOIL_BILL, dieOrder, plateOrders, foilOrder } from './sample-bills.js';
import { reader, noReader, uploadBill, bodyFrom, failed, hasFailed } from './bill-helpers.js';
import { invoiceSerial, normalise, classify, gstState, proposeMapping, splitPlateLines, reconcileTotals, runChecks, namedOrders, toolNumbersOf, f } from '../bills/logic.js';
import { prompt, SCHEMA, fromReader } from '../bills/extract.js';
import { TEST_CARD } from './helpers.js';
import { ObjectId } from 'mongodb';

// ---------- pure rules ----------

test('the bill serial without the year', () => {
	assert.equal(invoiceSerial('A-101/26-27'), '101');
	assert.equal(invoiceSerial('GF/26-27/412'), '412');
	assert.equal(invoiceSerial('B-0055/26-27'), '55');
	assert.equal(invoiceSerial('55'), '55');
	assert.equal(invoiceSerial('INV/2026-2027/9'), '9');
	assert.equal(invoiceSerial(''), null);
});

test('tidying what was read', () => {
	const n = normalise({ invoice_no: ' X-1 ', invoice_date: '2026-11-31', lines: [{ description: ' a ', items: [{ label: 'r', qty: '2', rate: '1,000.50', amount: '2,001.00' }, { label: 's', amount: 4 }] }], cgst: '9', total: 'Rs 10' });
	assert.equal(n.invoice_no, 'X-1');
	assert.equal(n.invoice_date, null); // not a real date
	assert.equal(n.lines[0].description, 'a');
	assert.equal(n.lines[0].items[0].rate, 1000.5);
	assert.equal(n.lines[0].line_total, 2005); // the items' sum when no total is printed
	assert.deepEqual(n.tax, { cgst: 9, sgst: 0, igst: 0 });
	assert.equal(n.total, null);
	assert.equal(f('₹ 1,200'), 1200);
});

test('classifying billed items by the rate card words', () => {
	const die = TEST_CARD['Acme Dies'];
	assert.equal(classify('2pt Cutting & Creasing', die, 4), 'rule');
	assert.equal(classify('Per Forting', die, 4), null);
	assert.equal(classify('Perforation rule', die, 4), 'perforation');
	assert.equal(classify('Capsule', die, 4), 'Capsule');
	const plate = TEST_CARD['Beta Plates'];
	assert.equal(classify('Flexo Block female', plate, 1), 'female'); // "male" inside "female" does not count
	assert.equal(classify('anything', TEST_CARD['Gamma Foils'], 1), 'block'); // one priced row on a one-item card
	assert.equal(classify('anything', null, 1), null);
});

test('GST state from the GSTIN, else from the state written down', () => {
	assert.equal(gstState('19ABCDE1234F1Z5', ''), 'west bengal');
	assert.equal(gstState('27ABCDE1234F1Z5', 'ignored'), 'maharashtra');
	assert.equal(gstState('99AAAAA0000A1Z5', 'Home State'), 'home state');
	assert.equal(gstState('', ''), null);
	assert.equal(gstState('99AAAAA0000A1Z5', ''), 'code 99');
});

test('mapping never picks silently between two open orders of one die', () => {
	const inv = { invoice_date: '2026-11-20', po_numbers: [], lines: [{ description: 'DIE_1201_X', items: [] }] };
	const cands = [
		{ _id: 'b', order_code: 'DIE-1201-R1', tool_type: 'die', tool_no: 1201, order_date: '2026-11-25', repeat_no: 1 },
		{ _id: 'a', order_code: 'DIE-1201', tool_type: 'die', tool_no: 1201, order_date: '2026-11-10', repeat_no: 0 },
	];
	proposeMapping(inv, cands);
	assert.equal(inv.lines[0].order_id, 'a'); // the one dated on or before the bill
	assert.ok(inv.lines[0].needs_pick);
	assert.deepEqual(inv.lines[0].options, ['a', 'b']);
});

test('a line names an order by the tool number, not by the job or MIS number of another tool', () => {
	const orders = [
		{ order_code: 'DIE-3101', tool_type: 'die', tool_no: 3101, mis_numbers: ['50101'] },
		{ order_code: 'FILM-3101', tool_type: 'film', tool_no: 3101 },
		{ order_code: 'DIE-2900', tool_type: 'die', tool_no: 2900, mis_numbers: ['50101'] },
	];
	const ln = { description: 'DIE_3101_MIS_50101_SAMPLE CARTON_240X110X180_2 UPS_' };
	assert.deepEqual(toolNumbersOf(ln), [3101]);
	assert.deepEqual(namedOrders(ln, orders).map((o) => o.order_code), ['DIE-3101']);
	assert.deepEqual(namedOrders({ description: 'C-DIE-12-R1' }, [{ order_code: 'C-DIE-12-R1', tool_type: 'com_die', tool_no: 12 }]).length, 1);
	assert.deepEqual(toolNumbersOf({ description: 'SAMPLE CARTON 240X110' }), []);
	assert.deepEqual(namedOrders({ description: 'EP-7 SAMPLE CARTON' }, [{ order_code: 'EP-7', tool_type: 'ep', tool_no: 7 }, { order_code: 'DIE-7', tool_type: 'die', tool_no: 7 }]).map((o) => o.order_code), ['EP-7']);
});

test('an order placed after the bill is not proposed on its own', () => {
	const inv = { invoice_date: '2026-11-17', po_numbers: [], lines: [{ description: '1201-1_50808_SAMPLE FOIL', items: [] }] };
	proposeMapping(inv, [{ _id: 'late', order_code: 'FOIL-9', tool_type: 'foil_block', tool_no: 9, order_date: '2026-11-24', mis_numbers: ['50808'], job_code: '1300-1' }]);
	assert.equal(inv.lines[0].order_id ?? null, null);
	assert.ok(!inv.lines[0].needs_pick);
});

test('a bill that prints its amount before tax without the freight, and no round-off', () => {
	const bill = () => normalise({
		invoice_no: 'X/1', invoice_date: '2026-11-17',
		lines: [{ description: 'a', items: [{ label: 'block', amount: 1000.4 }] }, { description: 'b', items: [{ label: 'block', amount: 1000.4 }] }],
		header_charges: [{ label: 'Fright', amount: 200 }], taxable_value: 2000.8, igst: 396.14, round_off: null, total: 2597,
	});
	let inv = bill();
	const notes = reconcileTotals(inv);
	assert.equal(inv.taxable_value, 2200.8);
	assert.equal(inv.round_off, 0.06);
	assert.equal(notes.length, 2);
	assert.match(notes[0], /leaves out Fright/);

	inv = bill();
	inv.total = 2400; // does not add up either way: left for the checks to flag
	assert.deepEqual(reconcileTotals(inv), []);
	assert.equal(inv.taxable_value, 2000.8);

	inv = bill();
	inv.taxable_value = 2200.8; // already includes the freight
	inv.round_off = 0.06;
	assert.deepEqual(reconcileTotals(inv), []);
});

test('a plate bill that does not add up is not split', () => {
	const inv = normalise(structuredClone(PLATE_BILL));
	inv.lines[0].line_total = 900;
	const notes = splitPlateLines(inv, TEST_CARD['Beta Plates']);
	assert.match(notes[0], /Could not split/);
	assert.equal(inv.lines.length, 2);
});

/** The plate bill with its job list and PO numbers printed another way. */
function plateBill(printed, pos) {
	const raw = structuredClone(PLATE_BILL);
	raw.lines[0].description = `Flexo Printing Blocks male 1*20.5*18.5/1*20.5*18.5 CM ${printed}`;
	raw.po_numbers = pos;
	const inv = normalise(raw);
	splitPlateLines(inv, TEST_CARD['Beta Plates']);
	return inv;
}
const plateOrder = (no, more) => ({ _id: `o${no}`, order_code: `EMB-${no}`, tool_type: 'emboss_block', tool_no: no, order_date: '2026-11-20', ...more });

test('a plate bill maps by its job numbers with or without brackets', () => {
	const byMis = [plateOrder(701, { mis_numbers: ['51234'] }), plateOrder(702, { mis_numbers: ['51268'] })];
	for (const printed of ['(51234/51268)', 'JOBS 51234/51268 CHNO 55', 'JOB NO: 51234 & 51268', 'JOBS : 51234/68 CHNO 55']) {
		const inv = plateBill(printed, []);
		proposeMapping(inv, byMis);
		assert.deepEqual(inv.lines.map((l) => l.order_id), ['o701', 'o702'], printed);
	}
	// a number for each size or none: three jobs for two sizes cannot be told apart
	const inv = plateBill('JOBS 51234/51268/51299', []);
	proposeMapping(inv, byMis);
	assert.deepEqual(inv.lines.map((l) => l.order_id), [null, null]);
	// a whole shorter number is not a shortened one
	assert.deepEqual(plateBill('JOBS 10012/9985', []).lines.map((l) => l.job_hint), ['10012', '9985']);
});

test('a plate bill maps by its PO numbers, unless the job number is another job', () => {
	for (const [printed, pos] of [['PO NO 701 TO 702', []], ['PO NOS 701/702', []], ['', ['701 TO 702']], ['', ['701', '702']]]) {
		const inv = plateBill(printed, pos);
		proposeMapping(inv, [plateOrder(701), plateOrder(702), plateOrder(703)]);
		assert.deepEqual(inv.lines.map((l) => l.order_id), ['o701', 'o702'], `${printed} ${pos}`);
	}
	const inv = plateBill('JOBS 51234/51268 PO NO 701 TO 702', []);
	proposeMapping(inv, [plateOrder(701, { mis_numbers: ['59999'] }), plateOrder(702, { mis_numbers: ['51268'] })]);
	assert.deepEqual(inv.lines.map((l) => l.order_id), [null, 'o702']);
});

test('a range of PO numbers is every number in it, never only the first', () => {
	const pos = (p) => normalise({ po_numbers: p }).po_numbers;
	assert.deepEqual(pos(['1201 TO 1203', '1203']), ['1201', '1202', '1203']);
	assert.deepEqual(pos(['1201 to 03']), ['1201', '1202', '1203']);
	assert.deepEqual(pos(['1203 TO 1201', '100 TO 900', 'CDC/FOIL-PO/12/26-27']), ['1203 TO 1201', '100 TO 900', 'CDC/FOIL-PO/12/26-27']);
	const inv = { invoice_date: '2026-11-25', po_numbers: [], lines: [{ description: 'Blocks PO NO 701 TO 703', items: [] }] };
	proposeMapping(inv, [plateOrder(701), plateOrder(702), plateOrder(703)]);
	assert.ok(!inv.lines[0].order_id);
});

test('before a line is mapped, a tool type without a rate card is no problem if the vendor has another card', () => {
	const inv = plateBill('', []);
	const card = TEST_CARD['Beta Plates'];
	const failedCards = (cards, orders = {}) => runChecks(inv, { state: 'Home State' }, cards, orders, [], {}).filter((c) => c.code === 'no_rate_card' && !c.passed).length;
	assert.equal(failedCards({ emboss_block: card, com_emboss: null }), 0);
	assert.equal(failedCards({ emboss_block: null, com_emboss: null }), 2);
	inv.lines[0].order_id = 'x'; // once mapped, the order's own type needs its card
	assert.equal(failedCards({ com_emboss: null }, { x: { ...plateOrder(1), tool_type: 'com_emboss' } }), 1);
});

test('the reading instructions name the buyer from Settings, never a built-in company', () => {
	assert.ok(prompt('Test Company Pvt. Ltd.').includes('to Test Company Pvt. Ltd. (the buyer)'));
	assert.ok(prompt('').includes('the buyer named on the bill'));
});

// ---------- through the API ----------

describe('bills through the API', () => {
	let t;
	before(async () => { t = await startPortal(); });
	after(async () => { noReader(); await t?.stop(); });
	beforeEach(async () => { noReader(); await t.reset(); });

	test('a die bill: one line held over the tolerance, released with a reason', async () => {
		const c = t.client();
		await c.login();
		const o1 = await dieOrder(c, 1201);
		const o2 = await dieOrder(c, 1202);
		let v = await uploadBill(c, 'Acme Dies', DIE_BILL);
		assert.equal(v.status, 'draft');
		assert.equal(v.extraction.error, null);
		assert.deepEqual(v.lines.map((ln) => ln.order_id), [o1.id, o2.id]); // matched on the die number
		assert.deepEqual(v.lines.map((ln) => ln.line_total), [2357.78, 2593.78]);
		assert.ok(v.candidate_ids.includes(o1.id));

		let r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v));
		assert.equal(r.status, 200, r.text);
		v = r.body;
		assert.equal(v.status, 'held');
		assert.deepEqual(failed(v), [['line_variance', 1]]);
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), [0, 10]);
		assert.match(v.checks.find((ch) => !ch.passed).message, /Billed 2,593\.78 is \+10\.0% against the tentative 2,357\.78 \(allowed up to \+7%\)/);
		assert.equal((await c.get(`/orders/${o2.id}`)).body.billing_status, 'unbilled');
		assert.equal((await c.get('/invoices?status=held')).body.length, 1);

		const key = v.checks.find((ch) => !ch.passed).key;
		assert.equal((await c.post(`/invoices/${v.id}/reasons`, { reasons: { [key]: 'ok' } })).status, 422); // too short
		v = (await c.post(`/invoices/${v.id}/reasons`, { reasons: { [key]: 'Extra rule agreed with prepress' } })).body;
		assert.equal(v.status, 'passed_with_remarks');
		assert.equal(v.approved_by_name, 'Admin');
		const got = (await c.get(`/orders/${o2.id}`)).body;
		assert.deepEqual([got.status, got.invoice_line_value, got.received_date, got.has_exception, got.invoice.invoice_no], ['billed', 2593.78, '2026-11-28', true, 'A-101/26-27']);
		assert.equal((await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).status, 422); // done, and nothing was changed
	});

	test('a plate bill split per order by size and job, which passes; the same bill again is a duplicate', async () => {
		const c = t.client();
		await c.login();
		const [o701, o702] = await plateOrders(c);
		let v = await uploadBill(c, 'Beta Plates', PLATE_BILL);
		// the list a line is mapped from tells the orders apart: job, name and the billed plate size
		const brief = v.orders[v.lines[0].order_id];
		assert.deepEqual(brief.jobs, ['1234-1']);
		assert.match(brief.description, /SAMPLE_EMBOSS/);
		assert.deepEqual([brief.size_cm.w, brief.size_cm.h], v.lines[0].items[0].size_cm);
		assert.deepEqual(v.lines.map((ln) => [ln.line_total, ln.order_id]), [[1137.75, o701.id], [1137.75, o702.id]]);
		assert.match(v.notes[0], /Split into 2 lines/);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), [0, 0]);
		assert.equal((await c.get(`/orders/${o701.id}`)).body.status, 'billed');

		let v2 = await uploadBill(c, 'Beta Plates', PLATE_BILL);
		assert.deepEqual(v2.lines.map((ln) => ln.order_id), [null, null]); // billed orders are not offered
		assert.deepEqual(v2.same_bills.map((x) => [x.id, x.status]), [[v.id, 'passed']], 'the screen says it is in the portal already');
		assert.deepEqual(v.same_bills, []);
		const b = bodyFrom(v2);
		b.lines[0].order_id = o701.id;
		b.lines[1].order_id = o702.id;
		v2 = (await c.post(`/invoices/${v2.id}/confirm`, b)).body;
		assert.ok(hasFailed(v2, 'duplicate_invoice') && hasFailed(v2, 'already_billed', 0));
		const r = await c.post(`/invoices/${v2.id}/reject`, { reason: 'Sent twice by the vendor' });
		assert.equal(r.body.status, 'rejected');
		assert.equal(r.body.rejected_by_name, 'Admin');
		assert.equal((await c.get(`/orders/${o701.id}`)).body.invoice_id, v.id);
		assert.equal((await c.post(`/invoices/${v2.id}/reject`, { reason: 'again' })).status, 409);
	});

	test('a foil bill from another state: IGST and freight pass', async () => {
		const c = t.client();
		await c.login();
		const o = await foilOrder(c);
		let v = await uploadBill(c, 'Gamma Foils', FOIL_BILL);
		assert.equal(v.lines[0].order_id, o.id); // the PO number printed on the line
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		assert.deepEqual(v.lines.map((ln) => ln.variance_pct), [0]);
		const codes = new Set(v.checks.map((ch) => ch.code));
		for (const code of ['gst', 'header_charge', 'line_arithmetic', 'rate_mismatch', 'invoice_arithmetic', 'special_item']) assert.ok(codes.has(code), code);
	});

	test('a wrong rate, wrong sums, a wrong GST split and charges the card does not allow are caught', async () => {
		const c = t.client();
		await c.login();
		await foilOrder(c);
		const bad = structuredClone(FOIL_BILL);
		bad.lines[0].items[0].rate = 12;
		Object.assign(bad, { cgst: 740.3, sgst: 740.3, igst: 0, total: 9999 });
		bad.header_charges = [{ label: 'FREIGHT', amount: 1500 }, { label: 'Packing', amount: 100 }];
		let v = await uploadBill(c, 'Gamma Foils', bad);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		for (const [code, line] of [['rate_mismatch', 0], ['line_arithmetic', 0], ['gst', null], ['invoice_arithmetic', null]]) assert.ok(hasFailed(v, code, line), code);
		const charges = v.checks.filter((ch) => ch.code === 'header_charge' && !ch.passed).map((ch) => ch.message);
		assert.equal(charges.length, 2);
		assert.ok(charges.some((m) => m.includes('above the allowed 1,000.00')) && charges.some((m) => m.includes('not a charge the rate card allows')));
	});

	test('an item the estimate does not cover, an unmapped line, and an order dated after the bill', async () => {
		const c = t.client();
		await c.login();
		const o = await dieOrder(c, 1201);
		const bill = structuredClone(DIE_BILL);
		bill.lines = [dieLine(1201, 300), { description: 'Something else', items: [{ label: 'Repair', qty: 1, unit: null, rate: 100, amount: 100, size_cm: null }], line_total: 100 }];
		bill.lines[0].items.push({ label: 'Capsule', qty: 2, unit: 'Pcs', rate: 15, amount: 30, size_cm: null });
		bill.invoice_date = '2026-11-20'; // before the order (26 Nov)
		let v = await uploadBill(c, 'Acme Dies', bill);
		assert.equal(v.lines[0].order_id, o.id);
		assert.equal(v.lines[1].order_id, null);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.ok(hasFailed(v, 'special_item', 0) && hasFailed(v, 'unmapped_line', 1) && hasFailed(v, 'order_after_invoice', 0));
		assert.match(v.checks.find((ch) => ch.code === 'special_item' && !ch.passed).message, /Capsule/);
	});

	test('no rate card blocks release; only the uploader posts reasons; prepress cannot upload', async () => {
		const c = t.client();
		await c.login();
		await makeUser(c, 'co1@example.test', ['coordinator']);
		await makeUser(c, 'co2@example.test', ['coordinator']);
		await makeUser(c, 'pp@example.test', ['prepress']);
		const co1 = t.client();
		await co1.login('co1@example.test', 'password-1');
		const bill = structuredClone(DIE_BILL);
		bill.lines = bill.lines.slice(0, 1);
		let v = await uploadBill(co1, 'Delta Tools', bill);
		v = (await co1.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.ok(hasFailed(v, 'no_rate_card') && hasFailed(v, 'unmapped_line', 0));
		assert.ok(v.checks.find((ch) => ch.code === 'no_rate_card').blocking);
		const reasons = Object.fromEntries(v.checks.filter((ch) => !ch.passed).map((ch) => [ch.key, 'A reason written here']));
		const co2 = t.client();
		await co2.login('co2@example.test', 'password-1');
		assert.equal((await co2.post(`/invoices/${v.id}/reasons`, { reasons })).status, 403);
		assert.equal((await co1.post(`/invoices/${v.id}/reasons`, { reasons })).status, 409);

		const pp = t.client();
		await pp.login('pp@example.test', 'password-1');
		const r = await pp.post('/invoices', form({ vendor_id: await vendorId(c, 'Acme Dies') }, { data: Buffer.from('x'), name: 'bill.jpg', type: 'image/jpeg' }));
		assert.equal(r.status, 403);
	});

	test('with no reader set up the bill is typed in by hand; a PDF scan gets page pictures', async () => {
		const c = t.client();
		await c.login();
		const [o] = await plateOrders(c);
		let v = await uploadBill(c, 'Beta Plates'); // no fake reader, no API key
		assert.equal(v.status, 'draft');
		assert.match(v.extraction.error, /ANTHROPIC_API_KEY/);
		assert.deepEqual(v.lines, []);
		assert.ok(v.candidate_ids.includes(o.id));
		const typed = {
			invoice_no: 'B-60/26-27', invoice_date: '2026-11-25', po_numbers: ['701'],
			lines: [{ description: 'Plate 20.5 x 18.5 cm (1234)', order_id: o.id, line_total: 1137.75, items: [{ label: 'Male plate', qty: 379.25, rate: 1, amount: 379.25 }, { label: 'Female plate', qty: 379.25, rate: 2, amount: 758.5 }] }],
			header_charges: [], taxable_value: 1137.75, cgst: 102.4, sgst: 102.4, igst: 0, round_off: 0.45, total: 1343.0,
		};
		assert.equal((await c.put(`/invoices/${v.id}`, { ...typed, invoice_no: '' })).status, 422);
		v = (await c.put(`/invoices/${v.id}`, typed)).body;
		assert.equal(v.status, 'draft');
		assert.equal(v.lines[0].order_id, o.id);
		v = (await c.post(`/invoices/${v.id}/confirm`, typed)).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		assert.ok(v.extraction.confirmed_by);
		assert.equal(v.confirmed_by_name, 'Admin');

		// a PDF scan is kept, with a picture of each page for the screen
		const r = await c.post('/invoices', form({ vendor_id: await vendorId(c, 'Beta Plates') }, { data: await sampleFoil(), name: 'bill.pdf', type: 'application/pdf' }));
		assert.equal(r.status, 200, r.text);
		assert.equal(r.body.scan_type, 'application/pdf');
		assert.equal(r.body.scan_pages.length, 1);
		const png = await c.get(`/files/${r.body.scan_pages[0]}`);
		assert.equal(png.bytes.subarray(0, 4).toString('hex'), '89504e47');
		const bad = await c.post('/invoices', form({ vendor_id: await vendorId(c, 'Beta Plates') }, { data: Buffer.from('x'), name: 'bill.txt', type: 'text/plain' }));
		assert.equal(bad.status, 422);
	});

	test('the reader failing never loses the upload; reading again', async () => {
		const c = t.client();
		await c.login();
		const { setExtractor } = await import('../bills/extract.js');
		setExtractor(async () => { throw new Error('network down'); });
		let v = await uploadBill(c, 'Gamma Foils');
		assert.equal(v.status, 'draft');
		assert.match(v.extraction.error, /network down/);
		reader(FOIL_BILL);
		v = (await c.post(`/invoices/${v.id}/extract`)).body;
		assert.equal(v.extraction.error, null);
		assert.equal(v.invoice_no, 'GF/26-27/412');
		const all = (await c.get('/invoices')).body;
		assert.equal(all.length, 1);
		assert.equal(all[0].vendor_name, 'Gamma Foils');
	});

	test('bills are read in a queue: the upload answers at once, two are read at a time, the rest wait their turn', async () => {
		const c = t.client();
		await c.login();
		const { setExtractor } = await import('../bills/extract.js');
		const { drain } = await import('../bills/queue.js');
		let started = 0;
		let open;
		const gate = new Promise((r) => { open = r; });
		setExtractor(async () => { started += 1; await gate; return structuredClone(FOIL_BILL); });
		const vid = await vendorId(c, 'Gamma Foils');
		const up = () => c.post('/invoices', form({ vendor_id: vid }, { data: Buffer.from([0xff, 0xd8, 0xff, 0x20]), name: 'bill.jpg', type: 'image/jpeg' }), { noWait: true });
		const ids = [];
		for (let i = 0; i < 3; i += 1) {
			const r = await up(); // answers while the reader is still busy
			assert.equal(r.status, 200, r.text);
			assert.equal(r.body.status, 'draft');
			assert.equal(r.body.invoice_no, null);
			ids.push(r.body.id);
		}
		for (let i = 0; i < 50 && started < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(started, 2); // two at a time
		const list = (await c.get('/invoices')).body;
		const state = Object.fromEntries(list.map((x) => [x.id, [x.read_state, x.queue_position]]));
		assert.deepEqual(state[ids[0]], ['reading', null]);
		assert.deepEqual(state[ids[1]], ['reading', null]);
		assert.deepEqual(state[ids[2]], ['queued', 1]); // the oldest waits first
		const one = (await c.get(`/invoices/${ids[2]}`)).body;
		assert.equal(one.read_state, 'queued');
		assert.equal(one.queue_position, 1);
		// a bill still being read cannot be changed, confirmed or read again yet
		assert.equal((await c.put(`/invoices/${ids[0]}`, { invoice_no: 'X' })).status, 409);
		assert.equal((await c.post(`/invoices/${ids[0]}/confirm`, {})).status, 409);
		assert.equal((await c.post(`/invoices/${ids[2]}/extract`, undefined, { noWait: true })).status, 409);
		open();
		await drain();
		for (const id of ids) {
			const v = (await c.get(`/invoices/${id}`)).body;
			assert.equal(v.read_state, 'done');
			assert.equal(v.invoice_no, 'GF/26-27/412');
		}
		assert.equal(started, 3);
	});

	test('a bill the reader cannot read shows as failed; one left half-read by a stopped server is read again', async () => {
		const c = t.client();
		await c.login();
		const { setExtractor } = await import('../bills/extract.js');
		const { sweep, drain } = await import('../bills/queue.js');
		setExtractor(async () => { throw new Error('network down'); });
		const v = await uploadBill(c, 'Gamma Foils');
		assert.equal(v.read_state, 'failed');
		const row = (await c.get('/invoices')).body.find((x) => x.id === v.id);
		assert.equal(row.read_state, 'failed');
		assert.match(row.read_error, /network down/);

		// the server stopped while reading it: after a while it goes back in the queue
		reader(FOIL_BILL);
		await t.db.collection('invoices').updateOne({ _id: new ObjectId(v.id) },
			{ $set: { read_state: 'reading', read_started_at: new Date(Date.now() - 10 * 60_000) } });
		await sweep();
		await drain();
		const again = (await c.get(`/invoices/${v.id}`)).body;
		assert.equal(again.read_state, 'done');
		assert.equal(again.invoice_no, 'GF/26-27/412');
	});
});

test('the reader schema stays within the API limit of 16 union-typed fields, and blanks come back as null', () => {
	let unions = 0;
	(function walk(s) {
		if (!s || typeof s !== 'object') return;
		if (Array.isArray(s.anyOf) || Array.isArray(s.type)) unions += 1;
		for (const v of Object.values(s)) walk(v);
	})(SCHEMA);
	assert.ok(unions <= 16, `${unions} union-typed fields`);

	const out = fromReader({
		vendor_name: 'Acme Dies', vendor_gstin: '', vendor_state: ' ', invoice_no: '7', invoice_date: null, po_numbers: [],
		lines: [{ description: 'd', line_total: 5, items: [{ label: 'a', qty: 1, unit: '', rate: 5, amount: 5, size_cm: [] }, { label: 'b', qty: 1, unit: 'pcs', rate: 1, amount: 1, size_cm: [2, 3] }] }],
		header_charges: [], taxable_value: 5, cgst: null, sgst: null, igst: null, round_off: null, total: 5,
	});
	assert.deepEqual([out.vendor_name, out.vendor_gstin, out.vendor_state, out.invoice_no], ['Acme Dies', null, null, '7']);
	assert.deepEqual(out.lines[0].items.map((i) => [i.unit, i.size_cm]), [[null, null], ['pcs', [2, 3]]]);
});

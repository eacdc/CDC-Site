/** One PO with several tools: numbers, the shared PO, edits, cancels, bills and the FMS (made-up data). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal } from './helpers.js';
import { dieBody, vendorId, makeUser } from './order-helpers.js';
import { uploadBill, bodyFrom, failed } from './bill-helpers.js';
import { openPdf, getText } from '../measure/pdf.js';
import { proposeMapping } from '../bills/logic.js';
import { setStorage } from '../storage.js';

let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

function pdf(data) {
	const doc = openPdf(data);
	return { pages: doc.countPages(), text: Array.from({ length: doc.countPages() }, (_, i) => getText(doc.loadPage(i))).join('\n') };
}

const SHARED = ['tool_type', 'order_date', 'vendor_id', 'plan_date', 'mis_numbers', 'product', 'job_code'];
/** Two identical dies and a third with another machine and size. */
async function setBody(c, over = {}) {
	const b = await dieBody(c, { job_code: '1201-1', plan_date: '2026-11-30' });
	const shared = { plant: 'kolkata', drop_off: 'Panchla', ...Object.fromEntries(SHARED.map((k) => [k, b[k]])), ...over };
	const own = Object.fromEntries(Object.entries(b).filter(([k]) => !SHARED.includes(k)));
	return { shared, tools: [
		{ ...own, copies: 2 },
		{ ...own, ups: 4, dimension_mm: { l: 60, b: 30, h: 90 }, spec: { ...own.spec, machine: 'CUTTER TWO' }, figures: { total_in: 100, perforation_in: 0 }, description: 'DIE_1_SAMPLE CARTON_60X30X90_4 UPS' },
	] };
}
const orders = () => t.db.collection('orders').find().sort({ tool_no: 1 }).toArray();

test('each tool gets its own new number and one PO is made for all of them', async () => {
	const c = t.client();
	await c.login();
	const r = await c.post('/orders/set', await setBody(c));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.po_no, 'MPO-1');
	const got = r.body.orders;
	assert.deepEqual(got.map((o) => o.order_code), ['DIE-1', 'DIE-2', 'DIE-3']);
	assert.deepEqual(got.map((o) => o.description.slice(0, 6)), ['DIE_1_', 'DIE_2_', 'DIE_3_']);
	assert.deepEqual(got.map((o) => o.repeat_no), [0, 0, 0]);
	assert.equal(got[0].estimate.total, got[1].estimate.total);
	assert.notEqual(got[0].estimate.total, got[2].estimate.total);
	assert.equal(new Set(got.map((o) => o.files.po_versions[0].file_id)).size, 1);

	const po = await c.get(`/orders/${got[2].id}/po`);
	assert.match(decodeURIComponent(po.headers.get('content-disposition')), /PO MPO-1 Cutting die - JOB 1201-1/);
	const { text } = pdf(po.bytes);
	for (const want of ['MPO-1', 'Tools on this PO', '1. DIE-1', '2. DIE-2', '3. DIE-3', 'CUTTER ONE', 'CUTTER TWO', 'Please quote this PO number']) assert.ok(text.includes(want), want);
	assert.equal(text.split('Acme Dies').length, 2); // the vendor once, at the top
	assert.ok(!text.includes(String(got[0].estimate.total)));

	const mail = (await c.get(`/orders/${got[0].id}/email`)).body;
	assert.match(mail.subject, /^REQ DIE X 3 \| PO MPO-1 \|/); // different machines: no make in front
	assert.match(mail.body, /ATTACHED FILE AS DIE\./);
	assert.match(mail.body, /\n1\. DIE_1_.* \(CUTTER ONE\)\n2\. DIE_2_.* \(CUTTER ONE\)\n3\. DIE_3_.* \(CUTTER TWO\)\n/);
	const same = await setBody(c);
	same.tools = [same.tools[0]];
	const two = (await c.post('/orders/set', same)).body.orders;
	const mail2 = (await c.get(`/orders/${two[0].id}/email`)).body;
	assert.match(mail2.subject, /^REQ CUTTER DIE X 2 \|/);
	assert.ok(!mail2.body.includes('(CUTTER ONE)'));
	assert.match(mail.body, /DIE-1, DIE-2, DIE-3/);
	assert.match(mail.body, /3\. DIE_3_/);
	const zip = await c.get(`/orders/${got[0].id}/po/bundle.zip`);
	assert.equal(zip.status, 200);
	assert.ok(zip.text.includes('DIE-1, DIE-2, DIE-3 - die.pdf')); // one PDF used by all three

	const page = (await c.get(`/orders/${got[1].id}`)).body;
	assert.deepEqual(page.po_tools.map((x) => x.order_code), ['DIE-1', 'DIE-2', 'DIE-3']);
	assert.equal((await c.get('/orders?q=MPO-1')).body.total, 3);
	// the next single order carries on
	assert.equal((await c.post('/orders', await dieBody(c))).body.order_code, 'DIE-6');
});

test('a long PO runs over several pages and keeps every tool', async () => {
	const c = t.client();
	await c.login();
	const body = await setBody(c);
	body.tools[0].copies = 9;
	const r = await c.post('/orders/set', body);
	const { pages, text } = pdf((await c.get(`/orders/${r.body.orders[0].id}/po`)).bytes);
	assert.ok(pages > 1);
	for (let i = 1; i <= 10; i++) assert.ok(text.includes(`${i}. DIE-${i}`), String(i));
	assert.ok(text.includes('Please quote this PO number'));
});

test('a mistake in any tool saves nothing and takes no number', async () => {
	const c = t.client();
	await c.login();
	const cases = [
		[(b) => { b.tools[1].main_pdf = null; }, 422, /^Tool 2: Upload the main PDF/],
		[(b) => { b.tools = [{ ...b.tools[0], copies: 1 }]; }, 422, /two tools or more/],
		[(b) => { b.tools[0].copies = 30; }, 422, /At most 30/],
		[(b) => { b.tools[1].repeat_of = 1; }, 422, /next new number/],
		[(b) => { b.shared.tool_type = 'com_die'; }, 422, /one tool on each PO/],
	];
	for (const [spoil, status, msg] of cases) {
		const b = await setBody(c);
		spoil(b);
		const r = await c.post('/orders/set', b);
		assert.equal(r.status, status, r.text);
		assert.match(r.body.detail, msg);
	}
	assert.equal((await orders()).length, 0);
	// the PO cannot be stored: the orders go too
	const b = await setBody(c);
	setStorage({ put: async () => { throw new Error('storage is down'); }, get: async () => { throw new Error('storage is down'); } });
	assert.equal((await c.post('/orders/set', b)).status, 500);
	assert.equal((await orders()).length, 0); // reset() puts the working storage back before the next test
	assert.equal((await c.get('/orders/next-number?tool_type=die')).body.tool_no, 1);
});

test('the vendor and dates change on every tool; the rest only on the tool edited; the PO is made again', async () => {
	const c = t.client();
	await c.login();
	const b = await setBody(c);
	const [o1, o2, o3] = (await c.post('/orders/set', b)).body.orders;
	const { copies, ...own } = b.tools[0];
	const edit = { ...own, ...b.shared, tool_no: 1, description: o1.description };
	let r = await c.put(`/orders/${o1.id}`, { ...edit, remarks: 'Sharp edges' });
	assert.equal(r.status, 200, r.text);
	let all = await orders();
	assert.deepEqual(all.map((o) => o.files.po_versions.length), [2, 2, 2]);
	assert.deepEqual(all.map((o) => o.remarks), ['Sharp edges', '', '']);
	assert.ok(pdf((await c.get(`/orders/${o3.id}/po`)).bytes).text.includes('Sharp edges'));

	r = await c.put(`/orders/${o1.id}`, { ...edit, remarks: 'Sharp edges', plan_date: '2026-12-05', drop_off: 'Tangra' });
	all = await orders();
	assert.deepEqual(all.map((o) => [o.plan_date, o.drop_off]), Array(3).fill(['2026-12-05', 'Tangra']));
	assert.deepEqual(all.map((o) => o.files.po_versions.length), [3, 3, 3]);
	assert.equal(all[2].spec.machine, 'CUTTER TWO');

	// once a tool is billed, what they share is fixed
	await t.db.collection('orders').updateOne({ order_code: o2.order_code }, { $set: { billing_status: 'billed' } });
	r = await c.put(`/orders/${o1.id}`, { ...edit, plan_date: '2026-12-09' });
	assert.equal(r.status, 409);
	assert.match(r.body.detail, /DIE-2 on the same PO is billed/);
	assert.equal((await orders())[0].plan_date, '2026-12-05');
});

test('a cancelled or deleted tool leaves the PO', async () => {
	const c = t.client();
	await c.login();
	const [o1, o2, o3] = (await c.post('/orders/set', await setBody(c))).body.orders;
	assert.equal((await c.post(`/orders/${o1.id}/cancel`, { reason: 'Not needed' })).status, 200);
	let { text } = pdf((await c.get(`/orders/${o2.id}/po`)).bytes);
	assert.ok(!text.includes('DIE-1') && text.includes('1. DIE-2') && text.includes('2. DIE-3'));
	assert.equal((await c.del(`/orders/${o2.id}`)).status, 200);
	({ text } = pdf((await c.get(`/orders/${o3.id}/po`)).bytes));
	assert.ok(!text.includes('DIE-2') && text.includes('1. DIE-3'));
	assert.equal((await c.post(`/orders/${o3.id}/cancel`, { reason: 'Not needed' })).status, 200); // the last one
});

test('the FMS job shows Received only once every tool on the PO is in, also after an edit', async () => {
	const c = t.client();
	await c.login();
	const { setFmsWriter } = await import('../fms.js');
	const writes = [];
	setFmsWriter(async (x) => { writes.push(x.status); });
	const tool = (await t.db.collection('fms_tools').insertOne({ source: 'KOL_SQL', fms_id: '7', tool_type: 'die', status: 'required', plant: 'kolkata', job_no: 'J01201_26_27' })).insertedId;
	const b = await setBody(c);
	const got = (await c.post('/orders/set', b)).body.orders;
	assert.deepEqual((await orders()).map((o) => o.fms_more_tool_ids.map(String)), Array(3).fill([String(tool)]));
	const { copies, ...own } = b.tools[0];
	assert.equal((await c.put(`/orders/${got[0].id}`, { ...own, ...b.shared, tool_no: 1, remarks: 'x' })).status, 200);
	assert.deepEqual((await orders())[0].fms_more_tool_ids.map(String), [String(tool)]);
	for (const o of got) {
		assert.ok(!writes.some((s) => /received/i.test(s)));
		await c.post(`/orders/${o.id}/received`, { received: true, received_date: '2026-12-01' });
	}
	assert.match(writes.at(-1), /received/i);
	setFmsWriter(null);
});

test('bill lines find the tools of a shared PO by its number', () => {
	const o = (n, line, over = {}) => ({ _id: `o${n}`, order_code: `DIE-${n}`, tool_type: 'die', tool_no: n, order_date: '2026-11-20', job_code: '1201-1', mis_numbers: [], po_group: line ? { no: 'MPO-12', line } : undefined, ...over });
	const list = [o(12, 0), o(701, 1), o(702, 2), o(703, 0)];
	const map = (inv) => { const x = { invoice_date: '2026-11-25', po_numbers: [], ...inv, lines: inv.lines.map((description) => ({ description, items: [] })) }; proposeMapping(x, list); return x.lines; };
	// MPO-12 is not die number 12
	assert.deepEqual(map({ lines: ['CUTTING DIE PO NO MPO-12', 'CUTTING DIE MPO 12'] }).map((l) => l.order_id), ['o701', 'o702']);
	assert.deepEqual(map({ po_numbers: ['MPO-12'], lines: ['CUTTING DIE', 'CUTTING DIE'] }).map((l) => [l.order_id, l.needs_pick]), [['o701', true], ['o702', undefined]]);
	assert.deepEqual(map({ po_numbers: ['MPO-12'], lines: ['CUTTING DIE JOB NO-1201'] })[0].options, ['o701', 'o702']);
	assert.equal(map({ lines: ['DIE_702 MPO-12'] })[0].order_id, 'o702'); // its own number wins
	assert.equal(map({ lines: ['CUTTING DIE'] })[0].order_id, undefined);
});

test('a bill of a shared PO passes and its packet holds the PO once', async () => {
	const c = t.client();
	await c.login();
	await makeUser(c, 'coord@example.test', ['coordinator']);
	const got = (await c.post('/orders/set', await setBody(c))).body.orders.slice(0, 2);
	const each = got[0].estimate.total;
	const taxable = Math.round(each * 200) / 100;
	const gst = Math.round(taxable * 9) / 100;
	// one line of 2 nos, split across the two dies as the bill page sends it
	const v = await uploadBill(c, 'Acme Dies', {
		invoice_no: 'AD-1', invoice_date: '2026-12-02', po_numbers: ['MPO-1'],
		lines: [{ description: 'CUTTING DIE 2 NOS', items: [{ label: 'Cutting die', qty: 2, unit: 'nos', rate: each, amount: taxable }], line_total: taxable }],
		header_charges: [], taxable_value: taxable, cgst: gst, sgst: gst, igst: 0, round_off: 0, total: Math.round((taxable + 2 * gst) * 100) / 100,
	});
	assert.equal(v.orders[got[0].id].po_group, 'MPO-1');
	const lines = got.map((o) => ({ description: `CUTTING DIE 2 NOS [${o.order_code}]`, items: [{ label: 'Cutting die', qty: 1, unit: 'nos', rate: each, amount: each }], line_total: each, order_id: o.id, split_from: 'CUTTING DIE 2 NOS' }));
	let r = await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v, { lines }));
	assert.equal(r.status, 200, r.text);
	const bad = failed(r.body);
	assert.ok(!bad.some(([k]) => ['unmapped_line', 'already_billed', 'line_arithmetic', 'invoice_arithmetic', 'line_variance'].includes(k)), JSON.stringify(r.body.checks.filter((x) => !x.passed)));
	if (r.body.status === 'held') r = await c.post(`/invoices/${v.id}/reasons`, { reasons: Object.fromEntries(r.body.checks.filter((x) => !x.passed).map((x) => [x.key, 'Agreed with the vendor'])) });
	assert.match(r.body.status, /^passed/);
	assert.deepEqual((await orders()).map((o) => o.billing_status), ['billed', 'billed', 'unbilled']);
	const { text } = pdf((await c.get(`/invoices/${v.id}/packet`)).bytes);
	assert.equal(text.split('Please quote this PO number').length, 2);
});

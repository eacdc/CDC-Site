/** Editing a bill for 7 days after it passed (made-up vendors, bills and orders). */

import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { startPortal } from './helpers.js';
import { makeUser } from './order-helpers.js';
import { DIE_BILL, PLATE_BILL, dieOrder, plateOrders } from './sample-bills.js';
import { noReader, uploadBill, bodyFrom, failed } from './bill-helpers.js';
import { changesOf, inEditWeek, keepReasons } from '../bills/edit.js';
import * as mupdf from 'mupdf';

const DAY = 86400_000;
const pdfText = (bytes) => {
	const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
	return Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText().asText()).join('\n');
};

test('the edit week is 7 days from the first time the bill passed', () => {
	const at = new Date('2027-01-01T10:00:00Z');
	const bill = (x) => ({ status: 'passed', approved_at: at, ...x });
	assert.ok(inEditWeek(bill(), new Date(at.getTime() + 7 * DAY)));
	assert.ok(!inEditWeek(bill(), new Date(at.getTime() + 7 * DAY + 1)));
	// passed again after an edit on day 6: still counted from the first time
	assert.ok(!inEditWeek(bill({ first_passed_at: at, approved_at: new Date(at.getTime() + 6 * DAY) }), new Date(at.getTime() + 8 * DAY)));
	assert.ok(!inEditWeek(bill({ status: 'rejected' }), at));
	assert.ok(!inEditWeek({ status: 'passed' }, at));
});

test('a reason is kept only where nothing it was about has changed', () => {
	const line = { description: 'x', items: [], line_total: 100, order_id: 'o1' };
	const old = { total: 118, lines: [line], checks: [{ code: 'no_estimate', line: 0, passed: false, message: 'm', reason: 'Checked by hand' }, { code: 'gst', line: null, passed: false, message: 'g', reason: 'Agreed' }] };
	const fresh = () => [{ code: 'no_estimate', line: 0, passed: false, message: 'm', reason: null }, { code: 'gst', line: null, passed: false, message: 'g', reason: null }];
	const kept = (next) => { const c = fresh(); keepReasons(old, { ...old, ...next }, c); return c.map((x) => x.reason); };
	assert.deepEqual(kept({}), ['Checked by hand', 'Agreed']);
	assert.deepEqual(kept({ lines: [{ ...line, line_total: 900 }] }), [null, 'Agreed']); // the same message, another amount
	assert.deepEqual(kept({ total: 900 }), ['Checked by hand', null]);
	assert.deepEqual(changesOf(old, { ...old, total: 900, lines: [{ ...line, order_id: 'o2' }] }, { o1: 'DIE-1', o2: 'DIE-2' }), ['Total: 118.00 to 900.00', 'Line 1 order: DIE-1 to DIE-2']);
});

describe('editing a passed bill through the API', () => {
	let t; let c;
	before(async () => { t = await startPortal(); });
	after(async () => { noReader(); await t?.stop(); });
	beforeEach(async () => { noReader(); await t.reset(); c = t.client(); await c.login(); });

	const order = async (o) => {
		const x = (await c.get(`/orders/${o.id}`)).body;
		return [x.billing_status, x.invoice_no ?? null, x.received, x.received_date ?? null];
	};
	const age = (v, days) => t.db.collection('invoices').updateOne({ _id: new ObjectId(v.id) }, { $set: { first_passed_at: new Date(Date.now() - days * DAY) } });
	const save = (v, body, who = c) => who.post(`/invoices/${v.id}/confirm`, { ...body, revision: v.revision ?? 0 });
	async function passedPlate() {
		const orders = await plateOrders(c);
		let v = await uploadBill(c, 'Beta Plates', PLATE_BILL);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		assert.equal(v.status, 'passed', JSON.stringify(failed(v)));
		return { v, orders };
	}

	test('a corrected number and date: it passes again with a new packet marked as revised', async () => {
		const { v, orders } = await passedPlate();
		assert.equal(v.edit_week, true);
		assert.equal(new Date(v.edit_until) - new Date(v.first_passed_at), 7 * DAY);
		let r = await save(v, bodyFrom(v));
		assert.equal(r.status, 422, 'nothing changed'); assert.match(r.text, /Nothing was changed/);
		r = await save(v, bodyFrom(v, { invoice_no: 'B-0056/26-27', invoice_date: '2026-11-26' }));
		assert.equal(r.status, 200, r.text);
		const w = r.body;
		assert.deepEqual([w.status, w.revision, w.first_passed_at, w.edits[0].by_name], ['passed', 1, v.first_passed_at, 'Admin']);
		assert.deepEqual(w.edits[0].changes, ['Bill number: B-0055/26-27 to B-0056/26-27', 'Bill date: 25/11/2026 to 26/11/2026']);
		assert.deepEqual(await order(orders[0]), ['billed', 'B-0056/26-27', true, '2026-11-26']);
		const p = await c.get(`/invoices/${v.id}/packet`);
		assert.match(p.headers.get('content-disposition'), /Revised%201\.pdf/);
		assert.match(pdfText(p.bytes), /REVISION 1/);
		const log = await t.db.collection('audit_log').findOne({ entity: 'invoice', entity_id: v.id, action: 'edit_passed' });
		assert.equal(log.before.invoice_no, 'B-0055/26-27');
	});

	test('after 7 days nothing can be changed or rejected, not even by an admin', async () => {
		const { v, orders } = await passedPlate();
		await age(v, 7.01);
		const now = (await c.get(`/invoices/${v.id}`)).body;
		assert.equal(now.edit_week, false);
		let r = await save(v, bodyFrom(v, { invoice_no: 'B-9/26-27' }));
		assert.equal(r.status, 409); assert.match(r.text, /7 days/);
		r = await c.post(`/invoices/${v.id}/reject`, { reason: 'Wrong bill' });
		assert.equal(r.status, 409);
		assert.equal((await c.put(`/invoices/${v.id}`, bodyFrom(v))).status, 409);
		assert.deepEqual(await order(orders[0]), ['billed', 'B-0055/26-27', true, '2026-11-25']);
	});

	test('a bill that passed before this rule existed has its week from the approval', async () => {
		const { v, orders } = await passedPlate();
		await t.db.collection('invoices').updateOne({ _id: new ObjectId(v.id) }, { $unset: { first_passed_at: '' } });
		await t.db.collection('orders').updateMany({}, { $unset: { before_bill: '' } });
		const r = await c.post(`/invoices/${v.id}/reject`, { reason: 'The wrong bill was passed' });
		assert.equal(r.body.status, 'rejected', r.text);
		for (const o of orders) assert.deepEqual(await order(o), ['unbilled', null, false, null]);
	});

	test('a line moved to another order: the old one is open again as it was, the new one is billed', async () => {
		const [o1, o2, o3] = [await dieOrder(c, 1201), await dieOrder(c, 1202), await dieOrder(c, 1203)];
		await c.post(`/orders/${o2.id}/received`, { received: true, received_date: '2026-11-27' }); // by hand, before the bill
		let v = await uploadBill(c, 'Acme Dies', DIE_BILL);
		v = (await c.post(`/invoices/${v.id}/confirm`, bodyFrom(v))).body;
		const key = v.checks.find((ch) => !ch.passed).key;
		v = (await c.post(`/invoices/${v.id}/reasons`, { reasons: { [key]: 'Extra rule agreed with prepress' } })).body;
		assert.equal(v.status, 'passed_with_remarks');
		for (const id of [o1.id, o2.id, o3.id]) assert.ok(v.candidate_ids.includes(id), 'its own and the open orders are offered');

		// line 1 to die 1203: line 2 is untouched, so its reason stands and the bill passes again
		const b = bodyFrom(v);
		b.lines[0].order_id = o3.id;
		let w = (await save(v, b)).body;
		assert.equal(w.status, 'passed_with_remarks', JSON.stringify(failed(w)));
		assert.deepEqual(w.edits[0].changes, ['Line 1 order: DIE-1201 to DIE-1203']);
		assert.deepEqual(await order(o1), ['unbilled', null, false, null]);
		assert.deepEqual(await order(o3), ['billed', 'A-101/26-27', true, '2026-11-28']);

		// line 2's amount changed: its reason is gone, the bill is held and every order is open again
		const b2 = bodyFrom(w);
		b2.lines[1].items[0] = { ...b2.lines[1].items[0], qty: 360, amount: 1800 };
		b2.lines[1].line_total = 2657.78;
		w = (await save(w, b2)).body;
		assert.equal(w.status, 'held');
		assert.equal(w.packet_file, null);
		assert.equal((await c.get(`/invoices/${v.id}/packet`)).status, 409);
		assert.deepEqual(await order(o3), ['unbilled', null, false, null]);
		assert.deepEqual(await order(o2), ['unbilled', null, true, '2026-11-27'], 'received by hand stays');

		// long after the week it can still be finished, and then it is locked
		await age(v, 30);
		w = (await c.post(`/invoices/${v.id}/confirm`, { ...bodyFrom(v), revision: 2 })).body;
		assert.equal(w.status, 'held', 'the old amounts again, but that reason is not on the bill any more');
		w = (await c.post(`/invoices/${v.id}/reasons`, { reasons: Object.fromEntries(w.checks.filter((x) => !x.passed).map((x) => [x.key, 'Agreed again with prepress'])) })).body;
		assert.deepEqual([w.status, w.edit_week], ['passed_with_remarks', false]);
		assert.deepEqual(await order(o1), ['billed', 'A-101/26-27', true, '2026-11-28']);
		assert.equal((await save(w, bodyFrom(w, { invoice_no: 'X-1' }))).status, 409);
	});

	test('two people editing: the second one is told, nothing is lost; prepress cannot edit', async () => {
		const { v } = await passedPlate();
		await makeUser(c, 'co1@example.test', ['coordinator']);
		await makeUser(c, 'pp@example.test', ['prepress']);
		const [co, pp] = [t.client(), t.client()];
		await co.login('co1@example.test', 'password-1');
		await pp.login('pp@example.test', 'password-1');
		assert.equal((await save(v, bodyFrom(v, { invoice_no: 'B-1/26-27' }), pp)).status, 403);
		assert.equal((await save(v, bodyFrom(v, { invoice_no: 'B-2/26-27' }), co)).status, 200);
		assert.equal((await save(v, bodyFrom(v, { invoice_no: 'B-3/26-27' }))).status, 409);
		const now = (await c.get(`/invoices/${v.id}`)).body;
		const both = await Promise.all(['B-4/26-27', 'B-5/26-27'].map((no) => save(now, bodyFrom(now, { invoice_no: no }))));
		assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
	});

	test('an order on two bills goes back to the first bill when it comes off the second', async () => {
		const { v, orders } = await passedPlate();
		let w = await uploadBill(c, 'Beta Plates', { ...PLATE_BILL, invoice_no: 'B-0099/26-27' });
		const b = bodyFrom(w);
		b.lines.forEach((ln, i) => { ln.order_id = orders[i].id; });
		w = (await c.post(`/invoices/${w.id}/confirm`, b)).body;
		w = (await c.post(`/invoices/${w.id}/reasons`, { reasons: Object.fromEntries(w.checks.filter((x) => !x.passed).map((x) => [x.key, 'Billed in two parts'])) })).body;
		assert.equal(w.status, 'passed_with_remarks');
		assert.equal((await order(orders[0]))[1], 'B-0099/26-27');
		assert.equal((await c.post(`/invoices/${w.id}/reject`, { reason: 'Second bill was wrong' })).body.status, 'rejected');
		assert.deepEqual(await order(orders[0]), ['billed', 'B-0055/26-27', true, '2026-11-25']);
		assert.equal((await c.get(`/orders/${orders[0].id}`)).body.invoice_id, v.id);
	});
});

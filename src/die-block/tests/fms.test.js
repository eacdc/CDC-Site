/** Negative films, film repeats, foil job work copies and the Prepress FMS's tool lists (made-up data). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal } from './helpers.js';
import { vendorId, dieBody } from './order-helpers.js';
import { setFmsWriter, toolsForSegment, columnStatus } from '../fms.js';

let t;
const writes = [];
let failWrites = false;
before(async () => {
	t = await startPortal();
	setFmsWriter(async (a) => {
		if (failWrites) throw new Error('worklist not reachable');
		writes.push(a);
	});
});
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); writes.length = 0; failWrites = false; });

async function sqInchCard(c, vendor, toolType, rate) {
	const r = await c.post('/rate-cards', { vendor_id: await vendorId(c, vendor), tool_type: toolType, formula: 'per_sq_inch', valid_from: '2026-04-01', rates: { per_sq_inch: rate } });
	assert.equal(r.status, 200, r.text);
}

const filmOrder = async (c, over = {}) => ({
	tool_type: 'neg_film', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), job_code: 'J01234',
	description: 'J01234_SAMPLE LEAFLET', spec: { requested_by: 'Asha', sq_inch: 100 }, ...over,
});

test('a negative film is its own series, priced by its own rate card, and can be repeated like a positive film', async () => {
	const c = t.client();
	await c.login();
	await sqInchCard(c, 'Acme Dies', 'neg_film', 2);
	await sqInchCard(c, 'Acme Dies', 'film', 9);
	let r = await c.post('/orders', await filmOrder(c));
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.order_code, r.body.estimate.total], ['NFILM-1', 200], 'the negative film rate, not the positive one');
	r = await c.post('/orders', await filmOrder(c, { tool_type: 'film' }));
	assert.equal(r.body.order_code, 'FILM-1', 'positive films keep their own numbers');
	r = await c.get('/orders/repeat-source?tool_type=neg_film&tool_no=1');
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.next_repeat_no, 1);
	r = await c.post('/orders', await filmOrder(c, { repeat_of: 1, order_date: '2026-11-28' }));
	assert.equal(r.body.order_code, 'NFILM-1-R1');
	r = await c.post('/orders', await filmOrder(c, { tool_type: 'film', repeat_of: 1 }));
	assert.equal(r.body.order_code, 'FILM-1-R1');
	const e = (await c.get(`/orders/${r.body.id}/email`)).body;
	assert.equal(e.subject, 'REQ POSITIVE FILM | PO FILM-1-R1 | JOB J01234 | J01234_SAMPLE LEAFLET');
});

test('EP is ordered like a positive film, in its own series and with no rate card', async () => {
	const c = t.client();
	await c.login();
	await c.post('/vendors', { name: 'Epsilon Works', state: 'Other State', tool_types: ['ep'] });
	const card = await c.post('/rate-cards', { vendor_id: await vendorId(c, 'Epsilon Works'), tool_type: 'ep', formula: 'per_sq_inch', valid_from: '2026-04-01', rates: { per_sq_inch: 3 } });
	assert.equal(card.status, 422, 'EP has no rate');
	const ep = async (over = {}) => filmOrder(c, { tool_type: 'ep', vendor_id: await vendorId(c, 'Epsilon Works'), ...over });
	assert.equal((await c.get('/orders/next-number?tool_type=ep')).body.tool_no, 1);
	let r = await c.post('/orders', await ep());
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.order_code, r.body.estimate.total], ['EP-1', null]);
	assert.deepEqual(r.body.estimate.warnings, ['EP has no fixed rate, so no tentative value.']);
	assert.equal((await c.get(`/orders/${r.body.id}/po`)).status, 200);
	r = await c.post('/orders', await ep({ repeat_of: 1 }));
	assert.equal(r.body.order_code, 'EP-1-R1');
	assert.equal((await c.get(`/orders/${r.body.id}/email`)).body.subject, 'REQ EP | PO EP-1-R1 | JOB J01234 | J01234_SAMPLE LEAFLET');
	r = await c.get('/orders/repeat-source?tool_type=ep&tool_no=9');
	assert.equal(r.status, 404);
	assert.match(r.text, /There is no EP 9/);
	assert.equal((await setTool(t.client(), 'ep', 'required')).status, 200, 'the FMS can ask for it');
	assert.equal(writes.at(-1).status, 'Required');
});

test('foil job work is repeated as a new PO filled in from the old one', async () => {
	const c = t.client();
	await c.login();
	await c.post('/vendors', { name: 'Delta Foiling', state: 'Home State', tool_types: ['foil_work'] });
	const vendor = await vendorId(c, 'Delta Foiling');
	const body = {
		tool_type: 'foil_work', order_date: '2026-11-26', vendor_id: vendor, job_code: 'J01234_26_27', client: 'Sample Client', ups: 2,
		description: 'Sample Card', spec: { quantity: 1000, rate: 1.25 },
	};
	const first = (await c.post('/orders', body)).body;
	let r = await c.post('/orders', { ...body, copied_from: first.id });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.order_code, r.body.copied_from_code], ['FJW-26-27-2', 'FJW-26-27-1']);
	r = await c.post('/orders', { ...body, repeat_of: 1 });
	assert.equal(r.status, 422, 'no repeat number for foil job work');
	const die = (await c.post('/orders', await dieBody(c))).body;
	r = await c.post('/orders', { ...body, copied_from: die.id });
	assert.equal(r.status, 422, 'only an old foil job work PO is copied');
});

const row = { source: 'KOL_SQL', fms_id: '9001', segment: 'Packaging' };
const setTool = (c, tool_type, status, over = {}) => c.put('/fms-tools', {
	source: row.source, fms_id: row.fms_id, tool_type, status, ledgerid: 4321, username: 'Prepress One',
	job: { job_no: 'J01234_26_27', client: 'Sample Client', mis: '50808', job_name: 'SAMPLE CARTON', segment: 'Packaging', plan_date: '2026-12-01T00:00:00.000Z' },
	...over,
});

test('the FMS picks tools by segment; Create PO, received and cancel move the worklist columns', async () => {
	assert.deepEqual(toolsForSegment('Packaging'), ['die', 'emboss_block', 'foil_block', 'film', 'neg_film', 'ep', 'foil_work']);
	assert.deepEqual(toolsForSegment('Books'), ['com_die', 'com_emboss', 'com_foil', 'film', 'neg_film', 'ep', 'foil_work']);
	assert.equal(columnStatus(['ordered', 'required', 'received']), 'Required');
	assert.equal(columnStatus(['received', 'ordered']), 'Ordered');
	assert.equal(columnStatus([]), null);

	const anon = t.client(); // the FMS has no portal sign-in
	let r = await anon.post('/fms-tools/lookup', { rows: [row] });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(r.body['KOL_SQL:9001'].offer.map((x) => x.tool_type), toolsForSegment('Packaging'));
	assert.deepEqual(r.body['KOL_SQL:9001'].tools, []);

	r = await setTool(anon, 'com_die', 'required');
	assert.equal(r.status, 422, 'a commercial die is not offered on a packaging job');
	r = await setTool(anon, 'die', 'received');
	assert.equal(r.status, 422, 'received only comes from the portal');
	r = await setTool(anon, 'die', 'required');
	assert.equal(r.status, 200, r.text);
	const dieTool = r.body.tool;
	assert.equal(dieTool.status, 'required');
	r = await setTool(anon, 'foil_block', 'old');
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(writes.map((w) => [w.column, w.status, w.id, w.ledgerid]), [['die', 'Required', '9001', 4321], ['block', 'Old', '9001', 4321]]);

	// Create PO: the order form reads the job, the saved order links back
	const c = t.client();
	await c.login();
	r = await c.get(`/fms-tools/${dieTool.id}`);
	assert.deepEqual([r.body.job_no, r.body.plant, r.body.mis, r.body.plan_date], ['J01234_26_27', 'kolkata', '50808', '2026-12-01']);
	assert.equal((await anon.get(`/fms-tools/${dieTool.id}`)).status, 401, 'the pre-fill needs a portal sign-in');
	r = await c.post('/orders', await dieBody(c, { fms_tool_id: dieTool.id, tool_type: 'die' }));
	assert.equal(r.status, 200, r.text);
	const o = r.body;
	assert.deepEqual(writes.at(-1), { source: 'KOL_SQL', id: '9001', ledgerid: 4321, username: 'Prepress One', column: 'die', status: 'Ordered' });
	r = await anon.post('/fms-tools/lookup', { rows: [row] });
	const tools = Object.fromEntries(r.body['KOL_SQL:9001'].tools.map((x) => [x.tool_type, x]));
	assert.equal(tools.die.status, 'ordered');
	assert.deepEqual(tools.die.orders.map((x) => [x.order_code, x.status]), [[o.order_code, 'ordered']]);
	assert.equal(tools.foil_block.status, 'old');

	r = await setTool(anon, 'die', 'na');
	assert.equal(r.status, 409, 'a tool with a PO cannot be set back to NA from the FMS');

	const n = writes.length;
	await c.post(`/orders/${o.id}/received`, { received: true, received_date: '2026-11-28' });
	assert.deepEqual(writes.slice(n).map((w) => [w.column, w.status]), [['die', 'Received']]);
	await c.post(`/orders/${o.id}/received`, { received: false });
	assert.equal(writes.at(-1).status, 'Ordered');
	await c.post(`/orders/${o.id}/cancel`, { reason: 'Wrong die' });
	assert.equal(writes.at(-1).status, 'Required', 'with its only PO cancelled the tool is required again');

	r = await c.post('/orders', await dieBody(c, { tool_type: 'die', fms_tool_id: (await anon.post('/fms-tools/lookup', { rows: [row] })).body['KOL_SQL:9001'].tools.find((x) => x.tool_type === 'foil_block').id }));
	assert.equal(r.status, 422, 'the order must be the tool the FMS asked for');
});

test('a worklist that cannot be written is tried again on the next change', async () => {
	failWrites = true;
	const anon = t.client();
	let r = await setTool(anon, 'emboss_block', 'required');
	assert.equal(r.status, 200, 'the tool is kept even when the worklist is not reachable');
	assert.match(r.body.sync.error, /not reachable/);
	failWrites = false;
	r = await setTool(anon, 'emboss_block', 'required');
	assert.equal(r.body.sync.error, null);
	assert.deepEqual(writes.map((w) => [w.column, w.status]), [['block', 'Required']]);
});

test('a job with no job card yet: its sales order number goes to so_no, on the order, its search, PO and email', async () => {
	const anon = t.client();
	let r = await setTool(anon, 'die', 'required', { job: { job_no: 'SL00042_26_27', client: 'Sample Client', segment: 'Packaging' } });
	assert.equal(r.status, 200, r.text);
	const c = t.client();
	await c.login();
	r = await c.get(`/fms-tools/${r.body.tool.id}`);
	assert.deepEqual([r.body.job_no, r.body.so_no], [null, 'SL00042_26_27']);
	// saved before so_no existed: the SL number sat in job_no
	const { insertedId } = await t.db.collection('fms_tools').insertOne({ source: 'KOL_SQL', fms_id: '9002', tool_type: 'die', status: 'required', job_no: 'SL00043_26_27' });
	r = await c.get(`/fms-tools/${insertedId}`);
	assert.deepEqual([r.body.job_no, r.body.so_no], [null, 'SL00043_26_27']);

	await sqInchCard(c, 'Acme Dies', 'com_die', 3.5);
	r = await c.post('/orders', {
		tool_type: 'com_die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), so_no: ' sl00042_26_27 ',
		description: 'SAMPLE TRAY KEYLINE', spec: { sq_inch: 100 },
	});
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.so_no, r.body.job_code], ['SL00042_26_27', null]);
	const e = (await c.get(`/orders/${r.body.id}/email`)).body;
	assert.equal(e.subject, 'REQ DIE | PO C-DIE-1 | SO SL00042_26_27 | SAMPLE TRAY KEYLINE');
	const found = (await c.get('/orders?q=SL00042')).body;
	assert.deepEqual((found.rows ?? found).map((o) => o.so_no), ['SL00042_26_27']);
	r = await c.put(`/orders/${r.body.id}`, {
		tool_type: 'com_die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), job_code: 'J01234', so_no: 'SL00042_26_27',
		description: 'SAMPLE TRAY KEYLINE', spec: { sq_inch: 100 },
	});
	assert.equal(r.status, 200, r.text);
	assert.equal((await c.get(`/orders/${r.body.id}/email`)).body.subject, 'REQ DIE | PO C-DIE-1 | JOB J01234 | SAMPLE TRAY KEYLINE', 'the job card wins once there is one');
});

test('a job not in the ERP yet: the artwork portal\'s unordered number (UN-...) is kept with the sales order box, never as the job number', async () => {
	const anon = t.client();
	let r = await setTool(anon, 'com_die', 'required', { source: 'MONGO_UNORDERED', fms_id: '6b06d30617e3b013ae71d390', job: { job_no: 'UN-004300', segment: 'Commercial', client: 'Sample Client' } });
	assert.equal(r.status, 200, r.text);
	const c = t.client();
	await c.login();
	r = await c.get(`/fms-tools/${r.body.tool.id}`);
	assert.deepEqual([r.body.job_no, r.body.so_no], [null, 'UN-004300']);
	await sqInchCard(c, 'Acme Dies', 'com_die', 3.5);
	r = await c.post('/orders', {
		tool_type: 'com_die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'), so_no: 'UN-004300', client: 'Sample Client',
		description: 'SAMPLE TAG', spec: { sq_inch: 100 },
	});
	assert.equal(r.status, 200, r.text);
	const e = (await c.get(`/orders/${r.body.id}/email`)).body;
	assert.equal(e.subject, 'REQ DIE | PO C-DIE-1 | UN-004300 | SAMPLE TAG', 'shown as itself, not as a sales order');
	const pdf = await c.get(`/orders/${r.body.id}/po`);
	assert.match(decodeURIComponent(pdf.headers.get('content-disposition')), /PO C-DIE-1 Commercial die - UN-004300 - Sample Client - SAMPLE TAG\.pdf$/);
});

test('one-time: every positive film vendor gets negative film and copies of its film rate cards, once', async () => {
	const { migrate } = await import('../migrate.js');
	const d = t.db;
	await d.collection('migrations').deleteMany({});
	const film = (await d.collection('vendors').insertOne({ name: 'Film Vendor X', tool_types: ['film'], active: true })).insertedId;
	const other = (await d.collection('vendors').insertOne({ name: 'Die Vendor Y', tool_types: ['die'], active: true })).insertedId;
	await d.collection('rate_cards').insertOne({ vendor_id: film, tool_type: 'film', formula: 'per_sq_inch', rate: 1.5, valid_from: '2026-11-01', valid_to: null });
	await migrate(d);
	assert.deepEqual((await d.collection('vendors').findOne({ _id: film })).tool_types, ['film', 'neg_film']);
	assert.deepEqual((await d.collection('vendors').findOne({ _id: other })).tool_types, ['die']);
	const neg = await d.collection('rate_cards').find({ vendor_id: film, tool_type: 'neg_film' }).toArray();
	assert.equal(neg.length, 1);
	assert.equal(neg[0].rate, 1.5);
	assert.equal((await d.collection('migrations').findOne({ _id: 'neg_film_from_film' })).result.rate_cards_copied >= 1, true);

	// once only: an admin who takes negative film off a vendor later keeps it off
	await d.collection('vendors').updateOne({ _id: film }, { $pull: { tool_types: 'neg_film' } });
	await migrate(d);
	assert.deepEqual((await d.collection('vendors').findOne({ _id: film })).tool_types, ['film']);
	assert.equal(await d.collection('rate_cards').countDocuments({ vendor_id: film, tool_type: 'neg_film' }), 1);
});

test('one PO for a range of jobs whose ERP numbers are written J01234/26-27', async () => {
	const anon = t.client();
	const ids = {};
	for (const n of ['9201', '9202', '9203', '9204']) {
		const r = await setTool(anon, 'die', 'required', { fms_id: n, job: { job_no: `J0${n}/26-27`, client: 'Sample Client', job_name: `SAMPLE CARTON ${n}`, segment: 'Packaging' } });
		assert.equal(r.status, 200, r.text);
		ids[n] = r.body.tool.id;
	}
	const more = [ids['9202'], ids['9203'], ids['9204']];
	const c = t.client();
	await c.login();
	let r = await c.get(`/fms-tools/match?tool_type=die&plant=kolkata&date=2026-11-26&jobs=${encodeURIComponent('9202-1,J09203/26-27,9204')}`);
	assert.deepEqual(r.body.map((x) => x.tools.map((y) => y.id)), more.map((id) => [id]));

	writes.length = 0;
	r = await c.post('/orders', await dieBody(c, { fms_tool_id: ids['9201'], job_code: '9201-1', more_job_codes: ['9201-9204'] }));
	assert.equal(r.status, 200, r.text);
	const o = r.body;
	assert.deepEqual([o.job_code, o.more_job_codes], ['9201-1', ['9202', '9203', '9204']], 'the range leaves out the job already there');
	assert.deepEqual(o.fms_more_tool_ids, more);
	assert.deepEqual(writes.map((w) => [w.id, w.status]).sort(), Object.keys(ids).map((n) => [n, 'Ordered']));

	// a PO saved while only its Create PO job was found: opening and saving it again links the others
	await t.db.collection('orders').updateOne({ order_code: o.order_code }, { $set: { fms_more_tool_ids: [], job_code: '9201-9204', more_job_codes: [] } });
	await t.db.collection('fms_sync').updateMany({ _id: { $in: ['9202', '9203', '9204'].map((n) => `KOL_SQL:${n}`) } }, { $set: { die: 'Required' } });
	writes.length = 0;
	r = await c.put(`/orders/${o.id}`, { ...(await dieBody(c)), job_code: '9201-9204', more_job_codes: [], main_pdf: o.files.main_pdf, tool_no: o.tool_no });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(r.body.fms_more_tool_ids, more);
	assert.deepEqual(writes.map((w) => [w.id, w.status]).sort(), [['9202', 'Ordered'], ['9203', 'Ordered'], ['9204', 'Ordered']]);
});

test('one PO for several jobs: the FMS jobs of its job numbers are Ordered, Received and back to Required with the PO', async () => {
	const anon = t.client();
	const job = (fms_id, tool_type, status, over = {}) => setTool(anon, tool_type, status, {
		fms_id, job: { job_no: `J0${fms_id}_26_27`, client: 'Sample Client', job_name: `SAMPLE CARTON ${fms_id}`, segment: 'Packaging' }, ...over,
	});
	const ids = {};
	for (const n of ['9101', '9102', '9103']) ids[n] = (await job(n, 'die', 'required')).body.tool.id;
	ids.amd = (await job('9104', 'die', 'required', { source: 'AMD_SQL' })).body.tool.id;
	ids.old = (await job('9105', 'die', 'old')).body.tool.id;
	ids.foil = (await job('9101', 'foil_block', 'required')).body.tool.id;
	ids.lastYear = (await job('9106', 'die', 'required', { job: { job_no: 'J09106_24_25', segment: 'Packaging' } })).body.tool.id;
	const c = t.client();
	await c.login();

	// the Job number box's check: only this plant's dies still Required, of this year or the last
	let r = await c.get('/fms-tools/match?tool_type=die&plant=kolkata&date=2026-11-26&jobs=9101-1,J09102_26_27,9104-1,9105-1,9106-1,abc');
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(r.body.map((x) => [x.code, x.tools.map((y) => y.id)]), [
		['9101-1', [ids['9101']]], ['J09102_26_27', [ids['9102']]], ['9104-1', []], ['9105-1', []], ['9106-1', []], ['abc', []],
	]);

	writes.length = 0;
	r = await c.post('/orders', await dieBody(c, { fms_tool_id: ids['9101'], job_code: '9101-1, 9102-1', more_job_codes: ['9102-1', 'J09105', '9104-1'] }));
	assert.equal(r.status, 200, r.text);
	const o = r.body;
	assert.equal(o.job_code, '9101-1');
	assert.deepEqual(o.more_job_codes, ['9102-1', 'J09105', '9104-1'], 'each number once; the first is the job code');
	assert.deepEqual(o.fms_more_tool_ids, [ids['9102']], 'the Create PO job is not kept twice; Old and other-plant jobs are not linked');
	assert.deepEqual(writes.map((w) => [w.id, w.column, w.status]).sort(), [['9101', 'die', 'Ordered'], ['9102', 'die', 'Ordered']]);
	r = await anon.post('/fms-tools/lookup', { rows: [{ ...row, fms_id: '9102' }] });
	assert.deepEqual(r.body['KOL_SQL:9102'].tools[0].orders.map((x) => x.order_code), [o.order_code], 'the job shows the PO in the FMS');
	r = await c.get('/orders?q=J09105');
	assert.deepEqual(r.body.rows.map((x) => x.order_code), [o.order_code], 'the register finds the PO by any of its job numbers');
	const { poRef } = await import('../po.js');
	assert.equal(poRef(o).job, 'JOB 9101-1, 9102-1, J09105, 9104-1', 'the PO and its email show every job');

	// a PO made in the portal links its jobs too; a job already on a live PO keeps that PO
	writes.length = 0;
	r = await c.post('/orders', await dieBody(c, { job_code: '9102-1, 9103-1', tool_no: 2 }));
	assert.equal(r.status, 200, r.text);
	const second = r.body;
	assert.deepEqual(second.fms_more_tool_ids, [ids['9103']]);
	assert.deepEqual(writes.map((w) => [w.id, w.status]), [['9103', 'Ordered']]);
	r = await c.get(`/fms-tools/match?tool_type=die&plant=kolkata&date=2026-11-26&jobs=9102-1&order=${second.id}`);
	assert.deepEqual(r.body[0].tools.map((x) => x.other_pos), [[o.order_code]], 'the form can say which PO the job is on');
	writes.length = 0;
	await c.post(`/orders/${second.id}/cancel`, { reason: 'Made twice' });
	assert.deepEqual(writes.map((w) => [w.id, w.status]), [['9103', 'Required']]);

	// editing the PO: 9102 off, 9103 on
	r = await c.get(`/orders/${o.id}`);
	const edit = { ...(await dieBody(c)), job_code: '9101-1', more_job_codes: ['9103-1'], main_pdf: r.body.files.main_pdf, tool_no: o.tool_no };
	writes.length = 0;
	r = await c.put(`/orders/${o.id}`, edit);
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(writes.map((w) => [w.id, w.status]).sort(), [['9102', 'Required'], ['9103', 'Ordered']]);
	r = await c.get(`/fms-tools?order=${o.id}`);
	assert.deepEqual(r.body.filter((x) => x.on_this_po).map((x) => [x.id, x.from_create_po]).sort(), [[ids['9101'], true], [ids['9103'], false]].sort());
	r = await job('9103', 'die', 'na');
	assert.equal(r.status, 409, 'a job on the PO cannot be set to NA while the PO is live');

	// an edit that leaves the other jobs out keeps them
	const { more_job_codes: _drop, ...noList } = edit;
	writes.length = 0;
	r = await c.put(`/orders/${o.id}`, { ...noList, remarks: 'urgent' });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.more_job_codes, r.body.fms_more_tool_ids], [['9103-1'], [ids['9103']]]);
	assert.equal(writes.length, 0);

	// a PO from before the box took several jobs keeps the FMS jobs picked for it then
	await t.db.collection('orders').updateOne({ order_code: o.order_code }, { $unset: { more_job_codes: '' } });
	writes.length = 0;
	r = await c.put(`/orders/${o.id}`, { ...noList, more_job_codes: [] });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.more_job_codes, r.body.fms_more_tool_ids], [['J09103_26_27'], [ids['9103']]]);
	assert.equal(writes.length, 0);

	// the Create PO job taken off goes back to Required too, and can be put back
	r = await c.put(`/orders/${o.id}`, { ...noList, job_code: '9103-1', more_job_codes: [] });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.fms_tool_id, r.body.fms_more_tool_ids], [null, [ids['9103']]]);
	assert.deepEqual(writes.map((w) => [w.id, w.status]), [['9101', 'Required']]);
	r = await c.put(`/orders/${o.id}`, { ...noList, more_job_codes: ['9103-1'] });
	assert.deepEqual(r.body.fms_more_tool_ids.slice().sort(), [ids['9101'], ids['9103']].sort());
	writes.length = 0;

	await c.post(`/orders/${o.id}/received`, { received: true, received_date: '2026-11-28' });
	assert.deepEqual(writes.map((w) => [w.id, w.status]).sort(), [['9101', 'Received'], ['9103', 'Received']]);
	await c.post(`/orders/${o.id}/received`, { received: false });
	writes.length = 0;
	await c.post(`/orders/${o.id}/cancel`, { reason: 'Wrong die' });
	assert.deepEqual(writes.map((w) => [w.id, w.status]).sort(), [['9101', 'Required'], ['9103', 'Required']]);
});

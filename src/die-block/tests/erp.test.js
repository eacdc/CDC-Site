/** Orders linked to the ERP's job cards (made-up job cards in a fake ERP). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal, fakeErp } from './helpers.js';
import { dieBody, makeUser } from './order-helpers.js';
import { fyearOf, parseJobCode, expandJobRange, misNumbersOf, matchOrder, clearClientCache } from '../erp.js';

let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

const card = (over) => ({
	id: 1, job_no: 'J00100_26_27', no: 100, fyear: '2026-2027', job_date: '2026-11-20', client: 'Sample Client',
	job_name: 'SAMPLE CARTON', mis: '50808', qty: 1000, cancelled: 0, closed: 0, ...over,
});
const maps = (cards) => {
	const byNumber = new Map(cards.map((j) => [`${j.no}|${j.fyear}`, j]));
	const byMis = new Map();
	for (const j of cards) byMis.set(String(j.mis), [...(byMis.get(String(j.mis)) || []), j]);
	return [byNumber, byMis];
};

test('financial years, job codes and MIS numbers written in the description', () => {
	assert.equal(fyearOf('2026-12-01'), '2026-2027');
	assert.equal(fyearOf('2026-04-01'), '2026-2027');
	assert.equal(fyearOf('2026-03-31'), '2025-2026');
	assert.deepEqual(parseJobCode('1234-1'), { no: 1234, content: 1 });
	assert.deepEqual(parseJobCode('J01234'), { no: 1234, content: null });
	// the ERP writes its job card numbers in two styles
	for (const x of ['J01234_26_27', 'J01234/26-27', ' j01234/26-27 ']) assert.deepEqual(parseJobCode(x), { no: 1234, content: null, fyear: '2026-2027' }, x);
	assert.equal(parseJobCode('ABC'), null);
	assert.deepEqual(expandJobRange('1203-1206'), ['1203', '1204', '1205', '1206']);
	assert.deepEqual(expandJobRange('J01203 to J01204'), ['1203', '1204']);
	for (const x of ['1234-1', '1203-06', '1206-1203', '1000-9000', 'J01234/26-27', 'J01234_26_27', '']) assert.deepEqual(expandJobRange(x), [x], x);
	assert.equal(parseJobCode(null), null);

	const mis = (description, mis_numbers = []) => misNumbersOf({ description, mis_numbers }).sort();
	assert.deepEqual(mis('DIE_10_MIS_4105-10_4123 & 4137_SAMPLE TEA_80X60X120_6 UPS'),
		['4105', '4106', '4107', '4108', '4109', '4110', '4123', '4137']);
	assert.deepEqual(mis('DIE_11_4613-18_SAMPLE BOX_162X141X60'), ['4613', '4614', '4615', '4616', '4617', '4618']);
	assert.deepEqual(mis('DIE_12_ 6 PCS SAMPLE CAKE BOX_180X170X130_& 12 PCS'), [], 'sizes are not MIS numbers');
	assert.deepEqual(mis('DIE_1_MIS_4613_180X170X130_SAMPLE'), ['4613'], 'a size after the MIS number is not read');
	assert.deepEqual(mis('1462-1_13069_SAMPLE BLOCK', ['13069']), ['13069'], 'a job code is not a range');
	assert.deepEqual(mis('X', ['1', '12', '50808']), ['50808'], 'stray short numbers are dropped');
});

test('matching an order to job cards', () => {
	const order = (over) => ({ order_date: '2026-11-26', plant: 'kolkata', job_code: null, mis_numbers: [], description: '', ...over });

	assert.equal(matchOrder(order({ order_date: '2024-12-01', job_code: '100-1' }), ...maps([card()])).status, 'before_erp');
	assert.equal(matchOrder(order(), ...maps([card()])).status, 'no_numbers');

	// job code: the job card of that number in the order's financial year, else the year before
	let r = matchOrder(order({ job_code: '100-1' }), ...maps([card(), card({ id: 2, fyear: '2025-2026', job_no: 'J00100_25_26' })]));
	assert.equal(r.status, 'job');
	assert.deepEqual(r.jobs.map((j) => [j.job_no, j.matched_by, j.status]), [['J00100_26_27', 'job_code', 'open']]);
	r = matchOrder(order({ order_date: '2026-04-03', job_code: '100-1' }), ...maps([card({ fyear: '2025-2026', job_no: 'J00100_25_26', job_date: '2026-03-30' })]));
	assert.equal(r.jobs[0].job_no, 'J00100_25_26');

	// MIS only: the product's job card closest to the order date, within 90 days
	const near = card({ id: 3, no: 120, job_no: 'J00120_26_27', job_date: '2026-11-28' });
	const far = card({ id: 4, no: 10, job_no: 'J00010_26_27', job_date: '2026-05-01' });
	const gone = card({ id: 5, no: 121, job_no: 'J00121_26_27', job_date: '2026-11-26', cancelled: 1 });
	r = matchOrder(order({ mis_numbers: ['50808'] }), ...maps([far, near, gone]));
	assert.deepEqual([r.status, r.jobs.map((j) => j.job_no), r.product_jobs], ['job', ['J00120_26_27'], 2]);
	r = matchOrder(order({ mis_numbers: ['50808'] }), ...maps([far]));
	assert.deepEqual([r.status, r.jobs.length, r.product_jobs], ['product', 0, 1]);
	r = matchOrder(order({ mis_numbers: ['50999'] }), ...maps([far]));
	assert.equal(r.status, 'not_found');

	// a job code and the MIS of the same job card give one job card
	r = matchOrder(order({ job_code: '100-1', mis_numbers: ['50808'] }), ...maps([card()]));
	assert.equal(r.jobs.length, 1);
});

test('a saved order is linked; the order form can look up a job; an unreachable ERP does not stop a save', async () => {
	const c = t.client();
	await c.login();
	fakeErp.jobs = [card({ job_date: '2026-11-25', mis: '50808' }), card({ id: 2, no: 101, job_no: 'J00101_26_27', mis: '50809', job_date: '2026-11-27' })];

	let r = await c.post('/orders', await dieBody(c));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.erp.status, 'job');
	assert.deepEqual(r.body.erp.jobs.map((j) => j.job_no), ['J00100_26_27', 'J00101_26_27']);
	assert.equal((await c.get(`/orders/${r.body.id}`)).body.erp.jobs[0].client, 'Sample Client');

	r = await c.get('/erp/jobs?code=100-1&date=2026-11-26');
	assert.deepEqual(r.body.map((j) => [j.job_no, j.job_name, j.mis]), [['J00100_26_27', 'SAMPLE CARTON', '50808']]);
	r = await c.get('/erp/jobs?mis=50809');
	assert.deepEqual(r.body.map((j) => j.job_no), ['J00101_26_27']);
	assert.equal((await c.get('/erp/jobs')).status, 422);

	fakeErp.fail = true;
	r = await c.post('/orders', await dieBody(c, { tool_no: 2, description: 'DIE_2_MIS_50808_SAMPLE' }));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.erp.status, 'error');
	assert.match(r.body.erp.error, /could not be read/);
	assert.equal((await c.get('/erp/jobs?code=100')).status, 503);

	fakeErp.fail = false;
	r = await c.post(`/orders/${r.body.id}/erp`);
	assert.equal(r.status, 200, r.text);
	assert.equal(r.status, 200);
	assert.equal(r.body.status, 'job');
});

test('link every order, the report of orders not linked, and tooling cost by ERP job card', async () => {
	const c = t.client();
	await c.login();
	const linked = (await c.post('/orders', await dieBody(c))).body;
	const unlinked = (await c.post('/orders', await dieBody(c, { tool_no: 2, mis_numbers: ['50999'], description: 'DIE_2_MIS_50999_SAMPLE' }))).body;
	await t.db.collection('orders').insertOne({ tool_type: 'die', tool_no: 3, order_code: 'DIE-3', order_date: '2024-06-01', legacy: true, mis_numbers: ['50808'], description: 'OLD' });
	assert.equal((await c.get(`/orders/${linked.id}`)).body.erp.status, 'not_found');

	fakeErp.jobs = [card({ job_date: '2026-11-25' })];
	const pp = t.client();
	await makeUser(c, 'pp@example.test', ['prepress']);
	await pp.login('pp@example.test', '');
	assert.equal((await pp.post('/erp/link-all')).status, 403);
	const counts = (await c.post('/erp/link-all')).body;
	assert.deepEqual(counts, { job: 1, not_found: 1, before_erp: 1 });
	assert.equal((await t.db.collection('audit_log').countDocuments({ entity: 'erp', action: 'link_all' })), 1);

	let rep = (await c.get('/reports/erp_unmatched')).body;
	assert.deepEqual(rep.rows.map((x) => [x.id, x.reason]), [[unlinked.id, 'MIS number / job code not found in the ERP']]);
	assert.equal(rep.link, '/orders/');

	rep = (await c.get('/reports/job_cost?mis=J00100_26_27')).body;
	assert.deepEqual(rep.rows.map((x) => [x.order_code, x.erp_job]), [['DIE-1', 'J00100_26_27 (Sample Client - SAMPLE CARTON)']]);
	assert.ok((await c.get('/reports')).body.some((x) => x.key === 'erp_unmatched'));
});

test('a sales order whose job card is not made yet', async () => {
	const order = { order_date: '2026-11-26', plant: 'kolkata', job_code: null, mis_numbers: ['50808'], description: '' };
	const so = { id: 9, so_no: 'SL00009_26_27', so_date: '2026-11-25', client: 'Sample Client', job_name: 'SAMPLE CARTON', mis: '50808', qty: 500 };
	const old = card({ job_date: '2026-09-01' });
	let r = matchOrder(order, ...maps([old]), new Map([['50808', [so]]]));
	assert.deepEqual([r.status, r.jobs.length, r.sales_orders.map((x) => x.so_no)], ['sales_order', 0, ['SL00009_26_27']], 'the new sales order is nearer than the old job card');
	r = matchOrder(order, ...maps([card({ job_date: '2026-11-26' })]), new Map([['50808', [so]]]));
	assert.deepEqual([r.status, r.sales_orders.length], ['job', 0], 'once its job card is made, the job card wins');
	r = matchOrder(order, ...maps([]), new Map([['50808', [{ ...so, so_date: '2026-01-01' }]]]));
	assert.equal(r.status, 'product', 'a sales order long before the order is only the product');

	const c = t.client();
	await c.login();
	fakeErp.salesOrders = [so];
	fakeErp.jobs = [old];
	const saved = (await c.post('/orders', await dieBody(c, { mis_numbers: ['50808'], description: 'DIE_1_MIS_50808_SAMPLE' }))).body;
	assert.equal(saved.erp.status, 'sales_order');
	assert.equal(saved.erp.sales_orders[0].client, 'Sample Client');
	const found = (await c.get('/erp/jobs?mis=50808')).body;
	assert.deepEqual(found.map((j) => [j.job_no, j.status]), [['SL00009_26_27', 'sales_order'], ['J00100_26_27', 'open']]);
	const rep = (await c.get('/reports/erp_unmatched')).body;
	assert.equal(rep.rows[0].reason, 'Sales order booked, job card not made yet');
});

test('the client list and a client\'s products for the order form', async () => {
	const c = t.client();
	await c.login();
	fakeErp.clientNames = ['Sample Client', 'Other Client'];
	fakeErp.products = [{ client: 'Sample Client', name: 'SAMPLE CARTON', mis: '50808' }, { client: 'Sample Client', name: 'SAMPLE TRAY', mis: '-' }];
	await c.post('/orders', await dieBody(c, { client: 'New Client Typed', product: 'NEW BOX', mis_numbers: ['50999'] }));
	await c.post('/orders', await dieBody(c, { tool_no: 2, client: 'Sample Client', product: 'SAMPLE SLEEVE', description: 'DIE_2_X', mis_numbers: ['50777'] }));

	assert.deepEqual((await c.get('/erp/clients')).body, ['New Client Typed', 'Other Client', 'Sample Client'], 'the ERP\'s clients and the ones typed on orders');
	assert.deepEqual((await c.get('/erp/products?client=Sample%20Client')).body, [
		{ name: 'SAMPLE CARTON', mis: '50808', source: 'erp' }, { name: 'SAMPLE TRAY', mis: null, source: 'erp' }, { name: 'SAMPLE SLEEVE', mis: '50777', source: 'portal' },
	]);
	assert.deepEqual((await c.get('/erp/products?client=new%20client%20typed')).body, [{ name: 'NEW BOX', mis: '50999', source: 'portal' }]);
	assert.deepEqual((await c.get('/erp/products')).body, []);
	fakeErp.cardNames = [{ client: 'Other Client', name: 'SAMPLE BROCHURE', mis: '-' }, { client: 'Sample Client', name: 'NOT ASKED', mis: '-' }];
	assert.deepEqual((await c.get('/erp/products?client=Other%20Client')).body, [{ name: 'SAMPLE BROCHURE', mis: null, source: 'erp' }],
		'a client with no products in the ERP: the names on its job cards');
	assert.equal((await c.get('/erp/products?client=Sample%20Client')).body.some((p) => p.name === 'NOT ASKED'), false);

	fakeErp.fail = true;
	clearClientCache();
	assert.deepEqual((await c.get('/erp/clients')).body, ['New Client Typed', 'Sample Client'], 'an unreachable ERP leaves the portal\'s names');
});

test('the order form\'s type-ahead on the MIS and job number fields', async () => {
	const c = t.client();
	await c.login();
	fakeErp.products = [
		{ client: 'Sample Client', name: 'SAMPLE CARTON', mis: '50808' }, { client: 'Sample Client', name: 'SAMPLE CARTON', mis: '50808' },
		{ client: 'Other Client', name: 'OTHER TRAY', mis: '50812' }, { client: 'Other Client', name: 'OTHER LID', mis: '60001' },
	];
	fakeErp.jobs = [card({ job_date: '2026-11-20' }), card({ id: 2, no: 1234, job_no: 'J01234_25_26', fyear: '2025-2026', job_date: '2025-12-01', mis: '-' }),
		card({ id: 3, no: 1234, job_no: 'J01234_23_24', fyear: '2023-2024', job_date: '2023-12-01' })];
	fakeErp.salesOrders = [{ id: 9, so_no: 'SL00009_26_27', so_date: '2026-11-25', client: 'Other Client', job_name: 'OTHER TRAY', mis: '50812', qty: 500 }];

	let r = (await c.get('/erp/search?field=mis&q=508&date=2026-11-26')).body;
	assert.deepEqual(r.map((x) => [x.mis, x.product, x.job_no, x.so_no]), [['50808', 'SAMPLE CARTON', 'J00100_26_27', null], ['50812', 'OTHER TRAY', null, 'SL00009_26_27']],
		'one row per product, with its latest job card or open sales order');
	assert.deepEqual((await c.get('/erp/search?field=mis&q=50')).body, [], 'fewer than 3 digits: nothing yet');
	assert.deepEqual((await c.get('/erp/search?field=mis&q=999')).body, [], 'not in the ERP');

	r = (await c.get('/erp/search?field=job&q=123&date=2026-11-26')).body;
	assert.deepEqual(r.map((x) => [x.job_no, x.mis]), [['J01234_25_26', null]], 'this financial year and the one before');
	r = (await c.get('/erp/search?field=job&q=J01234_23_24')).body;
	assert.deepEqual(r.map((x) => x.job_no), ['J01234_23_24'], 'a full job card number looks in its own year');
	r = (await c.get('/erp/search?field=job&q=J0010&date=2026-11-26')).body;
	assert.deepEqual(r.map((x) => [x.job_no, x.client, x.product, x.mis]), [['J00100_26_27', 'Sample Client', 'SAMPLE CARTON', '50808']]);
	assert.equal((await c.get('/erp/search?field=x&q=123')).status, 422);
	fakeErp.fail = true;
	assert.equal((await c.get('/erp/search?field=mis&q=508')).status, 503);
});

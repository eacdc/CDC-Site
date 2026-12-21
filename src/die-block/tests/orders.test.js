/** Orders: numbering, upload, estimate, save, edit, cancel, mark received, roles (made-up data). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { startPortal, form } from './helpers.js';
import { sampleFoil, sampleEmboss } from './samples.js';
import { upload, vendorId, dieBody, makeUser } from './order-helpers.js';

let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

// the sample die (305 in, 5 in perforation) at Acme Dies' made-up card:
// 300 x 5 + 5 x 8 + 40 + plywood 28 x 40 in (7.778 sq ft) x 100 = 2,357.78
const DIE_TENTATIVE = 2357.78;

test('a new die: numbering, estimate and the measurement kept beside what was used', async () => {
	const c = t.client();
	await c.login();
	assert.equal((await c.get('/orders/next-number?tool_type=die')).body.tool_no, 1);
	let r = await c.post('/orders', await dieBody(c));
	assert.equal(r.status, 200, r.text);
	const o = r.body;
	assert.deepEqual([o.tool_no, o.repeat_no, o.order_code, o.status], [1, 0, 'DIE-1', 'ordered']);
	assert.equal(o.spec.wood_size, '1000X700 MM');
	assert.ok(o.estimate.available);
	assert.equal(o.estimate.total, DIE_TENTATIVE);
	assert.equal(typeof o.estimate.rate_card_id, 'string');
	assert.equal(o.measurement.method, 'colour');
	assert.equal(o.measurement.measured.total_in, o.measurement.used.total_in);
	assert.deepEqual(o.measurement.corrected_fields, []);
	assert.equal(typeof o.measurement.preview_id, 'string');
	assert.deepEqual(o.mis_numbers, ['50808', '50809']);

	// the next one takes number 2, even if the form still shows 1
	const o2 = (await c.post('/orders', await dieBody(c))).body;
	assert.equal(o2.tool_no, 2);
	assert.ok(o2.description.startsWith('DIE_2_'));

	// the user corrects a figure: both the measured and the corrected value are kept
	const body = await dieBody(c, { tool_no: 3 });
	body.figures.total_in = 900;
	const o3 = (await c.post('/orders', body)).body;
	assert.equal(o3.measurement.used.total_in, 900);
	assert.notEqual(o3.measurement.measured.total_in, 900);
	assert.deepEqual(o3.measurement.corrected_fields, ['total_in']);

	assert.equal(await t.db.collection('audit_log').countDocuments({ entity: 'order', action: 'create' }), 3);

	// figures that do not add up
	r = await c.post('/orders', await dieBody(c, { figures: { total_in: 10, perforation_in: 20 } }));
	assert.equal(r.status, 422);
	r = await c.post('/orders', await dieBody(c, { figures: { total_in: 'abc' } }));
	assert.equal(r.status, 422);
	// MIS numbers typed in one box are split and cleaned
	const o4 = (await c.post('/orders', await dieBody(c, { mis_numbers: ['50801, 50802 & 50801', ' 50803/50804 '] }))).body;
	assert.deepEqual(o4.mis_numbers, ['50801', '50802', '50803', '50804']);
});

test('a typed number, and die repeats', async () => {
	const c = t.client();
	await c.login();
	let r = await c.post('/orders', await dieBody(c, { tool_no: 1300, number_edited: true, description: 'DIE_1300_X_9 UPS' }));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.order_code, 'DIE-1300');
	// the series moves past a typed number
	assert.equal((await c.get('/orders/next-number?tool_type=die')).body.tool_no, 1301);
	// a number already used is refused
	assert.equal((await c.post('/orders', await dieBody(c, { tool_no: 1300, number_edited: true }))).status, 409);

	const src = (await c.get('/orders/repeat-source?tool_no=1300')).body;
	assert.equal(src.next_repeat_no, 1);
	assert.equal(src.order_code, 'DIE-1300');
	assert.equal((await c.get('/orders/repeat-source?tool_no=9999')).status, 404);
	const rep = (await c.post('/orders', await dieBody(c, { repeat_of: 1300, tool_no: 1300, description: 'DIE_1300_X_9 UPS' }))).body;
	assert.deepEqual([rep.tool_no, rep.repeat_no, rep.order_code], [1300, 1, 'DIE-1300-R1']);
	const rep2 = (await c.post('/orders', await dieBody(c, { repeat_of: 1300 }))).body;
	assert.equal(rep2.order_code, 'DIE-1300-R2');
	assert.equal((await c.post('/orders', await dieBody(c, { repeat_of: 9999 }))).status, 404);

	// a first order whose number has repeats cannot be renumbered; a repeat keeps its number
	const first = await t.db.collection('orders').findOne({ order_code: 'DIE-1300' });
	assert.equal((await c.put(`/orders/${first._id}`, await dieBody(c, { tool_no: 1400 }))).status, 422);
	assert.equal((await c.put(`/orders/${rep.id}`, await dieBody(c, { tool_no: 1400 }))).status, 422);
});

test('the PDF is required; a vendor without a rate card gives no tentative value', async () => {
	const c = t.client();
	await c.login();
	const body = await dieBody(c);
	body.main_pdf = null;
	assert.equal((await c.post('/orders', body)).status, 422);
	assert.equal((await c.post('/orders', await dieBody(c, { main_pdf: '0123456789abcdef01234567' }))).status, 422);
	const o = (await c.post('/orders', await dieBody(c, { vendor_id: await vendorId(c, 'Delta Tools') }))).body;
	assert.equal(o.estimate.available, false);
	assert.equal(o.estimate.total, null);
	// an inactive vendor cannot be ordered from
	const delta = (await c.get('/vendors')).body.find((v) => v.name === 'Delta Tools');
	await c.put(`/vendors/${delta.id}`, { ...delta, active: false });
	assert.equal((await c.post('/orders', await dieBody(c, { vendor_id: delta.id }))).status, 422);
});

test('a cutting die from a vendor who charges by the square inch', async () => {
	const c = t.client();
	await c.login();
	const vid = await vendorId(c, 'Beta Plates'); // supplies emboss blocks only
	const card = { vendor_id: vid, tool_type: 'die', formula: 'per_sq_inch', valid_from: '2026-11-01', rates: { per_sq_inch: 3, minimum: 90 }, item_aliases: { sq_inch: ['die'] } };
	assert.equal((await c.post('/rate-cards', card)).status, 200);
	const v = (await c.get('/vendors')).body.find((x) => x.id === vid);
	assert.deepEqual([...v.tool_types].sort(), ['die', 'emboss_block']); // the first card ticks the tool type
	assert.equal(v.formulas.die, 'per_sq_inch');
	assert.equal(v.formulas.emboss_block, 'plate_extent');

	const body = await dieBody(c, { vendor_id: vid });
	body.spec.sq_inch = '200.5';
	let r = await c.post('/orders', body);
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.estimate.total, 601.5);
	assert.equal(r.body.spec.sq_inch, 200.5);
	assert.ok(r.body.measurement.used.total_in > 0); // the rule length is still kept

	// below the minimum; without an area there is no value; both by the same form
	r = await c.put(`/orders/${r.body.id}`, { ...body, spec: { ...body.spec, sq_inch: 10 } });
	assert.equal(r.body.estimate.total, 90);
	r = await c.put(`/orders/${r.body.id}`, { ...body, spec: { ...body.spec, sq_inch: '' } });
	assert.equal(r.body.estimate.available, false);
	assert.equal('sq_inch' in r.body.spec, false);
	// back to a vendor who charges by the rule
	r = await c.put(`/orders/${r.body.id}`, { ...body, vendor_id: await vendorId(c, 'Acme Dies'), spec: { ...body.spec, sq_inch: '' } });
	assert.ok(r.body.estimate.lines.some((l) => l.code === 'rule'));
});

test('foil and emboss block orders', async () => {
	const c = t.client();
	await c.login();
	let up = await upload(c, 'foil_block', await sampleFoil(), 'foil.pdf');
	let m = up.measurement;
	let r = await c.post('/orders', {
		tool_type: 'foil_block', order_date: '2026-11-20', vendor_id: await vendorId(c, 'Gamma Foils'),
		job_code: '5678-1', mis_numbers: ['51746'], product: 'SAMPLE LABEL', ups: 9,
		spec: { width_cm: m.width_cm, height_cm: m.height_cm, pieces: m.pieces, thickness: '7 MM', metal: 'BRASS', attached: 'PDF' },
		description: '5678-1_51746_SAMPLE LABEL_FOIL BLOCK 7 MM', main_pdf: up.file_id, dimension_mm: { l: 1, b: 1 },
	});
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.order_code, 'FOIL-1');
	assert.equal(r.body.dimension_mm, null);
	assert.equal(r.body.estimate.total, 7725.6); // (5.4 + 2) x (9.6 + 2) x 10 x 9 pcs
	assert.equal(r.body.measurement.used.pieces, 9);

	up = await upload(c, 'emboss_block', await sampleEmboss(), 'emboss.pdf');
	m = up.measurement;
	r = await c.post('/orders', {
		tool_type: 'emboss_block', order_date: '2026-11-20', vendor_id: await vendorId(c, 'Beta Plates'),
		job_code: '1234-1', ups: 4, spec: { width_cm: m.width_cm, height_cm: m.height_cm }, description: '1234-1_EMBOSS BLOCK', main_pdf: up.file_id,
	});
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.order_code, 'EMB-1');
	assert.equal(r.body.estimate.total, 1137.75); // 20.5 x 18.5 cm x (1 + 2)
	// a block can be repeated too: it keeps its number and takes the next repeat count
	const src = (await c.get('/orders/repeat-source?tool_type=emboss_block&tool_no=1')).body;
	assert.deepEqual([src.order_code, src.next_repeat_no], ['EMB-1', 1]);
	assert.equal((await c.get('/orders/repeat-source?tool_type=emboss_block&tool_no=9')).status, 404);
	assert.equal((await c.get('/orders/repeat-source?tool_type=foil_work&tool_no=1')).status, 422);
	r = await c.post('/orders', {
		tool_type: 'emboss_block', repeat_of: 1, order_date: '2026-11-21', vendor_id: await vendorId(c, 'Beta Plates'), description: '1234-1_EMBOSS BLOCK', main_pdf: up.file_id,
		spec: { width_cm: m.width_cm, height_cm: m.height_cm },
	});
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.body.tool_no, r.body.repeat_no, r.body.order_code], [1, 1, 'EMB-1-R1']);
});

test('edit, cancel, received, and who may do what', async () => {
	const c = t.client();
	await c.login();
	await makeUser(c, 'pp@example.test', ['prepress']);
	await makeUser(c, 'co@example.test', ['coordinator']);
	const o = (await c.post('/orders', await dieBody(c))).body;
	const spare = await dieBody(c);

	// edit, with a new number
	let r = await c.put(`/orders/${o.id}`, await dieBody(c, { remarks: 'Urgent', tool_no: 50 }));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.remarks, 'Urgent');
	assert.equal(r.body.order_code, 'DIE-50');
	assert.ok(r.body.description.startsWith('DIE_50_'));
	assert.equal((await t.db.collection('audit_log').findOne({ entity: 'order', action: 'edit' })).before.order_code, 'DIE-1');
	assert.equal((await c.get('/orders/next-number?tool_type=die')).body.tool_no, 51);
	assert.equal((await c.put(`/orders/${o.id}`, await dieBody(c, { tool_type: 'foil_block' }))).status, 422);

	// a coordinator cannot create, but marks received
	const co = t.client();
	await co.login('co@example.test', 'password-1');
	assert.equal((await co.post('/orders', spare)).status, 403);
	r = await co.post(`/orders/${o.id}/received`, { received: true, received_date: '2026-11-28' });
	assert.equal(r.status, 200);
	assert.equal(r.body.status, 'received');
	assert.equal((await co.post(`/orders/${o.id}/received`, { received: true, received_date: '2026-11-01' })).status, 422); // before the order date

	// prepress cannot cancel; undoes received
	const pp = t.client();
	await pp.login('pp@example.test', 'password-1');
	assert.equal((await pp.post(`/orders/${o.id}/cancel`, { reason: 'Wrong size' })).status, 403);
	r = await pp.post(`/orders/${o.id}/received`, { received: false });
	assert.equal(r.body.status, 'ordered');

	// admin cancels with a reason; a cancelled order cannot be edited
	assert.equal((await c.post(`/orders/${o.id}/cancel`, { reason: '' })).status, 422);
	assert.equal((await c.post(`/orders/${o.id}/cancel`, { reason: 'Wrong size' })).status, 200);
	const got = (await c.get(`/orders/${o.id}`)).body;
	assert.equal(got.status, 'cancelled');
	assert.equal(got.cancel_reason, 'Wrong size');
	assert.equal(got.cancelled_by_name, 'Admin');
	assert.equal(got.created_by_name, 'Admin');
	assert.equal((await c.put(`/orders/${o.id}`, spare)).status, 409);
	assert.equal((await c.post(`/orders/${o.id}/received`, { received: true })).status, 409);
});

test('a billed order is locked', async () => {
	const c = t.client();
	await c.login();
	const o = (await c.post('/orders', await dieBody(c))).body;
	await t.db.collection('orders').updateOne({ _id: new ObjectId(o.id) }, { $set: { invoice_id: new ObjectId(), billing_status: 'billed' } });
	assert.equal((await c.put(`/orders/${o.id}`, await dieBody(c))).status, 409);
	assert.equal((await c.post(`/orders/${o.id}/received`, { received: false })).status, 409);
	assert.equal((await c.get('/orders')).body.rows[0].status, 'billed');
});

test('an extra file goes with the order', async () => {
	const c = t.client();
	await c.login();
	const r = await c.post('/files', form({}, { data: Buffer.from('MFG DATA'), name: 'job.mfg' }));
	assert.equal(r.status, 200, r.text);
	const fid = r.body.file_id;
	const o = (await c.post('/orders', await dieBody(c, { extra_files: [fid] }))).body;
	const got = (await c.get(`/orders/${o.id}`)).body;
	assert.deepEqual(got.files.extra, [fid]);
	assert.equal(got.file_info[fid].name, 'job.mfg');
	assert.equal(typeof got.files.main_pdf, 'string');
});

test('editing an imported order without a PDF keeps it without a PDF', async () => {
	const c = t.client();
	await c.login();
	const acme = await t.db.collection('vendors').findOne({ name: 'Acme Dies' });
	const { insertedId } = await t.db.collection('orders').insertOne({
		tool_type: 'die', tool_no: 700, repeat_no: 0, dup_no: 0, order_code: 'DIE-700', order_date: '2026-11-25', vendor_id: acme._id,
		description: 'DIE_700_OLD', legacy: true, files: { main_pdf: null, extra: [], po_versions: [] }, billing_status: 'unbilled',
		measurement: null, estimate: { available: false, lines: [], total: null }, spec: {}, mis_numbers: [],
	});
	const body = await dieBody(c, { main_pdf: null, figures: {}, tool_no: 700, description: 'DIE_700_OLD RENAMED' });
	const r = await c.put(`/orders/${insertedId}`, body);
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.description, 'DIE_700_OLD RENAMED');
	assert.equal(r.body.files.main_pdf, null);
	assert.equal(r.body.estimate.available, false);
});

test('delete: an order entered in the portal, by who entered it or an admin, until it is received or billed', async () => {
	const { uploadBill } = await import('./bill-helpers.js');
	const admin = t.client();
	await admin.login();
	await makeUser(admin, 'pp1@example.test', ['prepress']);
	await makeUser(admin, 'pp2@example.test', ['prepress']);
	const pp1 = t.client();
	await pp1.login('pp1@example.test', '');
	const pp2 = t.client();
	await pp2.login('pp2@example.test', '');

	const first = (await pp1.post('/orders', await dieBody(pp1))).body;
	const second = (await pp1.post('/orders', await dieBody(pp1, { tool_no: 2, description: 'DIE_2_SAMPLE' }))).body;
	assert.equal((await pp1.get(`/orders/${second.id}`)).body.can_delete, true);
	const other = (await pp2.get(`/orders/${second.id}`)).body;
	assert.deepEqual([other.can_delete, other.delete_block], [false, 'Only the person who entered this order, or an admin, can delete it']);
	assert.equal((await pp2.del(`/orders/${second.id}`)).status, 409);

	let r = await pp1.del(`/orders/${second.id}`);
	assert.equal(r.status, 200, r.text);
	assert.equal((await pp1.get(`/orders/${second.id}`)).status, 404);
	assert.equal((await pp1.get('/orders/next-number?tool_type=die')).body.tool_no, 2, 'the last number is given out again');
	assert.equal(await t.db.collection('audit_log').countDocuments({ entity: 'order', action: 'delete' }), 1);

	// on a bill that is not finished yet (bills are uploaded by a coordinator or an admin)
	await uploadBill(admin, 'Acme Dies', {
		invoice_no: 'A-1', invoice_date: '2026-11-29', po_numbers: [],
		lines: [{ description: 'DIE-1 sample', items: [{ label: 'Rule', qty: 100, rate: 4, amount: 400 }], line_total: 400 }],
		header_charges: [], taxable_value: 400, cgst: 36, sgst: 36, igst: 0, round_off: 0, total: 472,
	});
	r = await pp1.del(`/orders/${first.id}`);
	assert.equal(r.status, 409);
	assert.match(r.body.detail, /on bill A-1/);
	await t.db.collection('invoices').updateMany({}, { $set: { status: 'rejected' } });

	await admin.post(`/orders/${first.id}/received`, { received: true, received_date: '2026-11-27' });
	assert.equal((await admin.del(`/orders/${first.id}`)).status, 409, 'a received order is kept');
	await admin.post(`/orders/${first.id}/received`, { received: false });
	assert.equal((await admin.del(`/orders/${first.id}`)).status, 200, 'an admin may delete it');

	await t.db.collection('orders').insertOne({ tool_type: 'die', tool_no: 900, order_code: 'DIE-900', legacy: true, order_date: '2026-11-01' });
	const legacy = await t.db.collection('orders').findOne({ order_code: 'DIE-900' });
	assert.equal((await admin.del(`/orders/${legacy._id}`)).status, 409, 'an imported order is cancelled, not deleted');
});

test('discard: the die is thrown away; it shows as discarded, can be found, and can be undone', async () => {
	const { isRed } = await import('../initialise/parse.js');
	assert.ok(isRed({ s: { fgColor: { rgb: 'FF0000' } } }) && isRed({ s: { fgColor: { rgb: 'FFCC0000' } } }));
	assert.ok(!isRed({ s: { fgColor: { rgb: 'FF9900' } } }) && !isRed({ s: { fgColor: { rgb: 'FFFFFF' } } }) && !isRed({}));

	const c = t.client();
	await c.login();
	const o = (await c.post('/orders', await dieBody(c))).body;
	let r = await c.post(`/orders/${o.id}/discard`, { reason: 'Blade broken', date: '2026-12-05' });
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.status, 'discarded');
	const got = (await c.get(`/orders/${o.id}`)).body;
	assert.deepEqual([got.status, got.discarded_date, got.discard_reason], ['discarded', '2026-12-05', 'Blade broken']);
	assert.deepEqual((await c.get('/orders?discarded=true')).body.rows.map((x) => x.id), [o.id]);
	assert.equal((await c.get('/orders?discarded=false')).body.total, 0);
	const dims = (await c.get('/orders/dimension-search?l=50&b=28&h=87')).body;
	assert.equal(dims[0].discarded, true);
	assert.equal(await t.db.collection('audit_log').countDocuments({ entity: 'order', action: 'discard' }), 1);

	r = await c.post(`/orders/${o.id}/discard`, { discarded: false });
	assert.equal(r.body.status, 'ordered');
	assert.equal((await c.get(`/orders/${o.id}`)).body.discarded, false);
});

test('drop-off location: Kolkata picks Panchla or Tangra, Ahmedabad fills itself; on the PO and in the email', async () => {
	const c = t.client();
	await c.login();
	let r = await c.post('/orders', await dieBody(c, { drop_off: null }));
	assert.equal(r.status, 422);
	assert.match(r.body.detail, /Panchla or Tangra/);
	assert.equal((await c.post('/orders', await dieBody(c, { drop_off: 'Ahmedabad' }))).status, 422, 'not a Kolkata location');
	r = await c.post('/orders', await dieBody(c, { drop_off: 'tangra' }));
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.drop_off, 'Tangra');
	const e = (await c.get(`/orders/${r.body.id}/email`)).body;
	assert.ok(e.body.includes('DROP OFF AT: TANGRA'), e.body);

	const amd = (await c.post('/orders', await dieBody(c, { plant: 'ahmedabad', drop_off: null }))).body;
	assert.equal(amd.drop_off, 'Ahmedabad');

	// an order from before drop-off locations can still be edited without one
	await t.db.collection('orders').updateOne({ order_code: r.body.order_code }, { $unset: { drop_off: '' } });
	const body = await dieBody(c, { drop_off: null, tool_no: r.body.tool_no });
	assert.equal((await c.put(`/orders/${r.body.id}`, body)).status, 200);
	assert.equal((await c.put(`/orders/${r.body.id}`, { ...body, drop_off: 'Panchla' })).body.drop_off, 'Panchla');
	assert.equal((await c.put(`/orders/${r.body.id}`, { ...body, drop_off: null })).status, 422, 'once set, it stays required');
});

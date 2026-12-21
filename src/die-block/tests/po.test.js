/** PO: the PDF, versions, the zip with the keyline, the email text, roles (made-up data). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal, form } from './helpers.js';
import { sampleFoil, sampleEmboss } from './samples.js';
import { upload, vendorId, dieBody, makeUser } from './order-helpers.js';
import { openPdf, getText } from '../measure/pdf.js';
import { emailText, poRows, agreedSize, wrap, cityFor, poFilename } from '../po.js';

let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

function pdfText(data) {
	const doc = openPdf(data);
	assert.equal(doc.countPages(), 1);
	return getText(doc.loadPage(0));
}

test('the PO is made on save, with the right rows and never a value', async () => {
	const c = t.client();
	await c.login();
	const o = (await c.post('/orders', await dieBody(c, { plan_date: '2026-11-30' }))).body;
	assert.deepEqual(o.files.po_versions.map((v) => v.version), [1]);
	assert.equal(o.files.po_versions[0].rows, undefined); // the printed rows stay on the server

	const r = await c.get(`/orders/${o.id}/po`);
	assert.equal(r.status, 200);
	assert.equal(r.headers.get('content-type'), 'application/pdf');
	assert.match(r.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''PO%20DIE-1%20Cutting%20die%20-%20MIS%2050808%2C%2050809%20-%20SAMPLE%20CARTON\.pdf$/);
	const text = pdfText(r.bytes);
	for (const want of ['Test Company Pvt. Ltd. Test City', 'DIE ORDER CONFIRMATION - Packaging Jobs', 'DIE-1', 'Acme Dies', 'CUTTER ONE', '300 GSM',
		'1000X700 MM', '30/11/2026', '26/11/2026', 'Please quote this order number on your bill and attach this PO.', 'PO version 1', 'by Admin']) {
		assert.ok(text.includes(want), want);
	}
	for (const banned of ['₹', 'Rs', 'Tentative', 'inch', String(o.estimate.total), '2,357']) assert.ok(!text.includes(banned), banned);
	assert.match((await c.get(`/orders/${o.id}/po?inline=true`)).headers.get('content-disposition'), /^inline;/);
});

test('a repeat prints its count; versions are kept; only a change to the PO makes a new one', async () => {
	const c = t.client();
	await c.login();
	await c.post('/orders', await dieBody(c, { tool_no: 1201, number_edited: true }));
	const rep = (await c.post('/orders', await dieBody(c, { repeat_of: 1201 }))).body;
	assert.ok(pdfText((await c.get(`/orders/${rep.id}/po`)).bytes).includes('1201 (RPT ORDER 1)'));

	// making it again keeps every version
	let r = await c.post(`/orders/${rep.id}/po`);
	assert.equal(r.status, 200);
	assert.equal(r.body.version, 2);
	assert.equal(r.body.rows, undefined);
	let got = (await c.get(`/orders/${rep.id}`)).body;
	assert.deepEqual(got.files.po_versions.map((v) => v.version), [1, 2]);
	assert.equal(got.files.po_versions[0].rows, undefined);
	assert.equal((await c.get(`/orders/${rep.id}/po?version=1`)).status, 200);
	assert.equal((await c.get(`/orders/${rep.id}/po?version=9`)).status, 404);

	// an edit that changes the PO makes a new version; one that does not (the rule length) does not
	const body = await dieBody(c, { repeat_of: 1201, tool_no: 1201, remarks: 'Send by Friday' });
	got = (await c.put(`/orders/${rep.id}`, body)).body;
	assert.equal(got.files.po_versions.length, 3);
	assert.ok(pdfText((await c.get(`/orders/${rep.id}/po`)).bytes).includes('Send by Friday'));
	body.figures.total_in = 999;
	got = (await c.put(`/orders/${rep.id}`, body)).body;
	assert.equal(got.files.po_versions.length, 3);
	assert.equal(got.files.po_versions[2].reason, 'order edited');
});

test('block POs show the size with the border', async () => {
	const c = t.client();
	await c.login();
	let up = await upload(c, 'foil_block', await sampleFoil());
	let o = (await c.post('/orders', {
		tool_type: 'foil_block', order_date: '2026-11-09', vendor_id: await vendorId(c, 'Gamma Foils'),
		spec: { width_cm: 5.4, height_cm: 9.6, pieces: 9, thickness: '7 MM', metal: 'BRASS' },
		description: '5678-1_51746_SAMPLE LABEL_FOIL BLOCK 7 MM', main_pdf: up.file_id,
	})).body;
	let text = pdfText((await c.get(`/orders/${o.id}/po`)).bytes);
	for (const want of ['FOIL BLOCK ORDER CONFIRMATION - Packaging Jobs', 'Order No', '7.4 x 11.6 cm', 'BRASS', 'Pieces']) assert.ok(text.includes(want), want);

	up = await upload(c, 'emboss_block', await sampleEmboss());
	o = (await c.post('/orders', {
		tool_type: 'emboss_block', order_date: '2026-11-23', vendor_id: await vendorId(c, 'Beta Plates'), plant: 'ahmedabad',
		spec: { width_cm: 17.8, height_cm: 16.6 }, description: '1234-1_51402_SAMPLE JAR_EMBOSS BLOCK', main_pdf: up.file_id,
	})).body;
	text = pdfText((await c.get(`/orders/${o.id}/po`)).bytes);
	// 2 cm border, rounded to the half cm: 19.8 -> 20, 18.6 -> 18.5
	for (const want of ['Test Company Pvt. Ltd. Ahmedabad', 'EMBOSS BLOCK ORDER CONFIRMATION', '20 x 18.5 cm']) assert.ok(text.includes(want), want);
});

test('the zip with the keyline and extra files, the email text, and who may make a PO', async () => {
	const c = t.client();
	await c.login();
	const fid = (await c.post('/files', form({}, { data: Buffer.from('MFG'), name: 'job.mfg' }))).body.file_id;
	const o = (await c.post('/orders', await dieBody(c, { extra_files: [fid] }))).body;

	const z = await c.get(`/orders/${o.id}/po/bundle.zip`);
	assert.equal(z.status, 200);
	assert.equal(z.headers.get('content-type'), 'application/zip');
	assert.equal(z.bytes.subarray(0, 4).toString('hex'), '504b0304');
	// a zip keeps each file's name in plain text in its directory
	for (const name of [`PO ${o.order_code} Cutting die - MIS 50808, 50809 - SAMPLE CARTON`, 'die.pdf', 'job.mfg']) assert.ok(z.bytes.includes(Buffer.from(name)), name);

	const e = (await c.get(`/orders/${o.id}/email`)).body;
	assert.equal(e.subject, `REQ CUTTER DIE | PO ${o.order_code} | MIS 50808, 50809 | SAMPLE CARTON`, 'tool, PO, MIS and job name');
	assert.ok(e.body.includes('PLEASE PROCESS THE ATTACHED FILE AS CUTTER DIE.'));
	assert.ok(e.body.includes('DIE-1') && e.body.includes('DIE_1_MIS_50808'));
	assert.ok(e.body.endsWith('Regards,\nAdmin\nPrepress Team'), e.body);
	assert.equal(e.to, 'dies@example.test');

	await makeUser(c, 'co@example.test', ['coordinator']);
	const co = t.client();
	await co.login('co@example.test', 'password-1');
	assert.equal((await co.get(`/orders/${o.id}/po`)).status, 200); // anyone may download
	assert.equal((await co.post(`/orders/${o.id}/po`)).status, 403); // only prepress makes one
});

test('a cancelled order gets no new PO; an order without one says so', async () => {
	const c = t.client();
	await c.login();
	const o = (await c.post('/orders', await dieBody(c))).body;
	await c.post(`/orders/${o.id}/cancel`, { reason: 'Not needed' });
	assert.equal((await c.post(`/orders/${o.id}/po`)).status, 409);
	const { insertedId } = await t.db.collection('orders').insertOne({ tool_type: 'die', order_code: 'DIE-9', files: { po_versions: [] } });
	assert.equal((await c.get(`/orders/${insertedId}/po`)).status, 404);
	assert.equal((await c.get(`/orders/${insertedId}/po/bundle.zip`)).status, 404);
});

test('email wording, rows and sizes without a server', () => {
	const o = { tool_type: 'die', order_code: 'DIE-5', tool_no: 5, description: 'DIE_5_X', spec: { machine: 'MANUAL DIE' }, plan_date: '2026-12-10' };
	const e = emailText(o, null, 'Pat');
	assert.equal(e.subject, 'REQ DIE | PO DIE-5 | DIE_5_X');
	assert.ok(e.body.includes('REQUIRED BY 10/12/2026'));
	assert.equal(e.to, '');
	assert.ok(e.body.endsWith('\n\nRegards,\nPat\nPrepress Team'));
	assert.equal(emailText({ ...o, tool_type: 'foil_block', order_code: 'FOIL-3', client: 'Client B', product: 'Sample Box' }, null, 'Pat').subject,
		'REQ FOIL BLOCK | PO FOIL-3 | SAMPLE BOX');
	assert.equal(emailText({ ...o, tool_type: 'neg_film', order_code: 'NFILM-2', mis_numbers: ['12345'], job_code: 'J01234-1', description: 'Sample Leaflet' }, null, 'Pat').subject,
		'REQ NEGATIVE FILM | PO NFILM-2 | JOB J01234-1 | MIS 12345 | SAMPLE LEAFLET');
	assert.equal(emailText({ ...o, tool_type: 'foil_work', order_code: 'FJW-26-27-4', po_no: 'CDC/FOIL-PO/4/26-27', so_no: 'SL00042_26_27', description: 'Sample Card' }, null, 'Pat').subject,
		'REQ FOIL STAMPING | PO CDC/FOIL-PO/4/26-27 | SO SL00042_26_27 | SAMPLE CARD', 'foil job work: its PO number; no job card yet: the sales order');
	assert.equal(poFilename({ order_code: 'EMB-12-R1', tool_type: 'emboss_block', job_code: '1234-1', mis_numbers: ['12345', '12346'], client: 'Client B',
		product: 'A/B Carton', description: 'X' }), 'PO EMB-12-R1 Emboss block - JOB 1234-1 - MIS 12345, 12346 - Client B - A-B Carton.pdf');
	assert.equal(poFilename({ order_code: 'FJW-26-27-4', po_no: 'CDC/FOIL-PO/4/26-27', tool_type: 'foil_work', so_no: 'SL00042_26_27', client: 'Client B', description: 'Sample Card' }),
		'PO CDC-FOIL-PO-4-26-27 Foil job work - SO SL00042_26_27 - Client B - Sample Card.pdf');
	assert.equal(poFilename({ order_code: 'C-DIE-4', tool_type: 'com_die', description: '' }), 'PO C-DIE-4 Commercial die.pdf');
	assert.ok(poFilename({ order_code: 'DIE-1', tool_type: 'die', product: 'X'.repeat(400) }).length <= 184, 'kept to a sane length');
	assert.deepEqual(poRows({ ...o, spec: { sq_inch: 200.5 } }, 'V').find(([k]) => k === 'Area'), ['Area', '200.5 sq inch']); // a vendor who charges by area
	const rows = poRows({ ...o, ups: 4, ups_mixed: true, spec: { pertinax: 'YES' } }, 'V');
	assert.deepEqual(rows.find((r) => r[0] === 'Ups'), ['Ups', '4 MIXED']);
	assert.deepEqual(rows.find((r) => r[0] === 'Pertinax'), ['Pertinax', 'YES']);
	assert.ok(!rows.some((r) => r[0] === 'Nick'));
	assert.equal(agreedSize({ tool_type: 'foil_block', spec: { width_cm: 5, height_cm: 8 } }), '7 x 10 cm (border included)');
	assert.equal(agreedSize({ tool_type: 'emboss_block', spec: { width_cm: 18.7, height_cm: 10 } }), '20.5 x 12 cm (border included)');
	assert.equal(agreedSize({ tool_type: 'foil_block', spec: {} }), null);
	const co = { city: 'Test City' };
	assert.equal(cityFor({ plant: 'kolkata' }, co, ['kolkata', 'ahmedabad']), 'Test City');
	assert.equal(cityFor({ plant: 'ahmedabad' }, co, ['kolkata', 'ahmedabad']), 'Ahmedabad');
	assert.equal(cityFor({ plant: '' }, co, ['kolkata']), 'Test City');
});

test('a long description wraps and stays on one page', async () => {
	const { buildPoPdf } = await import('../po.js');
	const o = { tool_type: 'die', order_code: 'DIE-7', tool_no: 7, order_date: '2026-11-01', description: `DIE_7_${'VERY LONG DESCRIPTION '.repeat(22)}`, spec: {}, remarks: 'Line one\nLine two – with a dash' };
	const data = await buildPoPdf(o, 'Acme Dies', { name: 'Test Company Pvt. Ltd.', city: 'Test City' }, 1, new Date('2026-11-01T06:30:00Z'), 'Pat');
	const text = pdfText(data);
	assert.ok(text.includes('Line two - with a dash'));
	assert.ok(text.includes('generated 01/11/2026 12:00 by Pat')); // India time
	const fake = { widthOfTextAtSize: (s) => s.length * 5 };
	assert.deepEqual(wrap('aaaa bbbb ccccccccccccc', fake, 10, 40), ['aaaa', 'bbbb', 'cccccccc', 'ccccc']);
});

test('the drop-off location is a PO row', () => {
	const rows = poRows({ tool_type: 'film', order_code: 'FILM-1', drop_off: 'Panchla', spec: {} }, 'V');
	assert.deepEqual(rows.find((r) => r[0] === 'Drop Off At'), ['Drop Off At', 'Panchla']);
	assert.equal(poRows({ tool_type: 'film', order_code: 'FILM-1', spec: {} }, 'V').some((r) => r[0] === 'Drop Off At'), false);
});

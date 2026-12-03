/**
 * Measurement: synthetic PDFs always run; the spec's acceptance figures on the real
 * keylines and artwork (measured inches within 1%, tentative value within Rs 10) run
 * where the private files are present (tests/fixtures/private, kept out of git).
 */

import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, rgb } from 'pdf-lib';
import { measureDie, measureFoil, measureEmboss, openPdf, measurePdfBytes } from '../measure/index.js';
import { estimate } from '../estimate.js';
import { startPortal, form, REAL, SKIP_REAL } from './helpers.js';

const MM = 72 / 25.4;
const within1pct = (got, exp) => Math.abs(got - exp) <= Math.max(0.01 * exp, 0.1);

describe('real dies (spec acceptance)', { skip: SKIP_REAL }, () => {
	const x = REAL?.expected;
	for (const [no, [cuts, creases, perf, total, tentative]] of Object.entries(x?.dies || {})) {
		test(`die ${no}`, () => {
			const m = measureDie(openPdf(REAL.file(`dies/die_${no}.pdf`)));
			assert.equal(m.method, 'layers');
			assert.ok(within1pct(m.cuts_layer_in, cuts), `cuts ${m.cuts_layer_in}`);
			assert.ok(within1pct(m.creases_layer_in, creases), `creases ${m.creases_layer_in}`);
			assert.ok(within1pct(m.perforation_in, perf), `perforation ${m.perforation_in}`);
			assert.ok(within1pct(m.total_in, total), `total ${m.total_in}`);
			assert.ok(Math.abs(m.cut_in + m.crease_in + m.perforation_in - m.total_in) <= 0.2);
			const est = estimate(REAL.card('die'), 'die', { total_in: m.total_in, perforation_in: m.perforation_in, wood_size: x.wood_size });
			assert.ok(est.available);
			assert.ok(Math.abs(est.total - tentative) <= 10, `tentative ${est.total}`);
		});
	}

	test('a die drawn with quads counts them', () => {
		const q = x.die_quads;
		assert.ok(measureDie(openPdf(REAL.file(`dies/die_${q.die}.pdf`))).cuts_layer_in > q.min_cuts_in);
	});

	test('exactly the figures the Python portal measured', () => {
		for (const [no, [total, perf]] of Object.entries(x.dies_exact)) {
			const m = measureDie(openPdf(REAL.file(`dies/die_${no}.pdf`)));
			assert.deepEqual([m.total_in, m.perforation_in], [total, perf], `die ${no}`);
		}
	});
});

describe('real foil and emboss blocks', { skip: SKIP_REAL }, () => {
	for (const f of REAL?.expected.foils || []) {
		test(f.file, () => {
			const m = measureFoil(openPdf(REAL.file(`blocks/${f.file}.pdf`)));
			assert.deepEqual([m.width_mm, m.height_mm, m.pieces], [f.w, f.h, f.pieces]);
			const est = estimate(REAL.card('foil'), 'foil_block', { width_cm: m.width_cm, height_cm: m.height_cm, pieces: m.pieces });
			assert.ok(Math.abs(est.total - f.total) <= 0.01);
			assert.deepEqual([est.size_cm.w, est.size_cm.h], f.size);
		});
	}
	for (const e of REAL?.expected.embosses || []) {
		test(e.file, () => {
			const m = measureEmboss(openPdf(REAL.file(`blocks/${e.file}.pdf`)));
			assert.equal(m.method, 'male_label');
			assert.ok(Math.abs(m.width_cm - e.extent[0]) <= 0.02 && Math.abs(m.height_cm - e.extent[1]) <= 0.02, `${m.width_cm} x ${m.height_cm}`);
			const est = estimate(REAL.card('emboss'), 'emboss_block', { width_cm: m.width_cm, height_cm: m.height_cm });
			assert.deepEqual([est.size_cm.w, est.size_cm.h], e.plate);
			assert.ok(Math.abs(est.total - e.total) <= 0.01);
		});
	}
});

// ------------------------------------------------------------- synthetic PDFs (always run)

async function pdf(w, hgt, draw) {
	const doc = await PDFDocument.create();
	const page = doc.addPage([w, hgt]);
	draw?.(page);
	return Buffer.from(await doc.save());
}

test('die: colour fallback and the single-up warning', async () => {
	const data = await pdf(150 * MM, 150 * MM, (p) => {
		p.drawLine({ start: { x: 10, y: 100 }, end: { x: 82, y: 100 }, thickness: 1.0, color: rgb(0, 0, 0) }); // 1 in cut
		p.drawLine({ start: { x: 10, y: 50 }, end: { x: 154, y: 50 }, thickness: 0.54, color: rgb(1, 0, 0) }); // 2 in crease
	});
	const m = measureDie(openPdf(data));
	assert.equal(m.method, 'colour');
	assert.equal(m.cuts_layer_in, 1.0);
	assert.equal(m.creases_layer_in, 2.0);
	assert.ok(m.warnings.some((w) => w.includes('single-up')));
});

test('die: nothing found is manual', async () => {
	assert.equal(measureDie(openPdf(await pdf(595, 842))).method, 'manual');
});

test('emboss without the MALE label asks for the size by hand', async () => {
	const data = await pdf(300, 300, (p) => p.drawRectangle({ x: 10, y: 10, width: 190, height: 90, borderWidth: 1, borderColor: rgb(0, 0, 0) }));
	const m = measureEmboss(openPdf(data));
	assert.equal(m.method, 'manual');
	assert.equal(m.width_mm, null);
});

test('foil: the largest stroked, unfilled rectangle and "12 PCS"', async () => {
	const doc = await PDFDocument.create();
	const page = doc.addPage([400, 400]);
	page.drawRectangle({ x: 20, y: 20, width: 50 * MM, height: 30 * MM, borderWidth: 0.5, borderColor: rgb(0, 0, 0) });
	page.drawRectangle({ x: 250, y: 250, width: 10 * MM, height: 10 * MM, borderWidth: 0.5, borderColor: rgb(0, 0, 0) });
	page.drawText('12 PCS', { x: 20, y: 300, size: 12 });
	const m = measureFoil(openPdf(Buffer.from(await doc.save())));
	assert.equal(m.method, 'outline');
	assert.deepEqual([m.width_mm, m.height_mm, m.pieces, m.width_cm, m.height_cm], [50.0, 30.0, 12, 5, 3]);
});

test('a file that is not a PDF is refused', () => {
	assert.throws(() => measurePdfBytes('die', Buffer.from('not a pdf')));
});

// ------------------------------------------------------------- the API

describe('upload and estimate', () => {
	let t;
	before(async () => { t = await startPortal(); });
	after(async () => { await t?.stop(); });
	beforeEach(async () => { await t.reset(); });

	test('measure upload stores the PDF, the measurement and a PNG preview', async () => {
		const c = t.client();
		await c.login();
		const data = await pdf(150 * MM, 150 * MM, (p) => p.drawLine({ start: { x: 10, y: 100 }, end: { x: 82, y: 100 }, thickness: 1.0, color: rgb(0, 0, 0) }));
		const r = await c.post('/measure', form({ tool_type: 'die' }, { data, name: 'die 9999.pdf', type: 'application/pdf' }));
		assert.equal(r.status, 200, r.text);
		assert.equal(r.body.measurement.total_in, 1.0);
		const prev = await c.get(`/files/${r.body.preview_id}`);
		assert.equal(prev.status, 200);
		assert.equal(prev.bytes.subarray(0, 4).toString('hex'), '89504e47');
		const f = await t.db.collection('files').findOne({ original_name: 'die 9999.pdf' });
		assert.equal(f.kind, 'keyline');
		assert.equal(f.measurement.total_in, 1.0);
		assert.equal(String(f.preview_id), r.body.preview_id);

		assert.equal((await c.post('/measure', form({ tool_type: 'die' }, { data: Buffer.from('x'), name: 'x.pdf' }))).status, 422);
		assert.equal((await c.post('/measure', form({ tool_type: 'plate' }, { data, name: 'x.pdf' }))).status, 422);
		await c.post('/users', { name: 'Co', email: 'co@example.test', password: 'coord-pass-1', roles: ['coordinator'] });
		const co = t.client();
		await co.login('co@example.test', 'coord-pass-1');
		assert.equal((await co.post('/measure', form({ tool_type: 'die' }, { data, name: 'x.pdf' }))).status, 403);
	});

	test('real foil block upload', { skip: SKIP_REAL }, async () => {
		const c = t.client();
		await c.login();
		const f = REAL.expected.foils[0];
		const r = await c.post('/measure', form({ tool_type: 'foil_block' }, { data: REAL.file(`blocks/${f.file}.pdf`), name: 'foil.pdf', type: 'application/pdf' }));
		assert.equal(r.status, 200, r.text);
		assert.equal(r.body.measurement.width_mm, f.w);
		assert.equal(r.body.measurement.pieces, f.pieces);
	});

	test('estimate preview uses the card in force on the date', async () => {
		const c = t.client();
		await c.login();
		const nd = (await c.get('/vendors')).body.find((v) => v.name === 'Acme Dies');
		let r = await c.post('/measure/estimate', { vendor_id: nd.id, tool_type: 'die', on: '2026-11-26', figures: { total_in: 500, perforation_in: 2, wood_size: '1000X700 MM' } });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.body.total, 3323.78);
		assert.ok(r.body.rate_card_id);
		r = await c.post('/measure/estimate', { vendor_id: nd.id, tool_type: 'die', on: '2026-10-01', figures: { total_in: 500 } });
		assert.equal(r.body.available, false); // the November card did not exist yet
		assert.equal(r.body.rate_card_id, null);
	});
});

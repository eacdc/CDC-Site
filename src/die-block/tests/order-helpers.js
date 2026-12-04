/** Order helpers shared by the order, PO and bill tests (made-up data). */

import assert from 'node:assert/strict';
import { form } from './helpers.js';
import { sampleDie } from './samples.js';

export async function upload(c, toolType, data, name = 'sample.pdf') {
	const r = await c.post('/measure', form({ tool_type: toolType }, { data, name, type: 'application/pdf' }));
	assert.equal(r.status, 200, r.text);
	return r.body;
}

export async function vendorId(c, name) {
	return (await c.get('/vendors')).body.find((v) => v.name === name).id;
}

export async function dieBody(c, over = {}) {
	const up = await upload(c, 'die', await sampleDie(), 'die.pdf');
	const m = up.measurement;
	return {
		tool_type: 'die', order_date: '2026-11-26', vendor_id: await vendorId(c, 'Acme Dies'),
		mis_numbers: ['50808', '50809'], product: 'SAMPLE CARTON', ups: 9, dimension_mm: { l: 50, b: 28, h: 87 },
		spec: { board: '300 GSM', machine: 'CUTTER ONE', wood_size: '1000x700', pertinax: 'NO', nick: 'NO', emboss: 'NO', attached: 'PDF' },
		description: 'DIE_1_MIS_50808 & 50809_SAMPLE CARTON_50X28X87_9 UPS',
		main_pdf: up.file_id, tool_no: 1,
		figures: { total_in: m.total_in, perforation_in: m.perforation_in },
		...over,
	};
}

export async function makeUser(c, email, roles) {
	const r = await c.post('/users', { name: email.split('@')[0], email, password: 'password-1', roles });
	assert.equal(r.status, 200, r.text);
}

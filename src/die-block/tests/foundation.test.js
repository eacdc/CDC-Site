/** Sign-in, users, roles, vendors, settings, rate cards, files (carried over from the Python tests). */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startPortal, form } from './helpers.js';
import { rateCardFor } from '../routes/core.js';
import { seed } from '../seed.js';

let t;
before(async () => { t = await startPortal(); });
after(async () => { await t?.stop(); });
beforeEach(async () => { await t.reset(); });

test('sign-in is required and a wrong password is refused', async () => {
	const c = t.client();
	assert.equal((await c.get('/auth/me')).status, 401);
	assert.equal((await c.post('/auth/login', { email: 'admin@example.test', password: 'wrong' })).status, 401);
	assert.equal((await c.get('/health')).body.ok, true);
});

test('first admin, roles, and every create is audited', async () => {
	const c = t.client();
	const me = await c.login();
	assert.deepEqual(me.roles, ['admin']);

	let r = await c.post('/users', { name: 'Prepress One', email: 'pp@example.test', password: 'prepress-1', roles: ['prepress'] });
	assert.equal(r.status, 200, r.text);
	r = await c.post('/users', { name: 'Dup', email: 'PP@example.test', password: 'prepress-1', roles: ['prepress'] });
	assert.equal(r.status, 409);
	r = await c.post('/users', { name: 'Short', email: 's@example.test', password: 'short', roles: ['admin'] });
	assert.equal(r.status, 422);

	const pp = t.client();
	await pp.login('pp@example.test', 'prepress-1');
	assert.equal((await pp.get('/users')).status, 403);
	assert.equal((await pp.post('/vendors', { name: 'X' })).status, 403);
	assert.equal((await pp.get('/vendors')).status, 200);

	assert.equal(await t.db.collection('audit_log').countDocuments({ entity: 'user', action: 'create' }), 1);
});

test('staff with no email sign in by name; a user with no role can only look', async () => {
	const c = t.client();
	await c.login();

	let r = await c.post('/users', { name: 'Sales Two', email: '  Sales   Two ', password: 'viewer-pass-1', roles: [] });
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.email, 'sales two');
	assert.equal((await c.post('/users', { name: 'Again', email: 'SALES TWO', password: 'viewer-pass-1', roles: [] })).status, 409);
	assert.equal((await c.post('/users', { name: 'X', email: 'x', password: 'viewer-pass-1', roles: [] })).status, 422);
	assert.equal((await c.post('/users', { name: 'Bad', email: 'a@b', password: 'viewer-pass-1', roles: [] })).status, 422);

	const v = t.client();
	assert.equal((await v.post('/auth/login', { email: 'Nobody Here', password: '' })).status, 401);
	await v.login(' sales  TWO', '');
	assert.equal((await v.get('/orders')).status, 200);
	assert.equal((await v.get('/vendors')).status, 200);
	assert.equal((await v.post('/orders', {})).status, 403);
	assert.equal((await v.get('/users')).status, 403);
});

test('only admins need a password', async () => {
	const c = t.client();
	await c.login();
	assert.equal((await c.post('/auth/login', { email: 'admin@example.test', password: '' })).status, 401);

	const pp = (await c.post('/users', { name: 'Ravi', email: '', password: '', roles: ['prepress'] }));
	assert.equal((await c.post('/users', { name: 'Ravi', password: '', roles: ['prepress'] })).status, 422, 'login is required by the server');
	const u = (await c.post('/users', { name: 'Ravi', email: 'Ravi', roles: ['prepress'] })).body;
	assert.equal((await t.db.collection('users').findOne({ email: 'ravi' })).password_hash, undefined);
	const ravi = t.client();
	await ravi.login('ravi', '');
	assert.equal((await ravi.get('/auth/me')).status, 200);
	assert.equal(pp.status, 422);

	assert.equal((await c.patch(`/users/${u.id}`, { roles: ['admin'] })).status, 422);
	assert.equal((await c.patch(`/users/${u.id}`, { roles: ['admin'], password: 'ravi-admin-1' })).status, 200);
	assert.equal((await ravi.get('/auth/me')).status, 401, 'setting a password signs out old sessions');
	assert.equal((await t.client().post('/auth/login', { email: 'Ravi', password: '' })).status, 401);
	await ravi.login('Ravi', 'ravi-admin-1');
	assert.equal((await c.post('/users', { name: 'Boss', email: 'boss', password: 'boss-pass-1', roles: ['admin'] })).status, 200);
});

test('an admin cannot remove their own admin role; a password change signs out old sessions', async () => {
	const c = t.client();
	const me = await c.login();
	assert.equal((await c.patch(`/users/${me.id}`, { roles: ['prepress'] })).status, 422);
	assert.equal((await c.patch(`/users/${me.id}`, { active: false })).status, 422);

	const u = (await c.post('/users', { name: 'Co', email: 'co@example.test', password: 'coord-pass-1', roles: ['coordinator'] })).body;
	const co = t.client();
	await co.login('co@example.test', 'coord-pass-1');
	assert.equal((await co.get('/auth/me')).status, 200);
	assert.equal((await c.patch(`/users/${u.id}`, { password: 'coord-pass-2' })).status, 200);
	assert.equal((await co.get('/auth/me')).status, 401);
	await co.login('co@example.test', 'coord-pass-2');
	assert.equal((await c.patch(`/users/${u.id}`, { active: false })).status, 200);
	assert.equal((await co.get('/auth/me')).status, 401);
});

test('seeded vendors, rate cards and settings', async () => {
	const c = t.client();
	await c.login();
	const vendors = Object.fromEntries((await c.get('/vendors')).body.map((v) => [v.name, v]));
	assert.deepEqual(vendors['Acme Dies'].rate_cards, ['die']);
	assert.deepEqual(vendors['Gamma Foils'].rate_cards, ['foil_block']);
	assert.deepEqual(vendors['Beta Plates'].rate_cards, ['emboss_block']);
	assert.deepEqual(vendors['Delta Tools'].rate_cards, []);
	assert.equal(typeof vendors['Acme Dies'].id, 'string');
	assert.equal(vendors['Acme Dies'].active, true);
	const s = (await c.get('/settings')).body;
	assert.equal(s.tolerance_pct, 7);
	assert.ok(s.lists.machine.includes('CUTTER ONE'));
	assert.deepEqual(s.lists.pertinax, ['YES', 'NO']); // a default list the file does not set
	assert.equal(s.company.gstin, '99AAAAA0000A1Z5');
});

test('a new rate card closes the old one the day before', async () => {
	const c = t.client();
	await c.login();
	const nd = (await c.get('/vendors')).body.find((v) => v.name === 'Acme Dies');
	const old = (await c.get(`/rate-cards?vendor_id=${nd.id}`)).body[0];
	const body = Object.fromEntries(['tool_type', 'formula', 'rates', 'boards', 'special_items', 'header_charges', 'item_aliases'].map((k) => [k, old[k]]));
	Object.assign(body, { vendor_id: nd.id, valid_from: '2027-01-01' });
	body.rates.rule_per_in = 5.5;
	let r = await c.post('/rate-cards', body);
	assert.equal(r.status, 200, r.text);
	const cards = (await c.get(`/rate-cards?vendor_id=${nd.id}`)).body;
	assert.deepEqual(cards.map((x) => x.valid_to), [null, '2026-12-31']);

	const { ObjectId } = await import('mongodb');
	assert.equal((await rateCardFor(new ObjectId(nd.id), 'die', '2026-11-26')).rates.rule_per_in, 5.0);
	assert.equal((await rateCardFor(new ObjectId(nd.id), 'die', '2027-01-01')).rates.rule_per_in, 5.5);

	// a card that does not start after the current one is refused
	r = await c.post('/rate-cards', { ...body, valid_from: '2026-12-15' });
	assert.equal(r.status, 422);
	r = await c.post('/rate-cards', { ...body, valid_from: '2027-02-30' });
	assert.equal(r.status, 422);
});

test('settings: lists are merged and trimmed; admin only', async () => {
	const c = t.client();
	await c.login();
	const r = await c.patch('/settings', { lists: { machine: [' CUTTER ONE ', '', 'NEW CUTTER'] }, tolerance_pct: 8 });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(r.body.lists.machine, ['CUTTER ONE', 'NEW CUTTER']);
	assert.ok(r.body.lists.wood_size.length > 0);
	assert.equal(r.body.tolerance_pct, 8);
	assert.equal((await c.get('/audit?entity=settings')).body.length, 1);
});

test('vendors: create, duplicate name, edit', async () => {
	const c = t.client();
	await c.login();
	let r = await c.post('/vendors', { name: 'Zeta Dies', tool_types: ['die'] });
	assert.equal(r.status, 200, r.text);
	assert.equal((await c.post('/vendors', { name: 'Zeta Dies' })).status, 409);
	r = await c.put(`/vendors/${r.body.id}`, { name: 'Zeta Dies', aliases: ['ZETA DIES'], state: 'Other State' });
	assert.equal(r.status, 200);
	assert.deepEqual(r.body.aliases, ['ZETA DIES']);
	assert.equal((await c.put('/vendors/nope', { name: 'X' })).status, 404);
});

test('files: upload an extra file, download it with the header or a link token', async () => {
	const c = t.client();
	await c.login();
	const r = await c.post('/files', form({}, { data: Buffer.from('hello'), name: 'MFG file.txt', type: 'text/plain' }));
	assert.equal(r.status, 200, r.text);
	let d = await c.get(`/files/${r.body.file_id}?inline=false`);
	assert.equal(d.text, 'hello');
	assert.match(d.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''MFG%20file\.txt$/);

	const link = (await c.get('/auth/link-token')).body.token;
	const anon = t.client();
	d = await anon.get(`/files/${r.body.file_id}?t=${link}`);
	assert.equal(d.status, 200);
	assert.equal(d.text, 'hello');
	// a link token is read-only, and a session token is not accepted in the address
	assert.equal((await anon.post(`/files?t=${link}`, {})).status, 401);
	assert.equal((await anon.get(`/files/${r.body.file_id}?t=${c.token}`)).status, 401);
	assert.equal((await c.get('/files/0123456789abcdef01234567')).status, 404);
});

test('starting data: none means default settings and no vendors; it is loaded once', async () => {
	const d = t.db.client.db('empty-start');
	await seed(d, null);
	assert.equal(await d.collection('vendors').countDocuments(), 0);
	assert.equal((await d.collection('settings').findOne({ _id: 'global' })).company.name, '');
	const d2 = t.db.client.db('file-start');
	const data = { vendors: [{ name: 'Only Vendor', tool_types: ['die'] }], rate_cards: [{ vendor: 'Only Vendor', tool_type: 'die', formula: 'die_rule_length', rates: { rule_per_in: 1 } }, { vendor: 'Nobody', tool_type: 'die', formula: 'die_rule_length', rates: {} }] };
	await seed(d2, data);
	await seed(d2, { vendors: [{ name: 'Second' }] }); // vendors exist: not loaded again
	assert.deepEqual((await d2.collection('vendors').find().toArray()).map((v) => v.name), ['Only Vendor']);
	const cards = await d2.collection('rate_cards').find().toArray();
	assert.equal(cards.length, 1); // the card for an unknown vendor is skipped
	assert.equal(cards[0].valid_from, '2026-11-01');
	assert.equal(cards[0].valid_to, null);
});

/**
 * CDC AI Agent: sign-in, who may do what, users, chats, the agent loop and the
 * activity log, over HTTP on an in-memory MongoDB with a scripted stand-in for
 * Claude. No key, no network. Run with `npm run test:agent`.
 */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { z } from 'zod';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { setClaudeClientForTests } from '../lib/claude.js';
import { accessOf, mayUse } from './access.js';
import { addActionsForTests } from './actions.js';
import { contextFor, questionTurn } from './agent.js';
import { contextState, historyFrom } from './chats.js';
import { costOf } from './cost.js';
import { isEasyPin, normaliseMobile } from './auth.js';
import { TOOLS } from './config.js';
import * as db from './db.js';

process.env.JWT_SECRET = 'test-secret';
delete process.env.AGENT_MODEL;
delete process.env.AGENT_DAILY_LIMIT;

let mongo;
let server;
let base;
let removeActions;
const ran = [];
let duringStock = null;

/** What Claude "says", one entry per request, and every request it was sent. */
let script = [];
let requests = [];

const fakeClaude = () => {
	const stream = (params) => {
		requests.push(JSON.parse(JSON.stringify(params)));
		const listeners = [];
		return {
			on(event, fn) { if (event === 'text') listeners.push(fn); return this; },
			async finalMessage() {
				const next = script.shift();
				assert.ok(next, 'Claude was asked more often than the test expected');
				if (next.gate) await next.gate;
				if (next.say) next.say.forEach((t) => listeners.forEach((fn) => fn(t)));
				if (next.throws) throw next.throws;
				return { model: params.model, usage: { input_tokens: 1000, output_tokens: 100 }, stop_reason: 'end_turn', ...next.message };
			},
		};
	};
	return { messages: { stream }, beta: { messages: { stream } } };
};
const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
const says = (text, extra = {}) => ({ say: [text], message: { content: [thinking, { type: 'text', text }], ...extra } });
const calls = (...uses) => ({ message: { stop_reason: 'tool_use', content: [thinking, ...uses.map(([name, input], i) => ({ type: 'tool_use', id: `t${i}`, name, input }))] } });

function client(token = '') {
	const call = async (method, path, body) => {
		const res = await fetch(base + path, {
			method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await res.text();
		if (!res.headers.get('content-type').startsWith('text/event-stream')) return { status: res.status, body: JSON.parse(text) };
		const events = [...text.matchAll(/^event: (.+)\ndata: (.+)$/gm)].map(([, name, data]) => [name, JSON.parse(data)]);
		return { status: res.status, events, message: events.at(-1)[1].message, chatId: events[0][1].chat.id };
	};
	return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
}
async function signIn(mobile, pin) {
	const r = await client().post('/auth/login', { mobile, pin });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return client(r.body.token);
}

const BOSS = { mobile: '9000000001', pin: '482915' };
let boss;
let nextMobile = 9100000000;

/** Add a person through the API and take them past their first PIN. */
async function addPerson(fields = {}) {
	const mobile = String(++nextMobile);
	const r = await boss.post('/users', { name: 'Asha Test', mobile, pin: '639472', role: 'user', plants: ['KOL'], tools: [], ...fields });
	assert.equal(r.status, 201, JSON.stringify(r.body));
	const first = await signIn(mobile, '639472');
	const changed = await first.post('/me/pin', { currentPin: '639472', newPin: '571306' });
	assert.equal(changed.status, 200, JSON.stringify(changed.body));
	return { c: client(changed.body.token), id: r.body.id, mobile, pin: '571306' };
}

before(async () => {
	mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
	process.env.MONGODB_URI_AGENT = mongo.getUri();
	process.env.AGENT_DB_NAME = 'agent-test';
	const { default: routes } = await import('./routes.js');
	const { hashPin } = await import('./auth.js');
	await db.ready();
	await db.User.create({ name: 'Boss Test', mobile: BOSS.mobile, pinHash: await hashPin(BOSS.pin), mustChangePin: false, role: 'super' });
	removeActions = addActionsForTests(
		{
			name: 'test_stock', label: 'Checked stock', tool: 'inventory-summary', kind: 'view', description: 'x',
			input: z.strictObject({ plant: z.enum(['KOL', 'AHM']) }),
			run: async (input) => { ran.push(input); await duringStock?.(); return { free: 120 }; },
		},
		{ name: 'test_profit', label: 'Checked profit', tool: 'profitability', kind: 'view', needsPrices: true, description: 'x', input: z.strictObject({}), run: async () => ({ profit: 1 }) },
		{ name: 'test_close_po', label: 'Close a PO', tool: 'pending-po', kind: 'change', description: 'x', input: z.strictObject({}), run: async () => { ran.push('CHANGED'); return {}; } },
		{ name: 'test_broken', label: 'Broken', tool: 'qc', kind: 'view', description: 'x', input: z.strictObject({}), run: async () => { throw new Error('secret connection string'); } },
	);
	const app = express();
	app.use(express.json());
	app.use('/api/agent', routes);
	server = app.listen(0);
	base = `http://127.0.0.1:${server.address().port}/api/agent`;
	boss = await signIn(BOSS.mobile, BOSS.pin);
});
after(async () => {
	removeActions?.();
	setClaudeClientForTests(null);
	server?.close();
	await db.closeAgent();
	await mongo?.stop();
});
beforeEach(() => {
	script = [];
	requests = [];
	ran.length = 0;
	duringStock = null;
	setClaudeClientForTests(fakeClaude());
});

// ── rules on their own ──────────────────────────────────────────────────

test('roles: a viewer is never above view, an unknown tool or role gives nothing', () => {
	const tools = [{ tool: 'qc', level: 'change', changes: [] }, { tool: 'gone-tool', level: 'view' }];
	assert.equal(accessOf({ role: 'viewer', plants: ['KOL'], tools }).tools.get('qc').level, 'view');
	assert.equal(accessOf({ role: 'admin', plants: ['KOL'], tools }).tools.get('qc').level, 'change');
	assert.equal(accessOf({ role: 'admin', plants: [], tools }).tools.size, 1);
	assert.equal(accessOf({ role: 'owner', tools }).tools.size, 0);
	assert.equal(accessOf({ role: 'super', active: false }).tools.size, 0);
	const all = accessOf({ role: 'super' });
	assert.equal(all.tools.size, TOOLS.length);
	assert.deepEqual([all.plants, all.seePrices], [['KOL', 'AHM'], true]);
});

test('actions: tool, prices and ticked changes all have to allow it', () => {
	const view = { name: 'v', tool: 'qc', kind: 'view' };
	const change = { name: 'c', tool: 'qc', kind: 'change' };
	const user = (level, changes = [], role = 'user', seePrices = false) => accessOf({ role, plants: ['KOL'], seePrices, tools: [{ tool: 'qc', level, changes }] });
	assert.ok(mayUse(user('view'), view));
	assert.ok(!mayUse(user('view'), { ...view, tool: 'dispatch' }));
	assert.ok(!mayUse(user('view'), { ...view, needsPrices: true }));
	assert.ok(mayUse(user('view', [], 'user', true), { ...view, needsPrices: true }));
	assert.ok(!mayUse(user('view', ['c']), change));
	assert.ok(!mayUse(user('change'), change));
	assert.ok(mayUse(user('change', ['c']), change));
	assert.ok(mayUse(user('change', [], 'admin'), change));
	assert.ok(!mayUse(user('change', ['c'], 'viewer'), change));
	assert.ok(!mayUse(accessOf({ role: 'super' }), { name: 'x', tool: null, kind: 'change' }));
});

test('mobile numbers, easy PINs, cost', () => {
	assert.equal(normaliseMobile('+91 90000 00001'), '9000000001');
	for (const p of ['111111', '123456', '654321', '012345']) assert.ok(isEasyPin(p), p);
	assert.ok(!isEasyPin('482915'));
	assert.equal(costOf('claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6 }), 24.2);
	assert.equal(costOf('some-new-model', { input_tokens: 5 }), null);
});

test('the time of a question is India time and the prompt itself carries no date', () => {
	assert.match(questionTurn('hi', new Date('2027-01-01T20:00:00Z')).content[0].text, /Saturday.*2 January 2027.*1:30/);
	const u = { name: 'A', role: 'viewer', plants: ['KOL'], tools: [] };
	assert.deepEqual(contextFor(u), contextFor({ ...u }));
	assert.notEqual(contextFor(u).accessKey, contextFor({ ...u, seePrices: true }).accessKey);
	assert.equal(contextFor(u).accessKey, contextFor({ ...u, name: 'B' }).accessKey);
});

test('a new version keeps the conversation without its old reasoning; changed access drops it', () => {
	const chat = { seq: 4, contextKey: 'c1', accessKey: 'a1', contextFrom: 0, thinkingFrom: 0 };
	assert.deepEqual(contextState(chat, { contextKey: 'c1', accessKey: 'a1' }), { contextFrom: 0, thinkingFrom: 0, restarted: false });
	assert.deepEqual(contextState(chat, { contextKey: 'c2', accessKey: 'a1' }), { contextFrom: 0, thinkingFrom: 5, restarted: false });
	assert.deepEqual(contextState(chat, { contextKey: 'c2', accessKey: 'a2' }), { contextFrom: 5, thinkingFrom: 5, restarted: true });
	const turns = JSON.stringify([{ role: 'user', content: [] }, { role: 'assistant', content: [thinking, { type: 'text', text: 'x' }] }]);
	const history = historyFrom([{ seq: 2, turns }, { seq: 6, turns }], 5);
	assert.deepEqual(history[1].content.map((b) => b.type), ['text']);
	assert.deepEqual(history[3].content.map((b) => b.type), ['thinking', 'text']);
});

// ── sign-in ─────────────────────────────────────────────────────────────

test('nothing opens without a sign-in, or with a token made for another CDC tool', async () => {
	const { default: jwt } = await import('jsonwebtoken');
	const u = await db.User.findOne({ mobile: BOSS.mobile });
	const other = jwt.sign({ kind: 'maintenance', uid: String(u._id), v: u.tokenVersion }, 'test-secret');
	for (const c of [client(), client('rubbish'), client(other)]) {
		for (const path of ['/session', '/chats', '/users', '/activity', '/setup']) assert.equal((await c.get(path)).status, 401, path);
		assert.equal((await c.post('/ask', { text: 'hi' })).status, 401);
	}
});

test('a given PIN opens only the change-PIN page, and easy or unchanged PINs are refused', async () => {
	const mobile = String(++nextMobile);
	await boss.post('/users', { name: 'New Person', mobile, pin: '639472', role: 'viewer', plants: ['AHM'] });
	const c = await signIn(`+91 ${mobile}`, '639472');
	assert.equal((await c.get('/session')).body.user.mustChangePin, true);
	assert.equal((await c.get('/chats')).body.code, 'PIN_CHANGE_REQUIRED');
	assert.equal((await c.post('/ask', { text: 'hi' })).body.code, 'PIN_CHANGE_REQUIRED');
	for (const newPin of ['123456', '639472', '12']) assert.equal((await c.post('/me/pin', { currentPin: '639472', newPin })).status, 400, newPin);
	const r = await c.post('/me/pin', { currentPin: '639472', newPin: '571306' });
	assert.equal(r.status, 200);
	assert.equal((await c.get('/session')).status, 401, 'the old token has ended');
	assert.equal((await client(r.body.token).get('/chats')).status, 200);
});

test('five wrong PINs lock the number, even sent all at once, and a reset unlocks it', async () => {
	const p = await addPerson();
	const unknown = await client().post('/auth/login', { mobile: '9999999999', pin: '000001' });
	const wrong = await client().post('/auth/login', { mobile: p.mobile, pin: '000001' });
	assert.deepEqual([unknown.status, unknown.body], [wrong.status, wrong.body], 'an unknown number looks the same as a wrong PIN');
	await Promise.all(Array.from({ length: 12 }, (_, i) => client().post('/auth/login', { mobile: p.mobile, pin: `0000${10 + i}` })));
	assert.equal((await client().post('/auth/login', { mobile: p.mobile, pin: p.pin })).status, 423, 'the right PIN is refused while locked');
	assert.ok(await db.Activity.exists({ kind: 'sign-in-locked', 'user.id': p.id }));
	await boss.put(`/users/${p.id}`, { pin: '284617' });
	await signIn(p.mobile, '284617');
});

test('database operators in the sign-in are not taken as queries', async () => {
	for (const body of [{ mobile: { $gt: '' }, pin: { $gt: '' } }, { mobile: BOSS.mobile, pin: { $ne: '' } }, {}]) {
		assert.equal((await client().post('/auth/login', body)).status, 400);
	}
});

// ── users ───────────────────────────────────────────────────────────────

test('only the super admin reaches users, setup and the log', async () => {
	const { c } = await addPerson({ role: 'admin', tools: TOOLS.map((t) => ({ tool: t.id, level: 'change' })) });
	for (const path of ['/users', '/setup', '/activity']) assert.equal((await c.get(path)).status, 403, path);
	assert.equal((await c.post('/users', { name: 'X Y', mobile: '9222222222', pin: '482915', role: 'super' })).status, 403);
	assert.equal((await c.put('/users/000000000000000000000000', { role: 'super' })).status, 403);
});

test('a person is checked before being saved, and no PIN or hash ever comes back', async () => {
	const good = { name: 'Ravi Test', mobile: String(++nextMobile), pin: '482915', role: 'user', plants: ['KOL'], tools: [{ tool: 'qc', level: 'view' }] };
	const r = await boss.post('/users', good);
	assert.equal(r.status, 201);
	assert.ok(!/pinHash|482915/.test(JSON.stringify([r.body, (await boss.get('/users')).body, (await boss.get('/activity?days=1')).body])));
	assert.equal((await boss.post('/users', good)).body.code, 'DUPLICATE');
	const other = { ...good, mobile: String(++nextMobile) };
	for (const bad of [{ name: '' }, { mobile: '12345' }, { pin: '111111' }, { pin: '4829' }, { role: 'owner' }, { plants: [] }, { plants: ['XXX'] },
		{ tools: [{ tool: 'nope', level: 'view' }] }, { role: 'viewer', tools: [{ tool: 'qc', level: 'change' }] },
		{ tools: [{ tool: 'qc', level: 'change', changes: ['nope'] }] }, { tools: [{ tool: 'qc', level: 'view' }, { tool: 'qc', level: 'view' }] }]) {
		assert.equal((await boss.post('/users', { ...other, ...bad })).status, 400, JSON.stringify(bad));
	}
});

test('blocking or changing a person counts at once; the super admin cannot lock themselves out', async () => {
	const p = await addPerson({ tools: [{ tool: 'qc', level: 'view' }] });
	assert.equal((await p.c.get('/session')).body.access.tools.length, 1);
	await boss.put(`/users/${p.id}`, { tools: [] });
	assert.equal((await p.c.get('/session')).body.access.tools.length, 0);
	await boss.put(`/users/${p.id}`, { active: false });
	assert.equal((await p.c.get('/session')).status, 401);
	assert.equal((await client().post('/auth/login', { mobile: p.mobile, pin: p.pin })).status, 401);
	assert.equal((await boss.put(`/users/${p.id}`, { role: 'viewer', plants: [] })).status, 400);

	const me = (await boss.get('/session')).body.user.id;
	assert.equal((await boss.put(`/users/${me}`, { role: 'viewer' })).status, 400);
	assert.equal((await boss.put(`/users/${me}`, { active: false })).status, 400);
	const log = (await boss.get(`/activity?kind=user-changed`)).body.rows.find((x) => x.target.id === p.id && x.changes.some((c) => c.field === 'tools'));
	assert.deepEqual(log.changes, [{ field: 'tools', from: 'QC Tool: view', to: 'none' }]);
});

// ── asking ──────────────────────────────────────────────────────────────

test('a question is streamed, kept, and goes back to Claude unchanged with the next one', async () => {
	const { c } = await addPerson({ tools: [{ tool: 'inventory-summary', level: 'view' }] });
	script = [calls(['test_stock', { plant: 'KOL' }]), says('120 sheets free.'), says('Yes.')];
	const one = await c.post('/ask', { text: '  How much is free? ' });
	assert.deepEqual(one.events.map(([n]) => n), ['start', 'step', 'text', 'done']);
	assert.equal(one.message.text, '120 sheets free.');
	assert.deepEqual(one.message.steps, ['Checked stock']);

	const two = await c.post('/ask', { chatId: one.chatId, text: 'Sure?' });
	assert.equal(two.message.text, 'Yes.');
	const [first, second, third] = requests;
	assert.equal(first.model, 'claude-opus-5-6');
	assert.equal(first.fallbacks, 'default');
	assert.deepEqual(first.tools.map((t) => t.name), ['list_my_tools', 'test_stock']);
	assert.deepEqual([third.system, third.tools], [first.system, first.tools]);
	assert.deepEqual(third.messages.slice(0, 3), second.messages, 'earlier turns come back exactly as sent');
	assert.deepEqual(third.messages[3].content[0], thinking);
	assert.deepEqual(third.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
	assert.deepEqual(JSON.parse(second.messages[2].content[0].content), { free: 120 });

	const open = (await c.get(`/chats/${one.chatId}`)).body;
	assert.deepEqual(open.messages.map((m) => m.text), ['How much is free?', '120 sheets free.', 'Sure?', 'Yes.']);
	assert.ok(!JSON.stringify(open).includes('sig'), 'reasoning is not sent to the screen');
	assert.equal(open.chat.answering, false);

	const row = (await boss.get('/activity?kind=question')).body.rows.find((r) => r.chatId === one.chatId && r.actions.length);
	assert.equal(row.text, 'How much is free?');
	assert.deepEqual([row.actions[0].tool, row.actions[0].ok, row.actions[0].input], ['inventory-summary', true, '{"plant":"KOL"}']);
	assert.ok(Math.abs(row.costUsd - 2 * (1000 * 4 + 100 * 20) / 1e6) < 1e-9);
});

test('Claude is offered, and can run, only what the person may use', async () => {
	const { c } = await addPerson({ tools: [{ tool: 'inventory-summary', level: 'view' }, { tool: 'profitability', level: 'view' }, { tool: 'pending-po', level: 'change', changes: ['test_close_po'] }, { tool: 'qc', level: 'view' }] });
	script = [
		calls(['test_stock', { plant: 'AHM' }], ['test_profit', {}], ['test_close_po', {}], ['made_up', {}], ['test_stock', { plant: 'KOL', extra: 1 }], ['test_broken', {}]),
		says('I could not read those.'),
	];
	const r = await c.post('/ask', { text: 'Everything please' });
	assert.equal(r.message.status, 'done');
	assert.deepEqual(requests[0].tools.map((t) => t.name), ['list_my_tools', 'test_broken', 'test_stock'], 'no profit, no change');
	const results = requests[1].messages[2].content;
	assert.ok(results.every((x) => x.is_error), JSON.stringify(results));
	assert.match(results[0].content, /that plant/);
	assert.match(results[1].content, /does not have access/);
	assert.match(results[2].content, /Changes cannot be made/);
	assert.equal(results[3].content, results[1].content);
	assert.match(results[4].content, /not valid/);
	assert.ok(!JSON.stringify(requests[1]).includes('secret connection'), 'the inner error stays on the server');
	assert.deepEqual(ran, []);
});

test('access taken away while an answer is being written counts from the next step', async () => {
	const p = await addPerson({ tools: [{ tool: 'inventory-summary', level: 'view' }] });
	duringStock = async () => { await db.User.updateOne({ _id: p.id }, { $set: { tools: [] } }); };
	script = [calls(['test_stock', { plant: 'KOL' }]), calls(['test_stock', { plant: 'KOL' }]), says('Stopped.')];
	await p.c.post('/ask', { text: 'stock' });
	assert.equal(ran.length, 1);
	assert.match(requests[2].messages[4].content[0].content, /does not have access/);

	// Blocked part-way: no answer at all.
	await db.User.updateOne({ _id: p.id }, { $set: { tools: [{ tool: 'inventory-summary', level: 'view' }] } });
	duringStock = async () => { await boss.put(`/users/${p.id}`, { active: false }); };
	script = [calls(['test_stock', { plant: 'KOL' }]), calls(['test_stock', { plant: 'KOL' }])];
	assert.equal((await p.c.post('/ask', { text: 'stock' })).message.status, 'failed');
});

test('after access changes, earlier messages no longer go to Claude and the person is told', async () => {
	const p = await addPerson({ tools: [{ tool: 'inventory-summary', level: 'view' }] });
	script = [says('One.'), says('Two.'), says('Three.')];
	const { chatId } = await p.c.post('/ask', { text: 'first' });
	await boss.put(`/users/${p.id}`, { tools: [] });
	const two = await p.c.post('/ask', { chatId, text: 'second' });
	assert.match(two.message.note, /access has changed/);
	assert.equal(requests[1].messages.length, 1);
	const three = await p.c.post('/ask', { chatId, text: 'third' });
	assert.equal(three.message.note, '');
	assert.equal(requests[2].messages.length, 3);
});

test('a failed answer says so, leaves the conversation sound and does not use up the day', async () => {
	const { default: Anthropic } = await import('@anthropic-ai/sdk');
	const { c, id } = await addPerson();
	script = [says('Hello.'), { say: ['Hal'], throws: new Anthropic.RateLimitError(429, {}, 'x', new Headers()) }, says('', { stop_reason: 'refusal', content: [] }), says('Back.')];
	const { chatId } = await c.post('/ask', { text: 'hi' });
	const busy = await c.post('/ask', { chatId, text: 'again' });
	assert.equal(busy.message.status, 'failed');
	assert.match(busy.message.text, /busy/);
	assert.match((await c.post('/ask', { chatId, text: 'no' })).message.text, /can't help/);
	assert.equal((await c.post('/ask', { chatId, text: 'third' })).message.text, 'Back.');
	assert.deepEqual(requests[3].messages.map((m) => m.role), ['user', 'assistant', 'user'], 'failed questions are left out');
	const day = await db.Daily.findOne({ _id: new RegExp(`^${id}:`) });
	assert.equal(day.count, 2);
	const rows = (await boss.get(`/activity?kind=question&userId=${id}`)).body;
	assert.deepEqual([rows.totals.questions, rows.totals.failed, rows.totals.people], [4, 2, 1]);
});

test('a reply lost part-way is asked for again, and the half already shown is taken back', async () => {
	const { c } = await addPerson();
	script = [{ say: ['Hal'], throws: new Error('terminated') }, says('Hello.')];
	const r = await c.post('/ask', { text: 'hi' });
	assert.deepEqual(r.events.map(([n]) => n), ['start', 'text', 'retry', 'text', 'done']);
	assert.equal(r.message.text, 'Hello.');
});

test('a reply cut off in the middle of an action runs nothing and does not break the chat', async () => {
	const { c } = await addPerson({ tools: [{ tool: 'inventory-summary', level: 'view' }] });
	script = [{ message: { stop_reason: 'max_tokens', content: [thinking, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 't', name: 'test_stock', input: { plant: 'KOL' } }] } }, says('Fine.')];
	const r = await c.post('/ask', { text: 'hi' });
	assert.match(r.message.note, /cut off/);
	assert.deepEqual(ran, []);
	await c.post('/ask', { chatId: r.chatId, text: 'go on' });
	assert.deepEqual(requests[1].messages[1].content, [{ type: 'text', text: 'Let me look.' }]);
});

test('an agent that never stops using its tools is stopped', async () => {
	const { c } = await addPerson();
	script = Array.from({ length: 13 }, () => calls(['list_my_tools', {}]));
	const r = await c.post('/ask', { text: 'loop' });
	assert.match(r.message.text, /too many steps/);
	assert.equal(script.length, 0);
});

test('one question at a time in a chat; a second waits its turn', async () => {
	const { c } = await addPerson();
	script = [says('One.')];
	const { chatId } = await c.post('/ask', { text: 'hi' });
	let open;
	script = [{ ...says('Two.'), gate: new Promise((r) => { open = r; }) }];
	const slow = c.post('/ask', { chatId, text: 'slow' });
	while (requests.length < 2) await new Promise((r) => { setTimeout(r, 10); });
	assert.equal((await c.get(`/chats/${chatId}`)).body.chat.answering, true);
	assert.equal((await c.post('/ask', { chatId, text: 'second' })).body.code, 'BUSY');
	open();
	assert.equal((await slow).message.text, 'Two.');
	assert.equal((await c.get(`/chats/${chatId}`)).body.messages.length, 4);
});

test('the daily limit, and what cannot be asked', async () => {
	process.env.AGENT_DAILY_LIMIT = '2';
	try {
		const { c } = await addPerson();
		script = [says('1'), says('2')];
		await c.post('/ask', { text: 'a' });
		await c.post('/ask', { text: 'b' });
		const r = await c.post('/ask', { text: 'c' });
		assert.deepEqual([r.status, r.body.code], [429, 'DAILY_LIMIT']);
		assert.equal((await c.get('/chats')).body.chats.length, 2, 'no empty chat is left behind');
		for (const text of ['', '   ', 'x'.repeat(4001)]) assert.equal((await c.post('/ask', { text })).status, 400);
	} finally {
		delete process.env.AGENT_DAILY_LIMIT;
	}
});

test('a chat is its owner\'s alone, the super admin included, and can be deleted', async () => {
	const a = await addPerson();
	const b = await addPerson();
	script = [says('Private.')];
	const { chatId } = await a.c.post('/ask', { text: 'mine' });
	for (const c of [b.c, boss]) {
		assert.equal((await c.get(`/chats/${chatId}`)).status, 404);
		assert.equal((await c.del(`/chats/${chatId}`)).status, 404);
		assert.equal((await c.post('/ask', { chatId, text: 'hi' })).status, 404);
	}
	assert.equal((await a.c.get('/chats/rubbish')).status, 404);
	assert.equal((await a.c.del(`/chats/${chatId}`)).status, 200);
	assert.equal((await a.c.get('/chats')).body.chats.length, 0);
	assert.equal((await a.c.get(`/chats/${chatId}`)).status, 404);
	assert.ok((await boss.get(`/activity?userId=${a.id}&kind=question`)).body.rows.length, 'the log keeps the question');
});

test('the log comes in pages and refuses filters it does not know', async () => {
	await db.Activity.insertMany(Array.from({ length: 60 }, (_, i) => ({ kind: 'sign-in', at: new Date(Date.now() - i * 1000), user: { id: 'pages', name: 'P' } })));
	const one = (await boss.get('/activity?userId=pages')).body;
	assert.deepEqual([one.rows.length, one.more], [50, true]);
	const two = (await boss.get(`/activity?userId=pages&before=${one.rows.at(-1).at}`)).body;
	assert.deepEqual([two.rows.length, two.more], [10, false]);
	for (const q of ['kind=nope', 'days=-1', 'days=x', 'before=x']) assert.equal((await boss.get(`/activity?${q}`)).status, 400, q);
});

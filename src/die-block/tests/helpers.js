/**
 * Test harness: an in-memory MongoDB (mongodb-memory-server-core), a temp
 * folder for files, and the portal's router on a free local port.
 *
 *   const t = await startPortal();   // in before()
 *   const c = t.client(); await c.login();
 *   await c.get('/vendors')  ->  { status, body, headers, bytes }
 *   await t.reset();                 // fresh database for the next test
 *   await t.stop();                  // in after()
 */

import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { MongoClient } from 'mongodb';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Made-up vendors, rates and company (safe for a public repository). */
export const TEST_SEED_FILE = fileURLToPath(new URL('./fixtures/test-seed.json', import.meta.url));
export const TEST_SEED = JSON.parse(readFileSync(TEST_SEED_FILE, 'utf8'));
export const TEST_CARD = Object.fromEntries(TEST_SEED.rate_cards.map((rc) => [rc.vendor, rc]));

process.env.JWT_SECRET ||= 'test-secret';
process.env.DIE_BLOCK_ADMIN_EMAIL = 'admin@example.test';
process.env.DIE_BLOCK_ADMIN_PASSWORD = 'admin-pass-1';
process.env.DIE_BLOCK_SEED_FILE = TEST_SEED_FILE;
delete process.env.R2_BUCKET;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.DB_SERVER; // never the real ERP from tests
delete process.env.DB_HOST;

const { setDb, ready, closeDieBlock } = await import('../db.js');
const { LocalStorage, setStorage } = await import('../storage.js');
const { default: router } = await import('../routes.js');
const { setErpSource, clearClientCache } = await import('../erp.js');
const { drain } = await import('../bills/queue.js');

/**
 * A made-up ERP: tests put job cards in fakeErp.jobs, each
 * { id, job_no, no, fyear, job_date, client, job_name, mis, qty, cancelled, closed, plant? }.
 * Sales order lines with no job card yet go in fakeErp.salesOrders, each
 * { id, so_no, so_date, client, job_name, mis, qty, plant? }.
 * fakeErp.fail = true makes every read fail, as an unreachable ERP would.
 */
export const fakeErp = {
	jobs: [],
	salesOrders: [],
	clientNames: [],
	products: [], // { client, name, mis }
	fail: false,
	async clients() {
		if (this.fail) throw new Error('connection refused');
		return this.clientNames.map((name) => ({ name }));
	},
	cardNames: [],
	async jobNamesOf(plant, client) {
		if (this.fail) throw new Error('connection refused');
		return this.cardNames.filter((p) => p.client === client).map((p) => ({ name: p.name, mis: p.mis }));
	},
	async productsOf(plant, client) {
		if (this.fail) throw new Error('connection refused');
		return this.products.filter((p) => p.client === client).map((p) => ({ name: p.name, mis: p.mis }));
	},
	async salesOrdersByMis(plant, mis) {
		if (this.fail) throw new Error('connection refused');
		return this.salesOrders.filter((x) => (x.plant || 'kolkata') === plant && mis.includes(String(x.mis))).map((x) => ({ ...x, plant }));
	},
	async jobsByNumber(plant, keys) {
		if (this.fail) throw new Error('connection refused');
		return this.jobs.filter((j) => (j.plant || 'kolkata') === plant && keys.includes(`${j.no}|${j.fyear}`)).map((j) => ({ ...j, plant }));
	},
	async searchMis(plant, [digits]) {
		if (this.fail) throw new Error('connection refused');
		return this.products.filter((p) => String(p.mis).startsWith(digits)).map((p) => {
			const job = this.jobs.filter((j) => String(j.mis) === String(p.mis) && !j.cancelled).sort((a, b) => b.job_date.localeCompare(a.job_date))[0];
			const so = this.salesOrders.find((x) => String(x.mis) === String(p.mis));
			return { mis: p.mis, product: p.name, client: p.client, job_no: job?.job_no ?? null, job_date: job?.job_date ?? null, closed: job?.closed ?? 0,
				so_no: so?.so_no ?? null, so_date: so?.so_date ?? null };
		});
	},
	async searchJobs(plant, [digits, ...years]) {
		if (this.fail) throw new Error('connection refused');
		return this.jobs.filter((j) => (j.plant || 'kolkata') === plant && !j.cancelled && years.includes(j.fyear) && String(j.no).startsWith(digits)).map((j) => ({ ...j, plant }));
	},
	async jobsByMis(plant, mis) {
		if (this.fail) throw new Error('connection refused');
		return this.jobs.filter((j) => (j.plant || 'kolkata') === plant && mis.includes(String(j.mis))).map((j) => ({ ...j, plant }));
	},
};
setErpSource(fakeErp);

export const ADMIN = { email: 'admin@example.test', password: 'admin-pass-1' };

/**
 * The real business files (sample keylines, artwork, bills, the register, the real
 * starting data and the figures expected from them) live in tests/fixtures/private,
 * which is kept out of git. -> null where they are not present, so those tests skip.
 */
const PRIVATE = fileURLToPath(new URL('./fixtures/private/', import.meta.url));
export const REAL = existsSync(`${PRIVATE}expected.json`) && existsSync(`${PRIVATE}seed.json`)
	? {
		dir: PRIVATE,
		file: (p) => readFileSync(PRIVATE + p),
		has: (p) => existsSync(PRIVATE + p),
		seed: JSON.parse(readFileSync(`${PRIVATE}seed.json`, 'utf8')),
		expected: JSON.parse(readFileSync(`${PRIVATE}expected.json`, 'utf8')),
		card(vendorKey) {
			const name = this.expected.vendors[vendorKey];
			return this.seed.rate_cards.find((rc) => rc.vendor === name);
		},
	}
	: null;
export const SKIP_REAL = REAL ? false : 'real sample files not in tests/fixtures/private';

export async function startPortal() {
	const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
	const mongo = await MongoClient.connect(mongod.getUri());
	const dir = await mkdtemp(join(tmpdir(), 'die-block-'));
	const app = express();
	app.use(express.json({ limit: '50mb' }));
	app.use('/api/die-block', router);
	const server = await new Promise((resolve) => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}/api/die-block`;
	let n = 0;

	const t = {
		base,
		db: null,
		async reset() {
			n += 1;
			t.db = mongo.db(`t${n}`);
			setDb(t.db);
			setStorage(new LocalStorage(join(dir, `t${n}`)));
			fakeErp.jobs = [];
			fakeErp.salesOrders = [];
			fakeErp.clientNames = [];
			fakeErp.products = [];
			fakeErp.cardNames = [];
			clearClientCache();
			fakeErp.fail = false;
			await ready();
			return t.db;
		},
		client: () => makeClient(base),
		async stop() {
			await new Promise((r) => server.close(r));
			await closeDieBlock();
			await mongo.close();
			await mongod.stop();
			await rm(dir, { recursive: true, force: true });
		},
	};
	await t.reset();
	return t;
}

function makeClient(base) {
	let token = '';
	async function call(method, path, body, opts = {}) {
		const headers = { ...(opts.headers || {}) };
		if (token && !opts.noAuth) headers.Authorization = `Bearer ${token}`;
		let payload;
		// a Kolkata order must name its drop-off location; tests that do not care get Panchla
		// (send drop_off: null to test the rule itself)
		if (/^\/orders(\/[0-9a-f]{24})?$/.test(path) && (method === 'POST' || method === 'PUT') && body && !(body instanceof FormData)
			&& !('drop_off' in body) && String(body.plant || 'kolkata').toLowerCase() === 'kolkata') {
			body = { ...body, drop_off: 'Panchla' };
		}
		if (body instanceof FormData) payload = body;
		else if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
			payload = JSON.stringify(body);
		}
		const res = await fetch(base + path, { method, headers, body: payload });
		const bytes = Buffer.from(await res.arrayBuffer());
		let json = null;
		if ((res.headers.get('content-type') || '').includes('json') && bytes.length) json = JSON.parse(bytes.toString('utf8'));
		// a bill is read in the background: tests get it back once read (opts.noWait: as the upload answers)
		if (method === 'POST' && res.status === 200 && !opts.noWait && /^\/invoices(\/[0-9a-f]{24}\/extract)?$/.test(path) && json?.id) {
			await drain();
			return call('GET', `/invoices/${json.id}`, undefined, opts);
		}
		return { status: res.status, body: json, bytes, headers: res.headers, text: bytes.toString('utf8') };
	}
	const c = {
		get: (p, o) => call('GET', p, undefined, o),
		post: (p, b, o) => call('POST', p, b ?? {}, o),
		put: (p, b, o) => call('PUT', p, b, o),
		patch: (p, b, o) => call('PATCH', p, b, o),
		del: (p, o) => call('DELETE', p, undefined, o),
		async login(email = ADMIN.email, password = ADMIN.password) {
			const r = await call('POST', '/auth/login', { email, password });
			if (r.status !== 200) throw new Error(`login ${r.status}: ${r.text}`);
			token = r.body.token;
			return r.body.user;
		},
		logout() {
			token = '';
		},
		get token() {
			return token;
		},
	};
	return c;
}

/** A multipart body: fields plus one file. */
export function form(fields, file) {
	const f = new FormData();
	for (const [k, v] of Object.entries(fields || {})) f.append(k, String(v));
	if (file) f.append(file.field || 'file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name);
	return f;
}

/**
 * The bill reading queue. Uploading a bill only saves the scan and marks it
 * `read_state: 'queued'`; this reads queued bills in the background, oldest
 * first, two at a time, so the person can upload the next bill straight away.
 *
 * The queue lives in the database (invoices.read_state), so a bill queued
 * before a restart or a deploy is still read afterwards:
 *   queued  -> reading -> done | failed
 * A bill left 'reading' by a server that stopped is queued again after STALE_MS.
 */

import { db, utcnow } from '../db.js';

const AT_ONCE = 2;
const STALE_MS = 5 * 60_000;
const SWEEP_MS = 60_000;

let work = null; // (invoice) -> Promise; set by the bills routes
let running = 0;
let pumping = false;
let again = false;
let timer = null;

/** The bills routes say how a queued bill is read. */
export function setWorker(fn) {
	work = fn;
}

/** Something was queued: start reading if there is room. */
export function kick() {
	if (!work) return;
	pump().catch((e) => console.error('[bill queue]', e?.message || e));
}

async function pump() {
	if (pumping) {
		again = true; // the running pump looks once more before it stops
		return;
	}
	pumping = true;
	try {
		do {
			again = false;
			while (running < AT_ONCE) {
				const inv = await db().collection('invoices').findOneAndUpdate(
					{ read_state: 'queued' },
					{ $set: { read_state: 'reading', read_started_at: utcnow() } },
					{ sort: { queued_at: 1, _id: 1 }, returnDocument: 'after' },
				);
				if (!inv) break;
				running += 1;
				readOne(inv).finally(() => {
					running -= 1;
					kick();
				});
			}
		} while (again && running < AT_ONCE);
	} finally {
		pumping = false;
	}
}

async function readOne(inv) {
	try {
		const failed = await work(inv);
		await db().collection('invoices').updateOne({ _id: inv._id, read_state: 'reading' },
			{ $set: { read_state: failed ? 'failed' : 'done', read_at: utcnow() } });
	} catch (e) {
		// never leave a bill stuck: it shows "could not read" and can be read again
		const msg = `The invoice reader failed: ${e?.message || e}`;
		await db().collection('invoices').updateOne({ _id: inv._id },
			{ $set: { read_state: 'failed', read_at: utcnow(), 'extraction.error': msg } }).catch(() => {});
	}
}

/** Bills a stopped server left half-read go back in the queue; then read what is waiting. */
export async function sweep() {
	await db().collection('invoices').updateMany(
		{ read_state: 'reading', read_started_at: { $lt: new Date(Date.now() - STALE_MS) } },
		{ $set: { read_state: 'queued' } },
	);
	kick();
}

/** Called once the database is ready: resume the queue, and look again every minute. */
export function startQueue() {
	sweep().catch(() => {});
	if (!timer) {
		timer = setInterval(() => sweep().catch(() => {}), SWEEP_MS);
		timer.unref?.();
	}
}

/** Where each waiting bill is in the queue: id -> 1, 2, ... */
export async function queuePositions() {
	const waiting = await db().collection('invoices').find({ read_state: 'queued' }, { projection: { _id: 1 } })
		.sort({ queued_at: 1, _id: 1 }).toArray();
	return new Map(waiting.map((x, i) => [String(x._id), i + 1]));
}

/** For tests: wait until nothing is queued or being read. */
export async function drain() {
	for (let i = 0; i < 3000; i += 1) {
		if (!running && !pumping && !(await db().collection('invoices').countDocuments({ read_state: { $in: ['queued', 'reading'] } }))) return;
		if (!running && !pumping) kick();
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error('the bill queue did not finish');
}

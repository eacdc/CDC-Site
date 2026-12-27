/**
 * Die and Block Portal: MongoDB.
 *
 * Its own connection (MONGODB_URI_dieBlock) and database (DIE_BLOCK_DB_NAME),
 * like the maintenance module, so it can be backed up or moved on its own.
 * The portal works with plain documents through the driver (`db()` returns the
 * driver's Db), with snake_case field names that the screens read as they are.
 *
 * `ready()` connects once, makes the indexes and loads the starting data
 * (insert-if-missing), then runs the one-time data changes (migrate.js).
 * Every route awaits it first.
 */

import mongoose from 'mongoose';
import { ObjectId } from 'mongodb';
import { mongoUri, dbName } from './config.js';
import { ApiError } from './errors.js';

let conn = null;
let database = null;
let readyPromise = null;

export { ObjectId };

export function db() {
	if (!database) throw new ApiError(503, 'The portal database is not connected yet. Try again in a moment.', 'DB_NOT_READY');
	return database;
}

/** For tests: use this database and skip connecting. */
export function setDb(d) {
	database = d;
	readyPromise = null;
}

export function ready() {
	if (!readyPromise) {
		readyPromise = (async () => {
			if (!database) {
				const uri = mongoUri();
				if (!uri) throw new ApiError(503, 'The portal has no database set (MONGODB_URI_dieBlock).', 'DB_NOT_CONFIGURED');
				conn = mongoose.createConnection(uri, { dbName: dbName(), serverSelectionTimeoutMS: 15000 });
				await conn.asPromise();
				database = conn.db;
			}
			await ensureIndexes(database);
			const { seed } = await import('./seed.js');
			await seed(database);
			const { migrate } = await import('./migrate.js');
			await migrate(database);
			// bills queued before a restart are read now
			const { startQueue } = await import('./bills/queue.js');
			startQueue();
		})().catch((err) => {
			readyPromise = null;
			throw err;
		});
	}
	return readyPromise;
}

export async function closeDieBlock() {
	if (conn) await conn.close().catch(() => {});
	conn = null;
	database = null;
	readyPromise = null;
}

export async function ensureIndexes(d) {
	await d.collection('users').createIndex({ email: 1 }, { unique: true });
	await d.collection('orders').createIndex({ order_code: 1 }, { unique: true });
	await d.collection('orders').createIndex({ description: 'text' });
	for (const f of ['tool_no', 'mis_numbers', 'vendor_id', 'billing_status', 'dimension_mm.l', 'dimension_mm.b', 'dimension_mm.h', 'order_date']) {
		await d.collection('orders').createIndex({ [f]: 1 });
	}
	await d.collection('orders').createIndex({ tool_type: 1, tool_no: 1, repeat_no: 1 });
	// duplicate bills are a check the coordinator can release with a reason, so this index is not unique
	await d.collection('invoices').createIndex({ vendor_id: 1, invoice_no: 1, fy: 1 });
	await d.collection('invoices').createIndex({ status: 1 });
	await d.collection('invoices').createIndex({ read_state: 1, queued_at: 1 });
	await d.collection('invoices').createIndex({ legacy_key: 1 }, { unique: true, partialFilterExpression: { legacy_key: { $exists: true } } });
	await d.collection('rate_cards').createIndex({ vendor_id: 1, tool_type: 1, valid_from: 1 });
	await d.collection('audit_log').createIndex({ entity: 1, entity_id: 1, time: 1 });
	await d.collection('vendors').createIndex({ name: 1 }, { unique: true });
	await d.collection('fms_tools').createIndex({ source: 1, fms_id: 1, tool_type: 1 }, { unique: true });
	await d.collection('orders').createIndex({ 'po_group.id': 1 }, { sparse: true });
	await d.collection('orders').createIndex({ fms_tool_id: 1 }, { sparse: true });
	await d.collection('orders').createIndex({ fms_more_tool_ids: 1 }, { sparse: true });
}

/** Atomically take the next value of a number series (starts at 1). */
export async function nextNumber(series) {
	const doc = await db().collection('counters').findOneAndUpdate(
		{ _id: series },
		{ $inc: { next_value: 1 } },
		{ upsert: true, returnDocument: 'before' },
	);
	if (!doc) {
		// the series was just made at 0 -> 1; start at 1
		await db().collection('counters').updateOne({ _id: series }, { $set: { next_value: 2 } });
		return 1;
	}
	return Number(doc.next_value);
}

export async function peekNumber(series) {
	const doc = await db().collection('counters').findOne({ _id: series });
	return doc ? Number(doc.next_value) : 1;
}

/** A path id as an ObjectId, or 404. */
export function oid(v, what = 'Not found') {
	if (v instanceof ObjectId) return v;
	if (typeof v !== 'string' || !ObjectId.isValid(v) || String(new ObjectId(v)) !== v.toLowerCase()) throw new ApiError(404, what);
	return new ObjectId(v);
}

/** Mongo document -> what the screens read: _id -> id, ObjectId -> string, no password hashes. */
export function jsonable(v) {
	if (v === null || v === undefined) return v ?? null;
	if (v instanceof ObjectId) return String(v);
	if (v instanceof Date) return v.toISOString();
	if (Array.isArray(v)) return v.map(jsonable);
	if (typeof v === 'object') {
		if (v._bsontype === 'Decimal128') return Number(v.toString());
		const out = {};
		for (const [k, x] of Object.entries(v)) {
			if (k === 'password_hash') continue;
			out[k === '_id' ? 'id' : k] = jsonable(x);
		}
		return out;
	}
	return v;
}

export const utcnow = () => new Date();

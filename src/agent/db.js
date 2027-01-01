/**
 * CDC AI Agent MongoDB connection and models.
 *
 * Its own connection (MONGODB_URI_AGENT, falling back to MONGODB_URI) and its
 * own database (AGENT_DB_NAME), like the Maintenance Module, so it can be
 * backed up, restored or moved without touching anything else.
 *
 * `ready()` connects once and registers the models. Every route awaits it first.
 */

import mongoose from 'mongoose';
import { mongoUri, dbName, ROLE_CODES, PLANT_CODES, TOOL_IDS, LEVELS } from './config.js';
import { ApiError } from './errors.js';

const { Schema } = mongoose;

const actor = new Schema({ id: String, name: String }, { _id: false });

const userSchema = new Schema({
	name: { type: String, required: true },
	mobile: { type: String, required: true, unique: true },
	pinHash: { type: String, required: true },
	/** Set while the PIN is one someone else chose: nothing else works until it is changed. */
	mustChangePin: { type: Boolean, default: true },
	role: { type: String, enum: ROLE_CODES, required: true },
	plants: { type: [String], enum: PLANT_CODES, default: [] },
	/** May see rates, amounts, cost and profit. */
	seePrices: { type: Boolean, default: false },
	/** Tools this person has; one left out is "No access". `changes`: the ticked changes, for role "user". */
	tools: {
		type: [new Schema({
			tool: { type: String, enum: TOOL_IDS, required: true },
			level: { type: String, enum: LEVELS, required: true },
			changes: { type: [String], default: [] },
		}, { _id: false })],
		default: [],
	},
	active: { type: Boolean, default: true },
	failedTries: { type: Number, default: 0 },
	lockedUntil: { type: Date, default: null },
	lastLoginAt: { type: Date, default: null },
	/** Bumped on a PIN change or switch-off; tokens carrying an older value stop working. */
	tokenVersion: { type: Number, default: 0 },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'ag_users' });

const chatSchema = new Schema({
	userId: { type: Schema.Types.ObjectId, required: true },
	title: { type: String, default: '' },
	/** Hidden by its owner. The questions stay in the activity log. */
	deleted: { type: Boolean, default: false },
	/** Number of the last message. */
	seq: { type: Number, default: 0 },
	/** A question is being answered until then, so a second one waits. */
	busyUntil: { type: Date, default: null },
	/** What the last answer was given with (agent.js contextFor): a change restarts or trims what Claude is sent. */
	accessKey: { type: String, default: '' },
	contextKey: { type: String, default: '' },
	/** Messages before this number are shown but no longer sent to Claude. */
	contextFrom: { type: Number, default: 0 },
	/** Messages before this number are sent without Claude's reasoning, which was tied to an older prompt. */
	thinkingFrom: { type: Number, default: 0 },
	/** Tokens of conversation at the last answer. */
	contextTokens: { type: Number, default: 0 },
	lastAt: { type: Date, default: Date.now },
}, { timestamps: true, collection: 'ag_chats' });
chatSchema.index({ userId: 1, deleted: 1, lastAt: -1 });

/**
 * One question or one answer, as shown. `turns` holds the exact messages
 * exchanged with Claude for an answer (the question, every tool step, the
 * reply) as JSON text: Claude rejects a conversation whose earlier turns come
 * back changed, and a string cannot be reshaped on its way through Mongo.
 */
const messageSchema = new Schema({
	chatId: { type: Schema.Types.ObjectId, required: true },
	userId: { type: Schema.Types.ObjectId, required: true },
	seq: { type: Number, required: true },
	from: { type: String, enum: ['user', 'agent'], required: true },
	text: { type: String, default: '' },
	/** Names of the steps taken, shown under an answer. */
	steps: { type: [String], default: [] },
	/** done | failed (an answer that did not come: left out of the conversation) */
	status: { type: String, enum: ['done', 'failed'], default: 'done' },
	/** A line shown with it, such as "the answer was cut off". */
	note: { type: String, default: '' },
	turns: { type: String, default: '' },
	at: { type: Date, default: Date.now },
}, { collection: 'ag_messages' });
messageSchema.index({ chatId: 1, seq: 1 }, { unique: true });

/** The activity log: who asked what, which tools were used, what changed, what it cost. Never edited. */
const activitySchema = new Schema({
	at: { type: Date, default: Date.now },
	/** question | sign-in | sign-in-locked | user-added | user-changed | pin-changed */
	kind: { type: String, required: true },
	user: actor,
	/** For user changes: whose record. */
	target: actor,
	chatId: { type: String, default: '' },
	text: { type: String, default: '' },
	actions: {
		type: [new Schema({ name: String, label: String, tool: String, kind: String, input: String, ok: Boolean, error: String, ms: Number }, { _id: false })],
		default: [],
	},
	changes: { type: [new Schema({ field: String, from: String, to: String }, { _id: false })], default: [] },
	ok: { type: Boolean, default: true },
	error: { type: String, default: '' },
	model: { type: String, default: '' },
	inputTokens: { type: Number, default: 0 },
	outputTokens: { type: Number, default: 0 },
	/** null: the model has no price listed in cost.js. */
	costUsd: { type: Number, default: 0 },
	ms: { type: Number, default: 0 },
}, { collection: 'ag_activity' });
activitySchema.index({ at: -1 });
activitySchema.index({ 'user.id': 1, at: -1 });

/** One per person per India-time day: questions asked. Counted up front, so a burst cannot pass the limit. */
const usageSchema = new Schema({
	_id: String,
	count: { type: Number, default: 0 },
	at: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 },
}, { collection: 'ag_daily' });

export let User = null;
export let Chat = null;
export let Message = null;
export let Activity = null;
export let Daily = null;

let connection = null;
let connecting = null;

export async function ready() {
	if (connection?.readyState === 1 && Daily) return;
	if (connecting) return connecting;
	const uri = mongoUri();
	if (!uri) throw new ApiError(500, 'NOT_CONFIGURED', 'The server has no MONGODB_URI_AGENT or MONGODB_URI set.');
	connecting = (async () => {
		connection = await mongoose.createConnection(uri, { dbName: dbName() }).asPromise();
		User = connection.model('AgUser', userSchema);
		Chat = connection.model('AgChat', chatSchema);
		Message = connection.model('AgMessage', messageSchema);
		Activity = connection.model('AgActivity', activitySchema);
		Daily = connection.model('AgDaily', usageSchema);
		await Promise.all([User, Chat, Message, Activity, Daily].map((m) => m.init()));
	})();
	try {
		await connecting;
	} catch (err) {
		connection = null;
		Daily = null;
		throw err;
	} finally {
		connecting = null;
	}
}

export async function closeAgent() {
	const c = connection;
	connection = null;
	User = Chat = Message = Activity = Daily = null;
	if (c) await c.close();
}

/**
 * Maintenance Module MongoDB connection and models.
 *
 * Its own connection (MONGODB_URI_MAINTENANCE, falling back to MONGODB_URI)
 * and its own database (MAINT_DB_NAME), like the supplier portal, so it can be
 * backed up, restored or moved without touching anything else. Collections
 * are prefixed mt_.
 *
 * `ready()` connects once, registers the models and loads the starting lists
 * (insert-if-missing). Every route awaits it first.
 */

import mongoose from 'mongoose';
import { mongoUri, dbName, PLANT_CODES, ROLE_CODES, STATUSES, CRITICALITY, KINDS, LANGUAGES, TICKET_TYPES, TICKET_STATUSES } from './config.js';
import { DEFAULT_DEPARTMENTS, DEFAULT_MACHINE_TYPES } from './seed.js';
import { ApiError } from './errors.js';

const { Schema } = mongoose;

const actor = new Schema({ id: String, name: String }, { _id: false });
const contact = new Schema({
	name: { type: String, default: '' },
	contactPerson: { type: String, default: '' },
	phone: { type: String, default: '' },
	email: { type: String, default: '' },
}, { _id: false });

const subAssemblySchema = new Schema({
	/** Stable code (SA1, SA2…) that tickets will point at; renaming keeps it. */
	code: { type: String, required: true },
	name: { type: String, required: true },
	/** Removed parts stay, switched off, so old tickets still read. */
	active: { type: Boolean, default: true },
}, { _id: false });

/**
 * Preventive maintenance plan: from startDate, every `every` months or days
 * (services/pm-dates.js works out the due dates). One per machine.
 */
const pmPlanSchema = new Schema({
	startDate: { type: String, required: true },
	unit: { type: String, enum: ['months', 'days'], required: true },
	every: { type: Number, required: true },
	setBy: actor,
	setAt: Date,
}, { _id: false });

/** A due date of the plan, marked done: when it was actually done, by whom. */
const pmDoneSchema = new Schema({
	dueDate: { type: String, required: true },
	doneOn: { type: String, required: true },
	note: { type: String, default: '' },
	by: actor,
	at: Date,
}, { _id: false });

export const machineSchema = new Schema({
	assetId: { type: String, required: true, unique: true },
	plant: { type: String, enum: PLANT_CODES, required: true },
	departmentCode: { type: String, required: true },
	name: { type: String, required: true },
	machineType: { type: String, default: '' },
	kind: { type: String, enum: KINDS, default: 'Production' },
	make: { type: String, default: '' },
	model: { type: String, default: '' },
	serialNo: { type: String, default: '' },
	yearInstalled: { type: Number, default: null },
	location: { type: String, default: '' },
	/** The ERP machine this one books production under. Several units may share one. */
	erpMachineId: { type: Number, default: null },
	erpMachineName: { type: String, default: '' },
	/** null = not rated yet. */
	criticality: { type: String, enum: [...CRITICALITY, null], default: null },
	status: { type: String, enum: STATUSES, default: 'Running' },
	statusSince: { type: Date, default: Date.now },
	contract: {
		type: { type: String, enum: ['None', 'AMC', 'Warranty'], default: 'None' },
		vendor: { type: String, default: '' },
		startDate: { type: String, default: '' },
		endDate: { type: String, default: '' },
		notes: { type: String, default: '' },
	},
	oem: { type: contact, default: () => ({}) },
	serviceVendor: { type: contact, default: () => ({}) },
	subAssemblies: { type: [subAssemblySchema], default: [] },
	notes: { type: String, default: '' },
	retired: { type: Boolean, default: false },
	retiredAt: { type: Date, default: null },
	retiredReason: { type: String, default: '' },
	pmPlan: { type: pmPlanSchema, default: null },
	pmDone: { type: [pmDoneSchema], default: [] },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_machines' });
machineSchema.index({ plant: 1, departmentCode: 1, name: 1 });
machineSchema.index({ plant: 1, erpMachineId: 1 });

const departmentSchema = new Schema({
	code: { type: String, required: true, unique: true },
	name: { type: String, required: true },
	/** ERP DepartmentMaster names that map here. */
	erpNames: { type: [String], default: [] },
	sort: { type: Number, default: 0 },
	active: { type: Boolean, default: true },
}, { timestamps: true, collection: 'mt_departments' });

const machineTypeSchema = new Schema({
	name: { type: String, required: true, unique: true },
	kind: { type: String, enum: KINDS, default: 'Production' },
	parts: { type: [String], default: [] },
	active: { type: Boolean, default: true },
}, { timestamps: true, collection: 'mt_machine_types' });

const userSchema = new Schema({
	name: { type: String, required: true },
	mobile: { type: String, required: true, unique: true },
	pinHash: { type: String, required: true },
	role: { type: String, enum: ROLE_CODES, required: true },
	plants: { type: [String], enum: PLANT_CODES, default: [] },
	language: { type: String, enum: LANGUAGES, default: 'en' },
	active: { type: Boolean, default: true },
	failedTries: { type: Number, default: 0 },
	lockedUntil: { type: Date, default: null },
	lastLoginAt: { type: Date, default: null },
	/** Bumped on PIN change or deactivation; tokens carrying an older value stop working. */
	tokenVersion: { type: Number, default: 0 },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_users' });

const counterSchema = new Schema({
	_id: String,
	seq: { type: Number, default: 0 },
}, { collection: 'mt_counters' });

const auditSchema = new Schema({
	at: { type: Date, default: Date.now },
	user: actor,
	entity: { type: String, required: true },
	entityId: { type: String, required: true },
	action: { type: String, required: true },
	changes: { type: [{ field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed, _id: false }], default: [] },
	note: { type: String, default: '' },
}, { collection: 'mt_audit' });
auditSchema.index({ entity: 1, entityId: 1, at: -1 });

const person = new Schema({ id: String, name: String, phone: String }, { _id: false });

const ticketUpdateSchema = new Schema({
	at: { type: Date, default: Date.now },
	/** report: a (further) report of the problem; reply: a WhatsApp reply to it; note, status, assigned, type: from the screens. */
	kind: { type: String, required: true },
	by: person,
	text: { type: String, default: '' },
	mediaUrl: { type: String, default: '' },
	mediaType: { type: String, default: '' },
	/** A photo sent with the report form, in the private R2 bucket; shown through a short-lived link. */
	mediaKey: { type: String, default: '' },
}, { _id: false });

export const ticketSchema = new Schema({
	ticketNo: { type: String, required: true, unique: true },
	plant: { type: String, enum: PLANT_CODES, required: true },
	assetId: { type: String, required: true },
	machineName: { type: String, default: '' },
	departmentCode: { type: String, default: '' },
	type: { type: String, enum: TICKET_TYPES, required: true },
	status: { type: String, enum: TICKET_STATUSES, default: 'Open' },
	problem: { type: String, default: '' },
	source: { type: String, enum: ['whatsapp', 'app', 'form'], required: true },
	reportedBy: person,
	reportedAt: { type: Date, required: true },
	/** When the machine stopped: the report of a Breakdown, or the moment an Issue became one. */
	downSince: { type: Date, default: null },
	assignedTo: actor,
	assignedAt: { type: Date, default: null },
	startedAt: { type: Date, default: null },
	/**
	 * When the work should be done: one of TICKET_TARGETS, chosen by admin,
	 * coordinator or plant head when they assign the ticket. dueAt is the end of
	 * the target day (India time); null for "More than 7 days".
	 */
	target: {
		type: new Schema({
			code: { type: String, default: '' },
			dueAt: { type: Date, default: null },
			setBy: actor,
			setAt: { type: Date, default: null },
		}, { _id: false }),
		default: null,
	},
	closedAt: { type: Date, default: null },
	closedBy: actor,
	closeNote: { type: String, default: '' },
	/** When the machine ran again (Breakdown only); downtime = runningAt − downSince. */
	runningAt: { type: Date, default: null },
	downtimeMinutes: { type: Number, default: null },
	cancelReason: { type: String, default: '' },
	updates: { type: [ticketUpdateSchema], default: [] },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_tickets' });
ticketSchema.index({ assetId: 1, status: 1 });
ticketSchema.index({ plant: 1, status: 1, reportedAt: -1 });
ticketSchema.index({ plant: 1, status: 1, 'target.dueAt': 1 });

/**
 * The module's WhatsApp messages: a new or closed ticket posted to the plant
 * group, an assigned ticket sent to the engineer. Written before the send, so
 * a failed or interrupted send is retried by the background job.
 */
const waOutboxSchema = new Schema({
	ticketNo: { type: String, required: true },
	/** report | closed (to the group) | assigned (to the engineer). */
	kind: { type: String, default: 'report' },
	/** A group id (…@g.us) or a mobile with country code (91…). */
	to: { type: String, required: true },
	toName: { type: String, default: '' },
	text: { type: String, required: true },
	mediaKey: { type: String, default: '' },
	/** pending → sending → sent; failed after the last try; skipped where sending is off. */
	state: { type: String, default: 'pending' },
	tries: { type: Number, default: 0 },
	lastTryAt: { type: Date, default: null },
	lastError: { type: String, default: '' },
	sentAt: { type: Date, default: null },
}, { timestamps: true, collection: 'mt_wa_outbox' });
waOutboxSchema.index({ state: 1, createdAt: 1 });

export let Machine = null;
export let Ticket = null;
export let WaOutbox = null;
export let Department = null;
export let MachineType = null;
export let User = null;
export let Counter = null;
export let Audit = null;

let connection = null;
let connecting = null;

async function seedDefaults() {
	await Promise.all(DEFAULT_DEPARTMENTS.map((d, i) => Department.updateOne(
		{ code: d.code },
		{ $setOnInsert: { ...d, sort: (i + 1) * 10, active: true } },
		{ upsert: true },
	)));
	await Promise.all(DEFAULT_MACHINE_TYPES.map((t) => MachineType.updateOne(
		{ name: t.name },
		{ $setOnInsert: { ...t, active: true } },
		{ upsert: true },
	)));
}

export async function ready() {
	if (connection?.readyState === 1 && Machine) return;
	if (connecting) return connecting;
	const uri = mongoUri();
	if (!uri) throw new ApiError(500, 'NOT_CONFIGURED', 'The server has no MONGODB_URI_MAINTENANCE or MONGODB_URI set.');
	connecting = (async () => {
		connection = await mongoose.createConnection(uri, { dbName: dbName() }).asPromise();
		Machine = connection.model('MtMachine', machineSchema);
		Department = connection.model('MtDepartment', departmentSchema);
		MachineType = connection.model('MtMachineType', machineTypeSchema);
		User = connection.model('MtUser', userSchema);
		Counter = connection.model('MtCounter', counterSchema);
		Audit = connection.model('MtAudit', auditSchema);
		Ticket = connection.model('MtTicket', ticketSchema);
		WaOutbox = connection.model('MtWaOutbox', waOutboxSchema);
		await Promise.all([Machine, Department, MachineType, User, Counter, Audit, Ticket, WaOutbox].map((m) => m.init()));
		await seedDefaults();
	})();
	try {
		await connecting;
	} catch (err) {
		connection = null;
		Machine = null;
		throw err;
	} finally {
		connecting = null;
	}
}

/** Next number in a named sequence, atomically. */
export async function nextSeq(key) {
	const doc = await Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, new: true });
	return doc.seq;
}

/** Reserve `count` numbers in a sequence at once; returns the last one reserved. */
export async function reserveSeq(key, count) {
	const doc = await Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: count } }, { upsert: true, new: true });
	return doc.seq;
}

export async function audit({ user, entity, entityId, action, changes = [], note = '' }) {
	await Audit.create({ user: user ? { id: String(user.id), name: user.name } : null, entity, entityId: String(entityId), action, changes, note });
}

export async function closeMaintenance() {
	if (connection) await connection.close();
	connection = null;
	Machine = null;
	Ticket = null;
}

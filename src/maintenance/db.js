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
import { mongoUri, dbName, PLANT_CODES, ROLE_CODES, STATUSES, CRITICALITY, KINDS, LANGUAGES, TICKET_TYPES, TICKET_STATUSES, PO_TYPE_CODES, PO_CURRENCIES } from './config.js';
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
	/** Planned maintenance: the plan's due date it is for ('' when the machine has no plan). */
	pmDueDate: { type: String, default: '' },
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
	/** When the ticket first got a to-be-done time (the MIS: "assigned within 3 hours"). */
	firstTargetAt: { type: Date, default: null },
	/** Each time the to-be-done date was moved later, and why (Manu, 7 Dec 2026). */
	extensions: {
		type: [new Schema({ at: Date, by: actor, from: Date, to: Date, fromText: String, toText: String, reason: String }, { _id: false })],
		default: [],
	},
	closedAt: { type: Date, default: null },
	closedBy: actor,
	closeNote: { type: String, default: '' },
	/** When the machine ran again (Breakdown only); downtime = runningAt − downSince. */
	runningAt: { type: Date, default: null },
	downtimeMinutes: { type: Number, default: null },
	/** Times the machine was stopped to do the work of an Issue or planned maintenance (services/stops.js); `to` null: still stopped. */
	stops: {
		type: [new Schema({ from: { type: Date, required: true }, to: { type: Date, default: null }, by: actor, endedBy: actor }, { _id: false })],
		default: [],
	},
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
	/** report | stopped | closed (to the group) | assigned (to the engineer). */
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

// ── purchase orders ─────────────────────────────────────────────────────

/** A supplier, as on the register's Supplier Master. `key` is the name lower-cased, for finding duplicates. */
const supplierSchema = new Schema({
	name: { type: String, required: true },
	key: { type: String, required: true, unique: true },
	address1: { type: String, default: '' },
	address2: { type: String, default: '' },
	address3: { type: String, default: '' },
	city: { type: String, default: '' },
	state: { type: String, default: '' },
	pin: { type: String, default: '' },
	gstin: { type: String, default: '' },
	active: { type: Boolean, default: true },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_suppliers' });
supplierSchema.index({ gstin: 1 });

/** A part on the parts list: what stock is counted by. Picked on a PO line, or added from it. */
const itemSchema = new Schema({
	code: { type: String, required: true, unique: true },
	name: { type: String, required: true },
	key: { type: String, required: true, unique: true },
	unit: { type: String, default: 'Nos' },
	type: { type: String, default: '' },
	active: { type: Boolean, default: true },
	createdBy: actor,
}, { timestamps: true, collection: 'mt_items' });

const poLineSchema = new Schema({
	lineNo: { type: Number, required: true },
	/** The part (stock types); description is what is printed. */
	itemCode: { type: String, default: '' },
	description: { type: String, required: true },
	/** The machine it is for; blank = for stock (stock types) or an old register PO. */
	assetId: { type: String, default: '' },
	machineName: { type: String, default: '' },
	qty: { type: Number, required: true },
	unit: { type: String, default: '' },
	rate: { type: Number, required: true },
	/** The supplier's discount on this line, % (Manu, 9 Dec 2026); the line's amount is after it. */
	discPct: { type: Number, default: 0 },
	/** Filled by bills (and, from the register, lines that had an invoice number). */
	billedQty: { type: Number, default: 0 },
	receivedQty: { type: Number, default: 0 },
	invoiceNos: { type: [String], default: [] },
}, { _id: false });

export const poSchema = new Schema({
	poNo: { type: String, required: true, unique: true },
	plant: { type: String, enum: PLANT_CODES, required: true },
	/** Financial year (26-27) and number in it, per plant. */
	fy: { type: String, required: true },
	seq: { type: Number, required: true },
	date: { type: String, required: true },
	/** null on POs brought in from the register, which had no type. */
	type: { type: String, enum: [...PO_TYPE_CODES, null], default: null },
	/** Chemical / General Goods: put the lines in stock (other types: fixed by the type). */
	addToStock: { type: Boolean, default: false },
	/** INR, or USD for a supplier abroad (no GST). */
	currency: { type: String, enum: PO_CURRENCIES, default: 'INR' },
	supplierId: { type: String, default: '' },
	/** The supplier as printed on this PO. */
	supplier: {
		name: String, address1: String, address2: String, address3: String, city: String, state: String, pin: String, gstin: String,
	},
	billTo: { type: String, default: '' },
	shipTo: { type: String, default: '' },
	lines: { type: [poLineSchema], default: [] },
	/** A discount on the whole PO, as an amount: old POs only; new ones put it on each line (discPct). */
	discount: { type: Number, default: 0 },
	packing: { type: Number, default: 0 },
	freight: { type: Number, default: 0 },
	/** Rates in % on (basic − discount + packing + freight). */
	cgst: { type: Number, default: 0 },
	sgst: { type: Number, default: 0 },
	igst: { type: Number, default: 0 },
	paymentTerms: { type: String, default: '' },
	deliveryTerms: { type: String, default: '' },
	otherTerms: { type: String, default: '' },
	total: { type: Number, default: 0 },
	/** Closed by hand (with a reason); otherwise open until every line is billed. */
	closed: { type: Boolean, default: false },
	closedAt: { type: Date, default: null },
	closedBy: actor,
	closeReason: { type: String, default: '' },
	/** Reopened after every line was billed in full: it stays open (and takes more bills) until closed by hand. */
	reopened: { type: Boolean, default: false },
	reopenedAt: { type: Date, default: null },
	reopenedBy: actor,
	/** 'register': brought in from the Excel register; 'app': made here. */
	source: { type: String, enum: ['register', 'app'], default: 'app' },
	/** Set once anything is done to it here, so a later register import leaves it alone. */
	touched: { type: Boolean, default: false },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_pos' });
poSchema.index({ plant: 1, fy: 1, seq: -1 });
poSchema.index({ supplierId: 1, date: -1 });
poSchema.index({ 'lines.assetId': 1 });

// ── bills ───────────────────────────────────────────────────────────────

/** Where a bill line goes: a PO line, or a machine (Manu: bills only for machines in the tool). */
const billMapSchema = new Schema({
	kind: { type: String, enum: ['po', 'machine', ''], default: '' },
	poNo: { type: String, default: '' },
	poLine: { type: Number, default: null },
	/** The machine: the PO line's, or chosen for a PO line that has none, or the direct one. */
	assetId: { type: String, default: '' },
	machineName: { type: String, default: '' },
	/** ai: applied by the matching (95+ and checks agreed); admin: chosen or confirmed on the review page. */
	by: { type: String, enum: ['ai', 'admin', ''], default: '' },
	confidence: { type: Number, default: null },
	reason: { type: String, default: '' },
}, { _id: false });

const billLineSchema = new Schema({
	lineNo: { type: Number, required: true },
	description: { type: String, required: true },
	hsn: { type: String, default: '' },
	qty: { type: Number, default: 0 },
	unit: { type: String, default: '' },
	rate: { type: Number, default: 0 },
	/** The supplier's discount on this line, %; amount is after it. */
	discPct: { type: Number, default: 0 },
	amount: { type: Number, default: 0 },
	gstRate: { type: Number, default: null },
	machineHint: { type: String, default: '' },
	map: { type: billMapSchema, default: () => ({}) },
	/** The model's answer when it was not applied (below 95, or a check failed), for the admin to accept or not. */
	suggested: { type: billMapSchema, default: null },
	flags: { type: [String], default: [] },
}, { _id: false });

export const billSchema = new Schema({
	billId: { type: String, required: true, unique: true },
	plant: { type: String, enum: PLANT_CODES, required: true },
	/** reading → review → submitted (or cancelled); failed when the reading did not work; discarded. */
	status: { type: String, enum: ['reading', 'review', 'failed', 'submitted', 'cancelled', 'discarded'], default: 'reading' },
	error: { type: String, default: '' },
	files: { type: [new Schema({ key: String, name: String, type: { type: String }, size: Number }, { _id: false })], default: [] },
	supplierId: { type: String, default: '' },
	/** As read from the bill (and corrected), for adding a new supplier from it. */
	supplier: { name: String, gstin: String, address: String, city: String, state: String, pin: String },
	supplierMatch: { type: String, default: '' },
	buyerGstin: { type: String, default: '' },
	billNo: { type: String, default: '' },
	billKey: { type: String, default: '' },
	billDate: { type: String, default: '' },
	currency: { type: String, default: 'INR' },
	poRefs: { type: [String], default: [] },
	lines: { type: [billLineSchema], default: [] },
	discount: { type: Number, default: 0 },
	packing: { type: Number, default: 0 },
	freight: { type: Number, default: 0 },
	otherCharges: { type: Number, default: 0 },
	cgst: { type: Number, default: 0 },
	sgst: { type: Number, default: 0 },
	igst: { type: Number, default: 0 },
	roundOff: { type: Number, default: 0 },
	total: { type: Number, default: 0 },
	aiNotes: { type: String, default: '' },
	/** What the model returned, kept as it was, for checking later. */
	read: { type: Schema.Types.Mixed, default: null },
	model: { type: String, default: '' },
	readAt: { type: Date, default: null },
	submittedAt: { type: Date, default: null },
	submittedBy: actor,
	/** Goods receipts made when it was submitted: its stock PO lines, into stock. */
	grnNos: { type: [String], default: [] },
	cancelledAt: { type: Date, default: null },
	cancelledBy: actor,
	cancelReason: { type: String, default: '' },
	createdBy: actor,
	updatedBy: actor,
}, { timestamps: true, collection: 'mt_bills' });
billSchema.index({ status: 1, createdAt: -1 });
billSchema.index({ supplierId: 1, billKey: 1 });
billSchema.index({ 'lines.map.poNo': 1 });
billSchema.index({ 'lines.map.assetId': 1 });

// ── stock ───────────────────────────────────────────────────────────────

/**
 * One movement of a part in a plant's store. qty is signed: opening and in
 * add, out takes away, adjust either way. A part's balance is the sum of its
 * moves not cancelled.
 */
const stockMoveSchema = new Schema({
	plant: { type: String, enum: PLANT_CODES, required: true },
	itemCode: { type: String, required: true },
	itemName: { type: String, default: '' },
	unit: { type: String, default: '' },
	date: { type: String, required: true },
	kind: { type: String, enum: ['opening', 'in', 'out', 'adjust'], required: true },
	qty: { type: Number, required: true },
	/** in: the goods receipt and PO line it came on. */
	grnNo: { type: String, default: '' },
	poNo: { type: String, default: '' },
	poLine: { type: Number, default: null },
	supplierName: { type: String, default: '' },
	rate: { type: Number, default: null },
	/** out: the ticket and machine it was used on (a ticket is optional: Manu, 3 Dec 2026), and who took it. */
	ticketNo: { type: String, default: '' },
	assetId: { type: String, default: '' },
	machineName: { type: String, default: '' },
	issuedTo: { type: String, default: '' },
	note: { type: String, default: '' },
	by: actor,
	cancelled: { type: Boolean, default: false },
	cancelledAt: { type: Date, default: null },
	cancelledBy: actor,
	cancelReason: { type: String, default: '' },
}, { timestamps: true, collection: 'mt_stock_moves' });
stockMoveSchema.index({ plant: 1, itemCode: 1, date: 1 });
stockMoveSchema.index({ ticketNo: 1 });
stockMoveSchema.index({ grnNo: 1 });

/** A goods receipt: what arrived against a stock PO, line by line. */
const grnSchema = new Schema({
	grnNo: { type: String, required: true, unique: true },
	plant: { type: String, enum: PLANT_CODES, required: true },
	date: { type: String, required: true },
	poNo: { type: String, required: true },
	supplierName: { type: String, default: '' },
	challanNo: { type: String, default: '' },
	note: { type: String, default: '' },
	/** Made by submitting this bill (a bill means the goods came: Manu, 3 Dec 2026). */
	billId: { type: String, default: '' },
	lines: { type: [new Schema({ poLine: Number, itemCode: String, itemName: String, qty: Number, unit: String }, { _id: false })], default: [] },
	by: actor,
	cancelled: { type: Boolean, default: false },
	cancelledAt: { type: Date, default: null },
	cancelledBy: actor,
	cancelReason: { type: String, default: '' },
}, { timestamps: true, collection: 'mt_grns' });
grnSchema.index({ poNo: 1 });

export let Machine = null;
export let Ticket = null;
export let WaOutbox = null;
export let Department = null;
export let MachineType = null;
export let User = null;
export let Counter = null;
export let Audit = null;
export let Supplier = null;
export let Item = null;
export let PurchaseOrder = null;
export let Bill = null;
export let StockMove = null;
export let Grn = null;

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
		Supplier = connection.model('MtSupplier', supplierSchema);
		Item = connection.model('MtItem', itemSchema);
		PurchaseOrder = connection.model('MtPurchaseOrder', poSchema);
		Bill = connection.model('MtBill', billSchema);
		StockMove = connection.model('MtStockMove', stockMoveSchema);
		Grn = connection.model('MtGrn', grnSchema);
		await Promise.all([Machine, Department, MachineType, User, Counter, Audit, Ticket, WaOutbox, Supplier, Item, PurchaseOrder, Bill, StockMove, Grn].map((m) => m.init()));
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

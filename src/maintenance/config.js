/**
 * CDC Maintenance Module configuration and fixed lists.
 *
 * Read env at call time rather than at import, because server.js loads .env
 * after its imports have been evaluated.
 *
 *   MONGODB_URI_MAINTENANCE   Mongo connection for the module. Falls back to
 *                             MONGODB_URI, so it can share the main cluster.
 *   MAINT_DB_NAME             Database name on that connection (default
 *                             "cdc-maintenance"). Point local testing at a
 *                             throwaway name such as "cdc-maintenance-dev".
 *   MAINT_SESSION_DAYS        How long a sign-in lasts (default 30). Operators
 *                             raise tickets from a phone at the machine, so a
 *                             daily sign-in would be the first thing they skip.
 *   MAINT_APP_URL             Where the module's screens are served. The QR
 *                             redirect (/m/:assetId) sends phones here.
 *   MAINT_QR_BASE_URL         What a printed QR code points at (default: this
 *                             backend's own /m/ path). Once labels are printed
 *                             this URL has to keep working, so it is kept apart
 *                             from MAINT_APP_URL: the screens can move, the
 *                             printed codes cannot.
 *
 * Tokens are signed with the backend's existing JWT_SECRET.
 */

/**
 * The module's plants. Panchla runs on the Kolkata ERP database (KOL), which
 * also holds the Tangra machines; Tangra (Manu, 15 Dec 2026) reads it too;
 * Ahmedabad is AHM.
 */
export const PLANTS = {
	PAN: { code: 'PAN', name: 'Panchla', erpSite: 'KOL' },
	AHM: { code: 'AHM', name: 'Ahmedabad', erpSite: 'AHM' },
	TAN: { code: 'TAN', name: 'Tangra', erpSite: 'KOL' },
};
export const PLANT_CODES = Object.keys(PLANTS);
/** "PAN|AHM|TAN", for the patterns of IDs that start with the plant. */
export const PLANT_RE = PLANT_CODES.join('|');

/**
 * Roles, as in the plan's "People and roles" table. `allPlants` roles see both
 * plants whatever plants their user record lists.
 */
export const ROLES = {
	admin: { label: 'Admin', allPlants: true },
	management: { label: 'Management', allPlants: true },
	coordinator: { label: 'Coordinator', allPlants: true },
	plant_head: { label: 'Plant head', allPlants: false },
	engineer: { label: 'Maintenance engineer', allPlants: false },
	operator: { label: 'Operator / supervisor', allPlants: false },
	stores: { label: 'Stores', allPlants: false },
	purchase: { label: 'Purchase / accounts', allPlants: true },
	/** Sees everything in their plants, changes nothing; signs in with name + PIN (Manu, 7 Dec 2026). */
	viewer: { label: 'View only', allPlants: false },
};
export const ROLE_CODES = Object.keys(ROLES);
export const VIEW_ONLY_ROLE = 'viewer';

/**
 * A view-only user has no mobile number: their sign-in name is kept in the
 * mobile field as "name:<name in lower case>", which also keeps names unique.
 */
export function nameLoginKey(name) {
	return `name:${String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

/** Who may do what in the register. */
export const CAN = {
	editMachines: ['admin', 'coordinator'],
	/** Criticality is rated by Manu (plan, Decisions): admin and management only. */
	rateCriticality: ['admin', 'management'],
	manageUsers: ['admin', 'coordinator'],
	/** Roles only an admin may hand out. */
	grantPrivileged: ['admin'],
	editDepartments: ['admin', 'coordinator'],
	/** Open a ticket from the screens (a phone call, a freehand WhatsApp message). */
	raiseTickets: ['admin', 'coordinator', 'plant_head', 'engineer'],
	/** Assign, cancel, change Breakdown ↔ Issue. */
	manageTickets: ['admin', 'coordinator', 'plant_head'],
	/** Start work, mark the machine stopped / running again, close with what was done, add a note. */
	workTickets: ['admin', 'coordinator', 'plant_head', 'engineer'],
	/** Set a machine's maintenance plan, rename or delete it from the list. */
	planMaintenance: ['admin'],
	/** Mark a planned maintenance as done (the plan's Actual date). */
	recordMaintenance: ['admin', 'coordinator', 'plant_head', 'engineer'],
	/** Correct a closed ticket's closing time (and running-again time, which sets the downtime), and any ticket's stops. */
	editTicketTimes: ['admin'],
	/** Suppliers, the parts list and purchase orders (Manu, 3 Dec 2026: admin only for now, no approval). */
	purchaseOrders: ['admin'],
	/** See POs, bills, suppliers and parts without changing them. */
	viewPurchase: ['admin', 'viewer'],
	/** See the stock register and a part's ledger. */
	viewStock: ['admin', 'management', 'coordinator', 'plant_head', 'engineer', 'stores', 'viewer'],
	/** Issue a part from stock against a ticket (and undo it): the people who work tickets, and stores. */
	issueStock: ['admin', 'coordinator', 'plant_head', 'engineer', 'stores'],
	/** Receive goods against a PO, opening stock, adjustments (admin only for now, like purchase). */
	manageStock: ['admin'],
	/** Reports such as downtime by criticality (Manu, 7 Dec 2026). */
	viewReports: ['admin', 'management', 'coordinator', 'plant_head', 'viewer'],
};
export const PRIVILEGED_ROLES = ['admin', 'management'];

export function can(role, action) {
	return (CAN[action] || []).includes(role);
}

/** Machine status values from the plan. Only Running and Idle are set by hand. */
export const STATUSES = ['Running', 'Running with issue', 'Down', 'Stopped for repair', 'Under planned maintenance', 'Stopped for maintenance', 'Idle'];
export const MANUAL_STATUSES = ['Running', 'Idle'];

export const CRITICALITY = ['A', 'B', 'C'];

/** Broad kind, so utilities and support equipment can be filtered apart. */
export const KINDS = ['Production', 'Utility', 'Material handling', 'Support'];

export const LANGUAGES = ['en', 'hi', 'bn', 'gu'];

export const ASSET_ID_PATTERN = new RegExp(String.raw`^(${PLANT_RE})-[A-Z]{2,4}-\d{3,4}$`);

/**
 * Chosen in place of a machine on a PO line or a bill line bought for no one
 * machine (Manu, 7 Dec 2026): tools, general consumables, plant-wide work.
 */
export const GENERAL_ASSET = 'GENERAL';
export const GENERAL_NAME = 'General (not for one machine)';

export function mongoUri() {
	return process.env.MONGODB_URI_MAINTENANCE || process.env.MONGODB_URI || '';
}

export function dbName() {
	return (process.env.MAINT_DB_NAME || 'cdc-maintenance').trim();
}

export function sessionDays() {
	const d = Number(process.env.MAINT_SESSION_DAYS);
	return Number.isFinite(d) && d > 0 ? d : 30;
}

export function appUrl() {
	return (process.env.MAINT_APP_URL || 'http://localhost:5190').replace(/\/+$/, '');
}

/** Base URL a printed QR points at; the asset ID is appended. */
export function qrBaseUrl() {
	return (process.env.MAINT_QR_BASE_URL || 'https://cdcapi.onrender.com/m').replace(/\/+$/, '');
}

/**
 * Tickets. A Breakdown means the machine has stopped and runs the downtime
 * clock; an Issue means it still runs (when it is stopped to do the work, the
 * ticket records that stop: services/stops.js). Open, Assigned and In progress are the
 * open states.
 */
export const TICKET_TYPES = ['Breakdown', 'Issue', 'Planned maintenance'];
/**
 * A planned maintenance ticket (Manu, 3 Dec 2026): raised like any other (QR
 * form too), for one of the machine's planned dates; the machine is "Under
 * planned maintenance" while it is open, and closing it fills that date's
 * Actual date on the plan. Assigning it is optional.
 */
export const PM_TICKET = 'Planned maintenance';
export const TICKET_STATUSES = ['Open', 'Assigned', 'In progress', 'Closed', 'Cancelled'];
export const OPEN_TICKET_STATUSES = ['Open', 'Assigned', 'In progress'];

/**
 * When a ticket should be done, chosen by admin / coordinator / plant head
 * when they assign it. `days` counts from the day it is assigned, to the end
 * of that day (India time); "More than 7 days" has no due date.
 */
export const TICKET_TARGETS = [
	{ code: 'same-day', label: 'Same day', days: 0 },
	{ code: '3-days', label: 'Within 3 days', days: 3 },
	{ code: '7-days', label: 'Within 7 days', days: 7 },
	{ code: 'over-7-days', label: 'More than 7 days', days: null },
	/** A date picked on a calendar (Manu, 7 Dec 2026): due by the end of that day. */
	{ code: 'date', label: 'Specific date', days: null },
];
export const TICKET_TARGET_CODES = TICKET_TARGETS.map((x) => x.code);

/** The CDC Maintenance WhatsApp group, read through the WhatsApp monitor. */
/** CDC Maintenance (Panchla) and CDC maintenance Ahmedabad (Manu, 2 Dec 2026). */
const DEFAULT_WA_GROUPS = 'PAN=919830312721-1551352436@g.us;AHM=120363407187142375@g.us';

/**
 * WhatsApp groups that new and closed tickets are posted to, as group id → plant.
 * MAINT_WA_GROUPS="PAN=<group id>;AHM=<group id>". A plant can have several
 * groups; a group belongs to one plant.
 */
/** A plant with no group of its own posts to another plant's (Manu, 15 Dec 2026: Tangra → Panchla's group). */
export const WA_GROUP_FROM = { TAN: 'PAN' };

export function waGroups() {
	const raw = process.env.MAINT_WA_GROUPS ?? DEFAULT_WA_GROUPS;
	const out = new Map();
	for (const part of raw.split(/[;,\s]+/)) {
		const m = new RegExp(String.raw`^(${PLANT_RE})=(.+@g\.us)$`, 'i').exec(part.trim());
		if (m) out.set(m[2], m[1].toUpperCase());
	}
	return out;
}

/**
 * Whether this server sends the module's WhatsApp messages. MAINT_WA_SEND=off
 * keeps them in the outbox unsent: for a laptop working on a copy of the data.
 */
export function waSendEnabled() {
	return !/^(off|false|0|no)$/i.test(String(process.env.MAINT_WA_SEND || '').trim());
}

/**
 * The Maytapi phone the module sends from (MAINT_MAYTAPI_PHONE_ID, on the same
 * Maytapi product as the WhatsApp monitor). '' sends from the monitor's phone.
 */
export function waPhoneId() {
	return String(process.env.MAINT_MAYTAPI_PHONE_ID || '').trim();
}

/** PIN tries before the account is locked, and for how long. */
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MINUTES = 15;

/**
 * Purchase order types (Manu, 3 Dec 2026; Electrical and Electronics are one
 * type, Electronics). `stock` says whether its lines are parts kept in stock
 * (picked from the parts list, counted opening / in / out / closing once
 * received): 'always' (Spare Part, Electronics), 'optional' (Chemical,
 * General Goods: an "Add to stock" tick on the PO, off by default) or ''.
 */
export const PO_TYPES = [
	{ code: 'Machine', stock: '' },
	{ code: 'Spare Part', stock: 'always' },
	{ code: 'Repairing Charge', stock: '' },
	{ code: 'Electronics', stock: 'always' },
	{ code: 'Courier & Freight Charge', stock: '' },
	{ code: 'Chemical', stock: 'optional' },
	{ code: 'Piping & Fittings', stock: '' },
	{ code: 'General Goods', stock: 'optional' },
	{ code: 'Engineer Service Charge', stock: '' },
	{ code: 'Misc. Expenses', stock: '' },
];
export const PO_TYPE_CODES = PO_TYPES.map((t) => t.code);
/** Whether a PO of this type (with its "Add to stock" tick) puts its lines in stock. */
export function poTypeKeepsStock(type, addToStock = false) {
	const stock = PO_TYPES.find((t) => t.code === type)?.stock;
	return stock === 'always' || (stock === 'optional' && Boolean(addToStock));
}

/** POs are in rupees, or in US dollars for a supplier abroad (no GST): the register's PO Format USD. */
export const PO_CURRENCIES = ['INR', 'USD'];

/** The company as printed at the top of every PO (from PO/CDC-K/298/26-27). */
export const PO_COMPANY = {
	name: 'CDC Printers Private Limited',
	signName: 'CDC Printers Pvt. Ltd.',
};

/**
 * Per plant: the PO number series (PO/CDC-K/298/26-27), the header lines and
 * GSTIN, the state (CGST + SGST for a supplier in it, IGST otherwise) and the
 * bill-to / ship-to addresses to choose from (the register's Bill-Ship sheet).
 */
export const PO_PLANTS = {
	PAN: {
		series: 'CDC-K',
		ready: true,
		header: [
			'Regd Off - Tangra Industrial Estate - II ,45, Radhanath Chowdhury Road, Kolkata - 700015, India',
			'Unit II - Village - Kulai, P.O.: Bikihakola, P.S.: Panchla, Dist : Howrah, PIN : 711322, India',
		],
		gstin: '19AABCC2946B1ZZ',
		state: 'West Bengal',
		stateCode: '19',
		addresses: [
			{
				code: 'TANGRA',
				text: 'TANGRA UNIT : CDC Printers Pvt. Ltd. Plot No. 5,6,16,17, Tangra Industrial Estate - II 45,Radhanath Chowdhury Road, Kolkata - 700015',
				mapLabel: 'Live Location-Tangra Unit',
				mapUrl: 'https://maps.app.goo.gl/tSyjBf67i6ZnjwEDA',
			},
			{
				code: 'PANCHLA',
				text: 'PANCHLA UNIT : CDC Printers Pvt. Ltd. M.J.Industrial Park , NH-6 Bombay Road, P.O.-Bikihakola , P.S.-Panchla , Dist.-Howrah-711322',
				mapLabel: 'Live Location-Panchla Unit',
				mapUrl: 'https://maps.app.goo.gl/B4nxkpEH6da73CDy8',
			},
			{ code: 'WTS', text: 'WTS -11,ATMOSPHERE BUILDING KOLKATA - 700105', mapLabel: '', mapUrl: '' },
		],
		billTo: 'TANGRA',
		shipTo: 'PANCHLA',
	},
	/** From the Ahmedabad ERP's CompanyMaster / DeliveryAddresses (3 Dec 2026). */
	AHM: {
		series: 'CDC-A',
		ready: true,
		header: [
			'Regd Off - Tangra Industrial Estate - II ,45, Radhanath Chowdhury Road, Kolkata - 700015, India',
			'Unit - Super Industrial Park, Plot No. : 46, 47, 52, 53, Village : Dhanvada, Taluka : Bavla, Ahmedabad - 382220, India',
		],
		gstin: '24AABCC2946B1Z8',
		state: 'Gujarat',
		stateCode: '24',
		addresses: [
			{
				code: 'AHMEDABAD',
				text: 'AHMEDABAD UNIT : CDC Printers Pvt. Ltd. Super Industrial Park, Plot No. : 46, 47, 52, 53, Village : Dhanvada, Taluka : Bavla, Ahmedabad - 382220, Gujarat',
				mapLabel: '',
				mapUrl: '',
			},
		],
		billTo: 'AHMEDABAD',
		shipTo: 'AHMEDABAD',
	},
};

/**
 * Tangra's POs run in Panchla's series and numbering (Manu, 15 Dec 2026):
 * same company GSTIN and addresses, delivered to Tangra by default.
 */
PO_PLANTS.TAN = {
	...PO_PLANTS.PAN,
	seriesOf: 'PAN',
	header: [
		PO_PLANTS.PAN.header[0],
		'Unit - Plot No. 5, 6, 16, 17, Tangra Industrial Estate - II, 45, Radhanath Chowdhury Road, Kolkata - 700015, India',
	],
	billTo: 'TANGRA',
	shipTo: 'TANGRA',
};

/** The plant whose PO numbers a plant uses (its own, or the one it shares). */
export const poSeriesPlant = (plant) => PO_PLANTS[plant]?.seriesOf || plant;

/**
 * The plants whose POs and machines a plant's bill can go to, its own first:
 * plants sharing a PO series buy together, so a Panchla bill can bill a Tangra
 * PO and the other way round (Manu, 1 Jan 2027). Ahmedabad stays on its own.
 */
export const billPlants = (plant) => [plant, ...PLANT_CODES.filter((p) => p !== plant && poSeriesPlant(p) === poSeriesPlant(plant))];

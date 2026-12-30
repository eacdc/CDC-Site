/**
 * Request validation for the Maintenance Module. Every query string and body
 * passes through one of these before it reaches the database.
 */

import { z } from 'zod';
import { ApiError } from './errors.js';
import { normaliseMobile, isValidMobile } from './auth.js';
import { PLANT_CODES, PLANT_RE, ROLE_CODES, CRITICALITY, KINDS, LANGUAGES, MANUAL_STATUSES, ASSET_ID_PATTERN, TICKET_TYPES, TICKET_TARGET_CODES, PO_TYPE_CODES, PO_CURRENCIES, GENERAL_ASSET } from './config.js';
import { parsePoNo } from './services/po-money.js';
import { isYmd, monthsBetween } from './services/pm-dates.js';

const text = (max = 200) => z.string().trim().max(max);
const optText = (max = 200) => text(max).optional();

const contact = z.object({
	name: optText(),
	contactPerson: optText(),
	phone: optText(40),
	email: optText(120),
}).partial();

const isoDateOrBlank = z.union([z.literal(''), z.iso.date()]);

const machineFields = {
	departmentCode: text(8).toUpperCase().min(2, 'Choose a department.'),
	name: text(120).min(1, 'Enter the machine name.'),
	machineType: optText(80),
	kind: z.enum(KINDS).optional(),
	make: optText(80),
	model: optText(80),
	serialNo: optText(80),
	yearInstalled: z.union([z.null(), z.coerce.number().int().min(1950).max(2100)]).optional(),
	location: optText(120),
	erpMachineId: z.union([z.null(), z.coerce.number().int().positive()]).optional(),
	criticality: z.union([z.null(), z.enum(CRITICALITY)]).optional(),
	contract: z.object({
		type: z.enum(['None', 'AMC', 'Warranty']).optional(),
		vendor: optText(),
		startDate: isoDateOrBlank.optional(),
		endDate: isoDateOrBlank.optional(),
		notes: optText(500),
	}).partial().optional(),
	oem: contact.optional(),
	serviceVendor: contact.optional(),
	subAssemblies: z.array(z.object({
		code: optText(10),
		name: text(80).min(1),
	})).max(60).optional(),
	notes: optText(2000),
};

export const machineCreateBody = z.object({
	plant: z.enum(PLANT_CODES, { message: 'Choose a plant.' }),
	...machineFields,
});

export const machineUpdateBody = z.object(machineFields).partial();

export const assetIdParam = z.object({
	assetId: z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN, 'Not a machine ID.'),
});

export const machinesQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	department: optText(8),
	status: optText(40),
	criticality: z.enum([...CRITICALITY, 'none']).optional(),
	kind: z.enum(KINDS).optional(),
	search: optText(100),
	includeRetired: z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1'),
});

export const statusBody = z.object({ status: z.enum(MANUAL_STATUSES) });
export const criticalityBody = z.object({ criticality: z.union([z.null(), z.enum(CRITICALITY)]) });
export const retireBody = z.object({ reason: text(300).min(3, 'Say why the machine is retired.') });

export const loginBody = z.object({
	mobile: z.union([z.string(), z.number()]).transform(String),
	pin: z.union([z.string(), z.number()]).transform(String),
});

const pin = z.string().regex(/^\d{4}$/, 'The PIN must be 4 digits.');

export const userCreateBody = z.object({
	name: text(80).min(2, 'Enter the name.'),
	/** Not used for a view-only user (they sign in with the name). */
	mobile: z.union([z.string(), z.number()]).transform(String).default(''),
	pin,
	role: z.enum(ROLE_CODES),
	plants: z.array(z.enum(PLANT_CODES)).default([]),
	language: z.enum(LANGUAGES).default('en'),
});

export const userUpdateBody = z.object({
	name: text(80).min(2),
	mobile: z.union([z.string(), z.number()]).transform(String),
	role: z.enum(ROLE_CODES),
	plants: z.array(z.enum(PLANT_CODES)),
	language: z.enum(LANGUAGES),
	active: z.boolean(),
	pin: pin.optional(),
}).partial();

export const userIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Not a user id.') });

export const myPinBody = z.object({ currentPin: pin, newPin: pin });
export const myLanguageBody = z.object({ language: z.enum(LANGUAGES) });

export const departmentBody = z.object({
	code: z.string().trim().toUpperCase().regex(/^[A-Z]{2,4}$/, 'Code is 2–4 capital letters.'),
	name: text(60).min(2),
	erpNames: z.array(text(80)).default([]),
});

export const departmentUpdateBody = z.object({
	name: text(60).min(2),
	erpNames: z.array(text(80)),
	active: z.boolean(),
}).partial();

export const machineTypeBody = z.object({
	name: text(80).min(2),
	kind: z.enum(KINDS).default('Production'),
	parts: z.array(text(80).min(1)).max(60).default([]),
});

export const erpMachinesQuery = z.object({ plant: z.enum(PLANT_CODES) });

/** An uploaded .xlsx as base64. Preview first; apply=true sends the same file again to save. */
export const sheetBody = z.object({
	fileBase64: z.string().min(10, 'Choose a sheet to upload.').max(20_000_000, 'The sheet is too large.'),
	apply: z.boolean().default(false),
});

export const labelsQuery = z.object({
	ids: z.string().trim().min(1).transform((s) => [...new Set(s.split(',').map((x) => x.trim().toUpperCase()).filter((x) => ASSET_ID_PATTERN.test(x)))].slice(0, 500)),
});

// ── maintenance plans ──

const ymd = z.string().trim().refine(isYmd, 'Enter a date as YYYY-MM-DD.');
const ym = z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Enter a month as YYYY-MM.');

/** plan = null clears it. Months: every 1–24; days: every 1–730. */
export const pmPlanBody = z.object({
	plan: z.object({
		startDate: ymd,
		unit: z.enum(['months', 'days']),
		every: z.coerce.number().int().min(1),
	}).refine((p) => p.every <= (p.unit === 'months' ? 24 : 730), 'That is too long between maintenances.').nullable(),
});

export const pmDoneBody = z.object({
	dueDate: ymd,
	doneOn: ymd,
	note: z.string().trim().max(300).optional().default(''),
});

export const pmDueParam = z.object({ dueDate: ymd });

export const pmQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	from: ym,
	to: ym.optional(),
}).refine((q) => !q.to || q.to >= q.from, 'The last month is before the first.')
	.refine((q) => !q.to || monthsBetween(q.from, q.to).length <= 12, 'Export at most 12 months at a time.');

// ── tickets ──

const flag = z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1');

export const ticketsQuery = z.object({
	view: z.enum(['open', 'closed', 'all']).default('open'),
	plant: z.enum(PLANT_CODES).optional(),
	type: z.enum(TICKET_TYPES).optional(),
	assetId: z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN).optional(),
	mine: flag,
	overdue: flag,
	search: optText(100),
	/** Reported on or after / on or before this day (India time). */
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
});

/** The tickets on screen, in their order, for the Excel download. */
/** The POs / bills on screen, for the Excel export. */
export const posExportBody = z.object({
	poNos: z.array(z.string().trim().toUpperCase().refine((k) => parsePoNo(k), 'Not a PO number.')).min(1, 'No POs to export.').max(5000),
});
export const billsExportBody = z.object({
	billIds: z.array(z.string().trim().toUpperCase().regex(new RegExp(String.raw`^BL-(${PLANT_RE})-\d{4,}$`), 'Not a bill id.')).min(1, 'No bills to export.').max(5000),
});
export const ticketsExportBody = z.object({
	ticketNos: z.array(z.string().trim().toUpperCase().regex(new RegExp(String.raw`^TK-(${PLANT_RE})-\d{4,6}$`), 'Not a ticket number.')).min(1, 'No tickets to export.').max(5000),
});

export const ticketNoParam = z.object({
	ticketNo: z.string().trim().toUpperCase().regex(new RegExp(String.raw`^TK-(${PLANT_RE})-\d{4,6}$`), 'Not a ticket number.'),
});

export const raiseTicketBody = z.object({
	assetId: z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN, 'Choose a machine.'),
	type: z.enum(TICKET_TYPES, { message: 'Say whether the machine has stopped.' }),
	problem: text(2000).min(3, 'Write what the problem is.'),
	/** Planned maintenance: the plan date it is for (default: the earliest still to do). */
	pmDueDate: z.union([z.literal(''), z.iso.date()]).default(''),
});

/** The QR report form: no sign-in, so the person says who they are. Sent as multipart (with an optional photo). */
export const publicReportBody = z.object({
	type: z.enum(TICKET_TYPES, { message: 'Say whether the machine has stopped.' }),
	problem: text(2000).min(3, 'Write what the problem is.'),
	pmDueDate: z.union([z.literal(''), z.iso.date()]).default(''),
	name: text(60).min(2, 'Enter your name.'),
	mobile: z.string().transform((v) => normaliseMobile(v)).refine((v) => isValidMobile(v), 'Enter your 10-digit mobile number.'),
});

export const assignBody = z.object({
	/** '' only on a Planned maintenance ticket: just when it is to be done, nobody assigned. */
	userId: z.union([z.literal(''), z.string().regex(/^[a-f0-9]{24}$/i, 'Choose who to assign it to.')]).default(''),
	target: z.enum(TICKET_TARGET_CODES, { message: 'Choose when it should be done.' }),
	/** With target "date": the day it is to be done by. */
	targetDate: z.iso.date({ message: 'Pick the date it should be done by.' }).optional(),
	/** Why the date is moved later; needed when it is. */
	reason: optText(300),
}).refine((b) => b.target !== 'date' || b.targetDate, { message: 'Pick the date it should be done by.', path: ['targetDate'] });
export const closeBody = z.object({
	note: optText(2000).default(''),
	/** When the machine ran again: a Breakdown, or a stop still running. */
	runningAt: z.iso.datetime({ offset: true }).optional(),
	/** The machine was stopped for this work, and nobody marked it at the time. */
	stopped: z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }).optional(),
});
/** The machine stopped for the work, or ran again (default now). */
export const stopTimeBody = z.object({ at: z.iso.datetime({ offset: true }).optional() });
/** An admin correcting a ticket's stops: the whole list. */
export const stopsBody = z.object({
	stops: z.array(z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }).nullable() })).max(50),
});
/** An admin correcting when a closed ticket was closed (and, for a Breakdown, ran again). */
export const closeTimeBody = z.object({
	closedAt: z.iso.datetime({ offset: true }),
	runningAt: z.iso.datetime({ offset: true }).optional(),
});
export const cancelBody = z.object({ reason: text(300).min(3, 'Say why the ticket is cancelled.') });
export const noteBody = z.object({ text: text(2000).min(1, 'Write the note.') });
export const ticketTypeBody = z.object({ type: z.enum(TICKET_TYPES) });
export const assigneesQuery = z.object({ plant: z.enum(PLANT_CODES) });

// ── purchase orders ─────────────────────────────────────────────────────

const money = (max = 1e10) => z.coerce.number().min(0, 'Amounts cannot be negative.').max(max);

export const supplierBody = z.object({
	name: text(160).min(2, 'Enter the supplier name.'),
	address1: optText(160).default(''),
	address2: optText(160).default(''),
	address3: optText(160).default(''),
	city: optText(80).default(''),
	state: optText(60).default(''),
	pin: optText(12).default(''),
	gstin: z.union([z.literal(''), z.string().trim().toUpperCase().regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'A GSTIN has 15 letters and digits, starting with the state code.')]).default(''),
	active: z.boolean().optional(),
});
export const supplierIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Not a supplier id.') });

/** A PO number in a URL, with its slashes as underscores: PO_CDC-K_298_26-27. */
export const poKeyParam = z.object({
	key: z.string().trim().toUpperCase().transform((k) => k.replace(/_/g, '/')).refine((k) => parsePoNo(k), 'Not a PO number.'),
});

export const poListQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	status: z.enum(['pending', 'Open', 'Part billed', 'Closed']).optional(),
	supplierId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
	assetId: z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN).optional(),
	type: z.enum(PO_TYPE_CODES).optional(),
	search: optText(80),
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
});

/** A machine, General (for no one machine), or '' (none chosen). */
const machineOrGeneral = z.string().trim().toUpperCase().refine((v) => v === '' || v === GENERAL_ASSET || ASSET_ID_PATTERN.test(v), 'Not a machine ID.');

const poLine = z.object({
	itemCode: optText(20).default(''),
	description: text(600).min(1, 'Every line needs a description.'),
	assetId: machineOrGeneral.default(''),
	qty: z.coerce.number().positive('Every line needs a quantity.').max(1e8),
	unit: text(20).min(1, 'Every line needs a unit (Nos, Pcs, Kg…).'),
	rate: money(1e9),
	/** This line's discount, %. */
	discPct: z.coerce.number().min(0, 'A discount is 0 to 100%.').max(100, 'A discount is 0 to 100%.').default(0),
});

const poFields = z.object({
	plant: z.enum(PLANT_CODES, { message: 'Choose a plant.' }),
	date: z.iso.date({ message: 'Enter the PO date.' }),
	type: z.enum(PO_TYPE_CODES, { message: 'Choose the PO type.' }),
	addToStock: z.boolean().default(false),
	currency: z.enum(PO_CURRENCIES).default('INR'),
	supplierId: z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a supplier from the list.'),
	billTo: text(20).min(1, 'Choose the bill-to address.'),
	shipTo: text(20).min(1, 'Choose the ship-to address.'),
	lines: z.array(poLine).min(1, 'Add at least one line.').max(80, 'At most 80 lines on one PO.'),
	discount: money().default(0),
	packing: money().default(0),
	freight: money().default(0),
	gstRate: z.coerce.number().refine((n) => [0, 5, 12, 18, 28].includes(n), 'GST is 0, 5, 12, 18 or 28%.').default(18),
	paymentTerms: optText(300).default(''),
	deliveryTerms: optText(300).default(''),
	otherTerms: optText(1500).default(''),
});
export const poBody = poFields.refine((b) => b.date <= new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), { message: 'The PO date is in the future.', path: ['date'] });

export const poUpdateBody = poFields.omit({ plant: true, date: true });
export const closePoBody = z.object({ reason: text(300).min(3, 'Say why the PO is closed.') });

// ── bills ───────────────────────────────────────────────────────────────

export const billIdParam = z.object({ id: z.string().trim().toUpperCase().regex(new RegExp(String.raw`^BL-(${PLANT_RE})-\d{4,}$`), 'Not a bill id.') });
export const billUploadBody = z.object({ plant: z.enum(PLANT_CODES, { message: 'Choose the plant the bill is for.' }) });
export const billsQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	poNo: z.string().trim().toUpperCase().refine((k) => parsePoNo(k), 'Not a PO number.').optional(),
	assetId: z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN).optional(),
});
const amount = z.coerce.number().min(-1e10).max(1e10);
const billMap = z.union([
	z.null(),
	z.object({ kind: z.literal('po'), poNo: z.string().trim().toUpperCase(), poLine: z.coerce.number().int().positive(), assetId: machineOrGeneral.default('') }),
	z.object({ kind: z.literal('machine'), assetId: machineOrGeneral.refine((v) => v !== '', 'Choose a machine or General.') }),
]);
export const billSaveBody = z.object({
	supplierId: z.union([z.literal(''), z.string().regex(/^[a-f0-9]{24}$/i)]).optional(),
	billNo: optText(60),
	billDate: z.union([z.literal(''), z.iso.date()]).optional(),
	currency: z.enum(PO_CURRENCIES).optional(),
	discount: amount.optional(), packing: amount.optional(), freight: amount.optional(), otherCharges: amount.optional(),
	cgst: amount.optional(), sgst: amount.optional(), igst: amount.optional(), roundOff: amount.optional(), total: amount.optional(),
	lines: z.array(z.object({
		lineNo: z.coerce.number().int().positive().optional(),
		description: text(800).min(1, 'Every line needs a description.'),
		hsn: optText(20),
		qty: z.coerce.number().min(0).max(1e8),
		unit: optText(20),
		rate: amount,
		discPct: z.coerce.number().min(0, 'A discount is 0 to 100%.').max(100, 'A discount is 0 to 100%.').default(0),
		amount: amount.optional(),
		gstRate: z.union([z.null(), z.coerce.number().min(0).max(100)]).optional(),
		map: billMap.default(null),
	})).max(200).optional(),
});
export const cancelBillBody = z.object({ reason: text(300).min(3, 'Say why the bill is cancelled.') });

// ── stock ───────────────────────────────────────────────────────────────

const itemCode = z.string().trim().toUpperCase().regex(/^IT-\d{4,}$/, 'Not a part code.');
const stockQty = z.coerce.number().positive('Enter a quantity above zero.').max(1e8);
const reason = (what) => text(300).min(3, `Say why ${what}.`);
export const itemCodeParam = z.object({ code: itemCode });
export const stockQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
	all: z.enum(['1', 'true']).optional(),
}).refine((q) => (!q.from && !q.to) || (q.from && q.to && q.from <= q.to), { message: 'Give both from and to, from first.' });
export const plantQuery = z.object({ plant: z.enum(PLANT_CODES, { message: 'Choose a plant.' }) });
export const receivableQuery = z.object({
	plant: z.enum(PLANT_CODES).optional(),
	poNo: z.string().trim().toUpperCase().refine((k) => parsePoNo(k), 'Not a PO number.').optional(),
});
export const receiveBody = z.object({
	poNo: z.string().trim().toUpperCase().refine((k) => parsePoNo(k), 'Not a PO number.'),
	date: z.iso.date({ message: 'Enter the date the goods came.' }),
	challanNo: optText(60).default(''),
	note: optText(300).default(''),
	lines: z.array(z.object({ poLine: z.coerce.number().int().positive(), qty: z.coerce.number().min(0).max(1e8) })).min(1).max(80),
});
export const grnNoParam = z.object({ grnNo: z.string().trim().toUpperCase().regex(new RegExp(String.raw`^GR-(${PLANT_RE})-\d{4,}$`), 'Not a goods receipt number.') });
export const issueBody = z.object({
	/** Optional: without a ticket, the plant is needed, and a machine or a note. */
	ticketNo: z.union([z.literal(''), z.string().trim().toUpperCase().regex(/^TK-[A-Z]+-\d+$/, 'Not a ticket number.')]).default(''),
	plant: z.enum(PLANT_CODES).optional(),
	assetId: z.union([z.literal(''), z.string().trim().toUpperCase().regex(ASSET_ID_PATTERN, 'Not a machine ID.')]).default(''),
	issuedTo: optText(120).default(''),
	itemCode,
	qty: stockQty,
	date: z.iso.date().optional(),
	note: optText(300).default(''),
});
export const openingBody = z.object({
	plant: z.enum(PLANT_CODES, { message: 'Choose a plant.' }),
	date: z.iso.date({ message: 'Enter the count date.' }),
	lines: z.array(z.object({
		itemCode: itemCode.optional(),
		name: optText(200),
		unit: optText(20),
		qty: stockQty,
		note: optText(200),
	}).refine((l) => l.itemCode || l.name, { message: 'Every line needs a part.' })).min(1, 'Add at least one part.').max(500),
});
export const adjustBody = z.object({
	plant: z.enum(PLANT_CODES),
	itemCode,
	qty: z.coerce.number().refine((n) => n !== 0, 'Enter + or − quantity.').refine((n) => Math.abs(n) <= 1e8),
	date: z.iso.date().optional(),
	reason: reason('the stock is corrected'),
});
export const moveIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Not a stock entry.') });
export const openingImportBody = z.object({
	plant: z.enum(PLANT_CODES, { message: 'Choose a plant.' }),
	date: z.iso.date({ message: 'Enter the count date.' }),
	fileBase64: z.string().min(10, 'Choose the filled count sheet.').max(20_000_000, 'The sheet is too large.'),
	apply: z.boolean().default(false),
});
export const undoBody = z.object({ reason: reason('it is undone') });

export function parse(schema, value) {
	const result = schema.safeParse(value ?? {});
	if (!result.success) {
		const first = result.error.issues[0];
		const where = first?.path?.length ? ` (${first.path.join('.')})` : '';
		throw new ApiError(400, 'VALIDATION_FAILED', `${first?.message || 'Invalid request.'}${where}`, {
			issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
		});
	}
	return result.data;
}

/**
 * The register as an Excel sheet, for loading and rating machines in bulk.
 *
 * Download: every register machine (with its asset ID) plus every ERP machine
 * not yet in the register (without one), with the department and machine type
 * filled in as a first guess. Old Tangra rows and ERP process buckets
 * ("Outsource") come with Load = N.
 *
 * Upload: a row WITH an asset ID updates that machine; a blank cell leaves the
 * field as it is. A row WITHOUT an asset ID and with Load = Y creates a
 * machine, which gets its ID on apply. Upload first previews (nothing is
 * saved); apply re-reads the same file and saves, and is refused while any row
 * has an error.
 */

import XLSX from 'xlsx';
import { ready, Machine, Department, MachineType } from '../db.js';
import { ApiError } from '../errors.js';
import { PLANTS, PLANT_CODES, KINDS, can } from '../config.js';
import { machineCreateBody, machineUpdateBody } from '../schemas.js';
import { erpMachines } from './erp.js';
import { createMachine, updateMachine, diffMachine, formatAssetId, seqKey } from './machines.js';
import { reserveSeq } from '../db.js';
import { guessMachineType } from '../seed.js';

export const COLUMNS = [
	{ key: 'load', header: 'Load (Y/N)', width: 9 },
	{ key: 'assetId', header: 'Asset ID', width: 13 },
	{ key: 'plant', header: 'Plant (PAN/AHM/TAN)', width: 9 },
	{ key: 'departmentCode', header: 'Department code', width: 11 },
	{ key: 'name', header: 'Machine name', width: 30 },
	{ key: 'machineType', header: 'Machine type', width: 28 },
	{ key: 'kind', header: 'Kind', width: 16 },
	{ key: 'criticality', header: 'Criticality (A/B/C)', width: 10 },
	{ key: 'make', header: 'Make', width: 16 },
	{ key: 'model', header: 'Model', width: 16 },
	{ key: 'serialNo', header: 'Serial no', width: 16 },
	{ key: 'yearInstalled', header: 'Year installed', width: 10 },
	{ key: 'location', header: 'Location', width: 16 },
	{ key: 'erpMachineId', header: 'ERP machine ID', width: 10 },
	{ key: 'erpMachineName', header: 'ERP machine name (reference only)', width: 28, info: true },
	{ key: 'lastProduction', header: 'Last production in ERP (reference only)', width: 14, info: true },
	{ key: 'contractType', header: 'AMC / Warranty / None', width: 12 },
	{ key: 'contractVendor', header: 'Contract vendor', width: 20 },
	{ key: 'contractStart', header: 'Contract start (YYYY-MM-DD)', width: 14 },
	{ key: 'contractEnd', header: 'Contract end (YYYY-MM-DD)', width: 14 },
	{ key: 'oemName', header: 'OEM', width: 18 },
	{ key: 'oemContact', header: 'OEM contact person', width: 18 },
	{ key: 'oemPhone', header: 'OEM phone', width: 14 },
	{ key: 'serviceName', header: 'Service vendor', width: 18 },
	{ key: 'serviceContact', header: 'Service contact person', width: 18 },
	{ key: 'servicePhone', header: 'Service phone', width: 14 },
	{ key: 'notes', header: 'Notes', width: 30 },
];

const HEADER_TO_KEY = new Map(COLUMNS.map((c) => [c.header.toLowerCase(), c.key]));
// Sheets downloaded before Tangra was added (15 Dec 2026).
HEADER_TO_KEY.set('plant (pan/ahm)', 'plant');

function machineToRow(m) {
	return {
		load: 'Y',
		assetId: m.assetId,
		plant: m.plant,
		departmentCode: m.departmentCode,
		name: m.name,
		machineType: m.machineType || '',
		kind: m.kind || '',
		criticality: m.criticality || '',
		make: m.make || '',
		model: m.model || '',
		serialNo: m.serialNo || '',
		yearInstalled: m.yearInstalled ?? '',
		location: m.location || '',
		erpMachineId: m.erpMachineId ?? '',
		erpMachineName: m.erpMachineName || '',
		lastProduction: '',
		contractType: m.contract?.type || 'None',
		contractVendor: m.contract?.vendor || '',
		contractStart: m.contract?.startDate || '',
		contractEnd: m.contract?.endDate || '',
		oemName: m.oem?.name || '',
		oemContact: m.oem?.contactPerson || '',
		oemPhone: m.oem?.phone || '',
		serviceName: m.serviceVendor?.name || '',
		serviceContact: m.serviceVendor?.contactPerson || '',
		servicePhone: m.serviceVendor?.phone || '',
		notes: m.notes || '',
	};
}

/** Department code for an ERP department name, from the departments' erpNames. */
export function departmentForErp(departments, erpDepartment) {
	const name = String(erpDepartment || '').trim().toUpperCase();
	const d = departments.find((x) => (x.erpNames || []).some((n) => n.toUpperCase() === name));
	return d?.code || '';
}

export function erpToRow(plant, erp, departments) {
	// Tangra's own machines are the Kolkata ERP rows named Tangra.
	const old = plant !== 'TAN' && erp.category === 'old-site';
	const bucket = erp.category === 'not-a-machine';
	return {
		load: old || bucket ? 'N' : 'Y',
		assetId: '',
		plant,
		departmentCode: departmentForErp(departments, erp.department),
		name: erp.name,
		machineType: guessMachineType({ name: erp.name, erpType: erp.erpType, department: erp.department }),
		kind: 'Production',
		criticality: '',
		make: '', model: '', serialNo: '', yearInstalled: '', location: '',
		erpMachineId: erp.erpMachineId,
		erpMachineName: erp.name,
		lastProduction: erp.lastProduction || 'never',
		contractType: '', contractVendor: '', contractStart: '', contractEnd: '',
		oemName: '', oemContact: '', oemPhone: '', serviceName: '', serviceContact: '', servicePhone: '',
		notes: old ? 'Tangra (old site) - load only if the machine is now at Panchla' : bucket ? 'ERP process bucket, not a machine' : '',
	};
}

function readMeSheet(departments, types) {
	const lines = [
		['CDC Maintenance - machine register sheet'],
		[''],
		['How to use'],
		['1. One row per physical machine. Utilities (compressors, chillers, DG sets, transformers, HVAC) and forklifts / pallet trucks get a row each too.'],
		['2. Rows WITH an Asset ID are machines already in the register: change any cell to update it. A blank cell leaves that field as it is.'],
		['3. Rows WITHOUT an Asset ID are new: set Load to Y and fill at least Plant, Department code and Machine name. The ID is given when the sheet is loaded.'],
		['4. ERP rows: if several machines book production under one ERP machine (e.g. three laminators under "Lamination Panchla"), copy the row once per machine, give each its own name, and keep the same ERP machine ID.'],
		['5. Machines in the ERP that are not real machines (Outsource, old Tangra machines) come with Load = N. Leave them, or set Y if one is now at Panchla.'],
		['6. Criticality: A = no alternate, a stoppage delays deliveries; B = an alternate exists but capacity drops; C = several identical units. Only admin and management can set it.'],
		['7. Upload the sheet on the Load sheet page. You see a preview first; nothing is saved until you press Apply.'],
		[''],
		['Departments (code - name)'],
		...departments.map((d) => [`${d.code} - ${d.name}`]),
		[''],
		['Machine types'],
		...types.map((t) => [`${t.name}  (${t.kind})`]),
		[''],
		['Kind'],
		...KINDS.map((k) => [k]),
	];
	const ws = XLSX.utils.aoa_to_sheet(lines);
	ws['!cols'] = [{ wch: 120 }];
	return ws;
}

export async function buildSheet(user) {
	await ready();
	const [machines, departments, types] = await Promise.all([
		Machine.find({ plant: { $in: user.visiblePlants }, retired: { $ne: true } }).sort({ plant: 1, departmentCode: 1, assetId: 1 }).lean(),
		Department.find({ active: true }).sort({ sort: 1 }).lean(),
		MachineType.find({ active: true }).sort({ kind: 1, name: 1 }).lean(),
	]);
	const rows = machines.map(machineToRow);
	for (const plant of user.visiblePlants) {
		const linked = new Set(machines.filter((m) => m.plant === plant && m.erpMachineId != null).map((m) => m.erpMachineId));
		let erp = [];
		try {
			erp = await erpMachines(plant);
		} catch {
			erp = [];
		}
		const fresh = erp.filter((e) => !linked.has(e.erpMachineId)).map((e) => erpToRow(plant, e, departments));
		fresh.sort((a, b) => (a.load === b.load ? 0 : a.load === 'Y' ? -1 : 1));
		rows.push(...fresh);
	}
	const aoa = [COLUMNS.map((c) => c.header), ...rows.map((r) => COLUMNS.map((c) => r[c.key] ?? ''))];
	const ws = XLSX.utils.aoa_to_sheet(aoa);
	ws['!cols'] = COLUMNS.map((c) => ({ wch: c.width }));
	ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: aoa.length - 1, c: COLUMNS.length - 1 } }) };
	ws['!freeze'] = { xSplit: 0, ySplit: 1 };
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(wb, ws, 'Machines');
	XLSX.utils.book_append_sheet(wb, readMeSheet(departments, types), 'Read me');
	return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const DATE_KEYS = new Set(['contractStart', 'contractEnd']);

/**
 * A cell as text. Date cells arrive as Excel serial numbers and are turned
 * into YYYY-MM-DD from the serial itself: going through a JS Date shifts the
 * day by the server's time zone (a 31 March in IST came back as 30 March).
 */
function cellText(v, key) {
	if (v == null) return '';
	if (typeof v === 'number' && DATE_KEYS.has(key) && v > 20000 && v < 80000) {
		const d = XLSX.SSF.parse_date_code(v);
		return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
	}
	return String(v).trim();
}

/** DD-MM-YYYY, DD/MM/YYYY or YYYY-MM-DD → YYYY-MM-DD; '' stays ''; anything else is returned for the validator to reject. */
export function normaliseDate(s) {
	if (!s) return '';
	let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
	if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
	m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
	if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
	return s;
}

/** Read the Machines sheet into row objects keyed by column key, with their Excel row number. */
export function parseSheet(buffer) {
	let wb;
	try {
		wb = XLSX.read(buffer, { type: 'buffer' });
	} catch {
		throw new ApiError(400, 'BAD_SHEET', 'That file could not be read as an Excel sheet.');
	}
	const ws = wb.Sheets.Machines || wb.Sheets[wb.SheetNames[0]];
	const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
	if (!aoa.length) throw new ApiError(400, 'BAD_SHEET', 'The sheet is empty.');
	const keys = aoa[0].map((h) => HEADER_TO_KEY.get(String(h).trim().toLowerCase()) || null);
	for (const need of ['assetId', 'plant', 'departmentCode', 'name']) {
		if (!keys.includes(need)) {
			const col = COLUMNS.find((c) => c.key === need);
			throw new ApiError(400, 'BAD_SHEET', `The sheet has no "${col.header}" column. Start from a sheet downloaded from the module.`);
		}
	}
	const rows = [];
	aoa.slice(1).forEach((cells, i) => {
		const row = { rowNumber: i + 2 };
		keys.forEach((k, c) => { if (k) row[k] = cellText(cells[c], k); });
		if (COLUMNS.some((c) => !c.info && row[c.key])) rows.push(row);
	});
	return rows;
}

/** A sheet row as a machine body. `blankIsUnset` drops blank cells (updates). */
export function rowToBody(row, { blankIsUnset }) {
	const v = (k) => (row[k] ?? '').trim();
	const put = (obj, key, value) => {
		if (value === '' && blankIsUnset) return;
		obj[key] = value;
	};
	const body = {};
	put(body, 'departmentCode', v('departmentCode').toUpperCase());
	put(body, 'name', v('name'));
	put(body, 'machineType', v('machineType'));
	const kind = KINDS.find((k) => k.toLowerCase() === v('kind').toLowerCase());
	put(body, 'kind', kind || (v('kind') ? v('kind') : ''));
	if (body.kind === '') delete body.kind;
	put(body, 'make', v('make'));
	put(body, 'model', v('model'));
	put(body, 'serialNo', v('serialNo'));
	if (v('yearInstalled')) body.yearInstalled = v('yearInstalled');
	else if (!blankIsUnset) body.yearInstalled = null;
	put(body, 'location', v('location'));
	if (v('erpMachineId')) body.erpMachineId = v('erpMachineId');
	if (v('criticality')) body.criticality = v('criticality').toUpperCase();
	put(body, 'notes', v('notes'));

	const contract = {};
	const ct = v('contractType');
	if (ct) contract.type = ['AMC', 'WARRANTY', 'NONE'].includes(ct.toUpperCase()) ? (ct.toUpperCase() === 'AMC' ? 'AMC' : ct.charAt(0).toUpperCase() + ct.slice(1).toLowerCase()) : ct;
	put(contract, 'vendor', v('contractVendor'));
	put(contract, 'startDate', normaliseDate(v('contractStart')));
	put(contract, 'endDate', normaliseDate(v('contractEnd')));
	if (Object.keys(contract).length) body.contract = contract;

	const oem = {};
	put(oem, 'name', v('oemName'));
	put(oem, 'contactPerson', v('oemContact'));
	put(oem, 'phone', v('oemPhone'));
	if (Object.keys(oem).length) body.oem = oem;

	const sv = {};
	put(sv, 'name', v('serviceName'));
	put(sv, 'contactPerson', v('serviceContact'));
	put(sv, 'phone', v('servicePhone'));
	if (Object.keys(sv).length) body.serviceVendor = sv;
	return body;
}

function firstIssue(result) {
	const i = result.error.issues[0];
	return `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`;
}

/**
 * Pure planning step: what the sheet would do to the register.
 *
 * ctx = { machinesById: Map(assetId → machine), departments: Set(code),
 *         machineTypes: Set(name), erpIds: { PAN: Set, AHM: Set }, canRate, canEdit, visiblePlants }
 */
export function planImport(rows, ctx) {
	const creates = [];
	const updates = [];
	const errors = [];
	let skipped = 0;
	let unchanged = 0;
	const seenAssetIds = new Set();
	const newNames = new Map();
	const existingNames = new Map();
	for (const m of ctx.machinesById.values()) existingNames.set(`${m.plant}|${m.name.toLowerCase()}`, m.assetId);

	for (const row of rows) {
		const fail = (message) => errors.push({ row: row.rowNumber, name: row.name || row.assetId || '', message });
		const assetId = (row.assetId || '').toUpperCase();
		if (assetId) {
			if (seenAssetIds.has(assetId)) { fail(`${assetId} appears twice in the sheet.`); continue; }
			seenAssetIds.add(assetId);
			const existing = ctx.machinesById.get(assetId);
			if (!existing) { fail(`${assetId} is not in the register. Clear the Asset ID to add it as a new machine.`); continue; }
			if (row.plant && row.plant.toUpperCase() !== existing.plant) { fail(`${assetId} is a ${existing.plant} machine; the plant cannot change.`); continue; }
			const body = rowToBody(row, { blankIsUnset: true });
			const parsed = machineUpdateBody.safeParse(body);
			if (!parsed.success) { fail(firstIssue(parsed)); continue; }
			const b = parsed.data;
			if (b.departmentCode && !ctx.departments.has(b.departmentCode)) { fail(`No department ${b.departmentCode}.`); continue; }
			if (b.machineType && !ctx.machineTypes.has(b.machineType)) { fail(`Unknown machine type "${b.machineType}". Use one from the Read me tab.`); continue; }
			if (b.erpMachineId != null && !ctx.erpIds[existing.plant]?.has(b.erpMachineId)) { fail(`ERP machine ${b.erpMachineId} is not an active machine in ${PLANTS[existing.plant].name}'s ERP.`); continue; }
			const after = {
				...existing,
				...b,
				contract: { ...existing.contract, ...(b.contract || {}) },
				oem: { ...existing.oem, ...(b.oem || {}) },
				serviceVendor: { ...existing.serviceVendor, ...(b.serviceVendor || {}) },
			};
			if (b.erpMachineId !== undefined) after.erpMachineName = existing.erpMachineId === b.erpMachineId ? existing.erpMachineName : '(from ERP)';
			const changes = diffMachine(existing, after).filter((c) => c.field !== 'erpMachineName');
			if (changes.some((c) => c.field === 'criticality') && !ctx.canRate) { fail('Only admin or management can change criticality.'); continue; }
			if (changes.some((c) => c.field !== 'criticality') && !ctx.canEdit) { fail('Your role can only change criticality. Undo the other changes in this row.'); continue; }
			if (!changes.length) { unchanged += 1; continue; }
			updates.push({ row: row.rowNumber, assetId, name: existing.name, body: b, changes });
			continue;
		}
		if ((row.load || '').toUpperCase() !== 'Y') { skipped += 1; continue; }
		if (!ctx.canEdit) { fail('Only admin or coordinator can add machines. Set Load to N.'); continue; }
		const plant = (row.plant || '').toUpperCase();
		if (!PLANT_CODES.includes(plant)) { fail('Plant must be PAN, AHM or TAN.'); continue; }
		if (!ctx.visiblePlants.includes(plant)) { fail(`You do not have access to ${PLANTS[plant].name}.`); continue; }
		const body = { plant, ...rowToBody(row, { blankIsUnset: false }) };
		const parsed = machineCreateBody.safeParse(body);
		if (!parsed.success) { fail(firstIssue(parsed)); continue; }
		const b = parsed.data;
		if (!ctx.departments.has(b.departmentCode)) { fail(`No department ${b.departmentCode}.`); continue; }
		if (b.machineType && !ctx.machineTypes.has(b.machineType)) { fail(`Unknown machine type "${b.machineType}". Use one from the Read me tab.`); continue; }
		if (b.erpMachineId != null && !ctx.erpIds[plant]?.has(b.erpMachineId)) { fail(`ERP machine ${b.erpMachineId} is not an active machine in ${PLANTS[plant].name}'s ERP.`); continue; }
		if (b.criticality && !ctx.canRate) { fail('Only admin or management can set criticality.'); continue; }
		const key = `${plant}|${b.name.toLowerCase()}`;
		if (existingNames.has(key)) { fail(`"${b.name}" is already in the register as ${existingNames.get(key)}. Put that ID in the Asset ID column to update it, or give this machine a different name.`); continue; }
		if (newNames.has(key)) { fail(`"${b.name}" appears twice for ${plant} (also row ${newNames.get(key)}). Give each machine its own name.`); continue; }
		newNames.set(key, row.rowNumber);
		creates.push({ row: row.rowNumber, plant, name: b.name, departmentCode: b.departmentCode, criticality: b.criticality ?? null, body: b });
	}
	return { creates, updates, errors, skipped, unchanged };
}

async function context(user) {
	await ready();
	const [machines, departments, types] = await Promise.all([
		Machine.find({}).lean(),
		Department.find({ active: true }).lean(),
		MachineType.find({ active: true }).lean(),
	]);
	const erpIds = {};
	for (const plant of user.visiblePlants) {
		try {
			erpIds[plant] = new Set((await erpMachines(plant)).map((e) => e.erpMachineId));
		} catch {
			throw new ApiError(502, 'ERP_UNAVAILABLE', 'Could not read the ERP machine list to check the sheet. Try again in a minute.');
		}
	}
	return {
		machinesById: new Map(machines.map((m) => [m.assetId, m])),
		departments: new Set(departments.map((d) => d.code)),
		machineTypes: new Set(types.map((t) => t.name)),
		erpIds,
		canRate: can(user.role, 'rateCriticality'),
		canEdit: can(user.role, 'editMachines'),
		visiblePlants: user.visiblePlants,
	};
}

export async function importSheet(user, buffer, { apply }) {
	const rows = parseSheet(buffer);
	const plan = planImport(rows, await context(user));
	const summary = {
		rows: rows.length,
		creates: plan.creates.map(({ body, ...r }) => r),
		updates: plan.updates.map(({ body, ...r }) => r),
		errors: plan.errors,
		skipped: plan.skipped,
		unchanged: plan.unchanged,
		applied: false,
	};
	if (!apply) return summary;
	if (plan.errors.length) throw new ApiError(400, 'SHEET_HAS_ERRORS', 'Fix the rows with errors and upload the sheet again. Nothing was saved.', { summary });
	// Reserve each plant + department's numbers in one step, so IDs follow the
	// sheet's row order while the saves themselves run several at a time.
	const groups = new Map();
	for (const c of plan.creates) {
		const key = seqKey(c.plant, c.body.departmentCode);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(c);
	}
	for (const [key, list] of groups) {
		const last = await reserveSeq(key, list.length);
		list.forEach((c, i) => { c.assetId = formatAssetId(c.plant, c.body.departmentCode, last - list.length + 1 + i); });
	}
	const created = await inBatches(plan.creates, 8, async (c) => {
		const m = await createMachine(user, c.body, { note: 'Loaded from sheet', assetId: c.assetId });
		return { row: c.row, assetId: m.assetId, name: m.name };
	});
	const updates = await inBatches(plan.updates, 8, (u) => updateMachine(user, u.assetId, u.body, { note: 'Loaded from sheet' }));
	return { ...summary, applied: true, created, updated: updates.filter((r) => r.changed).length };
}

/** Run `fn` over `items`, `size` at a time, keeping the order of results. */
async function inBatches(items, size, fn) {
	const out = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
	}
	return out;
}

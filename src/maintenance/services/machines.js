/**
 * The machine register: one record per machine across both plants, that every
 * ticket and every rupee will point to (plan, "Machine register").
 *
 * Asset IDs are PLANT-DEPT-NNN (PAN-PRT-001), numbered per plant and
 * department, and never change or get reused: the ID is printed on the QR
 * label. A machine that moves department keeps its ID; one that leaves the
 * plant is retired, not deleted.
 */

import { ready, Machine, Department, MachineType, Audit, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { can, PLANTS, STATUSES, CRITICALITY, qrBaseUrl } from '../config.js';
import { assertPlant } from '../auth.js';
import { erpMachineById } from './erp.js';
import { pmSummary } from './pm-dates.js';

export function formatAssetId(plant, departmentCode, seq) {
	return `${plant}-${departmentCode}-${String(seq).padStart(3, '0')}`;
}

/** Counter key for a plant + department. */
export function seqKey(plant, departmentCode) {
	return `asset:${plant}-${departmentCode}`;
}

/**
 * Merge an edited sub-assembly list into the stored one. Parts keep their
 * code when renamed; parts left out are switched off, not dropped, because
 * tickets will point at them; new parts get the next free code.
 */
export function mergeSubAssemblies(existing = [], incoming = []) {
	const byCode = new Map(existing.map((s) => [s.code, s]));
	let max = existing.reduce((m, s) => Math.max(m, Number(String(s.code).replace(/\D/g, '')) || 0), 0);
	const seen = new Set();
	const out = [];
	for (const item of incoming) {
		const name = String(item.name || '').trim();
		if (!name) continue;
		const prev = item.code && byCode.get(item.code);
		if (prev && !seen.has(prev.code)) {
			seen.add(prev.code);
			out.push({ code: prev.code, name, active: true });
		} else {
			// A name that matches a switched-off part brings that part back.
			const revived = existing.find((s) => !seen.has(s.code) && s.name.toLowerCase() === name.toLowerCase());
			if (revived) {
				seen.add(revived.code);
				out.push({ code: revived.code, name, active: true });
			} else {
				max += 1;
				out.push({ code: `SA${max}`, name, active: true });
			}
		}
	}
	for (const s of existing) {
		if (!seen.has(s.code)) out.push({ code: s.code, name: s.name, active: false });
	}
	return out;
}

/** Fields compared for the audit trail, as dotted paths. */
const AUDITED = [
	'name', 'departmentCode', 'machineType', 'kind', 'make', 'model', 'serialNo', 'yearInstalled', 'location',
	'erpMachineId', 'erpMachineName', 'criticality', 'status', 'notes',
	'contract.type', 'contract.vendor', 'contract.startDate', 'contract.endDate', 'contract.notes',
	'oem.name', 'oem.contactPerson', 'oem.phone', 'oem.email',
	'serviceVendor.name', 'serviceVendor.contactPerson', 'serviceVendor.phone', 'serviceVendor.email',
	'retired', 'retiredReason',
];

function getPath(obj, path) {
	return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function norm(v) {
	return v === undefined || v === '' ? null : v;
}

/** Field-by-field changes between two machine records (plain objects). */
export function diffMachine(before, after) {
	const changes = [];
	for (const f of AUDITED) {
		const a = norm(getPath(before, f));
		const b = norm(getPath(after, f));
		if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ field: f, from: a, to: b });
	}
	const parts = (m) => (m.subAssemblies || []).filter((s) => s.active !== false).map((s) => s.name).join(' | ');
	if (parts(before) !== parts(after)) changes.push({ field: 'subAssemblies', from: parts(before), to: parts(after) });
	return changes;
}

export function qrUrl(assetId) {
	return `${qrBaseUrl()}/${assetId}`;
}

function present(m, departments) {
	const dept = departments?.get(m.departmentCode);
	return {
		assetId: m.assetId,
		plant: m.plant,
		plantName: PLANTS[m.plant]?.name || m.plant,
		departmentCode: m.departmentCode,
		departmentName: dept?.name || m.departmentCode,
		name: m.name,
		machineType: m.machineType || '',
		kind: m.kind,
		make: m.make || '',
		model: m.model || '',
		serialNo: m.serialNo || '',
		yearInstalled: m.yearInstalled ?? null,
		location: m.location || '',
		erpMachineId: m.erpMachineId ?? null,
		erpMachineName: m.erpMachineName || '',
		criticality: m.criticality ?? null,
		status: m.status,
		statusSince: m.statusSince,
		contract: m.contract || { type: 'None' },
		oem: m.oem || {},
		serviceVendor: m.serviceVendor || {},
		subAssemblies: (m.subAssemblies || []).filter((s) => s.active !== false).map(({ code, name }) => ({ code, name })),
		notes: m.notes || '',
		retired: Boolean(m.retired),
		retiredAt: m.retiredAt || null,
		retiredReason: m.retiredReason || '',
		pm: pmSummary(m.pmPlan, m.pmDone || []),
		qrUrl: qrUrl(m.assetId),
		createdAt: m.createdAt,
		updatedAt: m.updatedAt,
		updatedBy: m.updatedBy?.name || m.createdBy?.name || '',
	};
}

async function departmentMap() {
	const rows = await Department.find().lean();
	return new Map(rows.map((d) => [d.code, d]));
}

function escapeRegex(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function listMachines(user, q) {
	await ready();
	const filter = {};
	const plants = q.plant ? [q.plant] : user.visiblePlants;
	if (q.plant) assertPlant(user, q.plant);
	filter.plant = { $in: plants };
	if (!q.includeRetired) filter.retired = { $ne: true };
	if (q.department) filter.departmentCode = q.department.toUpperCase();
	if (q.status && STATUSES.includes(q.status)) filter.status = q.status;
	if (q.criticality === 'none') filter.criticality = null;
	else if (q.criticality) filter.criticality = q.criticality;
	if (q.kind) filter.kind = q.kind;
	if (q.search) {
		const re = new RegExp(escapeRegex(q.search), 'i');
		filter.$or = [{ assetId: re }, { name: re }, { make: re }, { model: re }, { serialNo: re }, { machineType: re }, { erpMachineName: re }];
	}
	const [rows, departments] = await Promise.all([
		Machine.find(filter).sort({ plant: 1, departmentCode: 1, assetId: 1 }).lean(),
		departmentMap(),
	]);
	const machines = rows.map((m) => present(m, departments));
	const summary = { total: machines.length, unrated: 0, byStatus: {}, byCriticality: { A: 0, B: 0, C: 0 } };
	for (const m of machines) {
		summary.byStatus[m.status] = (summary.byStatus[m.status] || 0) + 1;
		if (m.criticality) summary.byCriticality[m.criticality] += 1;
		else summary.unrated += 1;
	}
	return { machines, summary };
}

async function findMachine(user, assetId) {
	await ready();
	const m = await Machine.findOne({ assetId });
	if (!m) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	assertPlant(user, m.plant);
	return m;
}

export async function getMachine(user, assetId) {
	const m = await findMachine(user, assetId);
	const [departments, history] = await Promise.all([
		departmentMap(),
		Audit.find({ entity: 'machine', entityId: assetId }).sort({ at: -1 }).limit(100).lean(),
	]);
	return {
		machine: present(m.toObject(), departments),
		pmDone: [...(m.pmDone || [])].sort((a, b) => (a.dueDate < b.dueDate ? 1 : -1)).slice(0, 24)
			.map(({ dueDate, doneOn, note, by }) => ({ dueDate, doneOn, note, by: by?.name || '' })),
		canPlan: can(user.role, 'planMaintenance'),
		canRecordPm: can(user.role, 'recordMaintenance'),
		history: history.map((h) => ({ at: h.at, user: h.user?.name || '', action: h.action, changes: h.changes, note: h.note })),
		canEdit: can(user.role, 'editMachines'),
		canRate: can(user.role, 'rateCriticality'),
	};
}

async function checkDepartment(code) {
	const d = await Department.findOne({ code, active: true }).lean();
	if (!d) throw new ApiError(400, 'UNKNOWN_DEPARTMENT', `No department ${code}.`);
	return d;
}

async function resolveErp(plant, erpMachineId) {
	if (erpMachineId == null) return { erpMachineId: null, erpMachineName: '' };
	const row = await erpMachineById(plant, erpMachineId);
	if (!row) throw new ApiError(400, 'UNKNOWN_ERP_MACHINE', `ERP machine ${erpMachineId} is not an active machine in ${PLANTS[plant].name}'s ERP.`);
	return { erpMachineId: row.erpMachineId, erpMachineName: row.name };
}

function actorOf(user) {
	return { id: user.id, name: user.name };
}

/** Plain machine fields from a validated body, leaving out what is not given. */
function pickFields(body) {
	const out = {};
	for (const k of ['departmentCode', 'name', 'machineType', 'kind', 'make', 'model', 'serialNo', 'yearInstalled', 'location', 'notes']) {
		if (body[k] !== undefined) out[k] = body[k];
	}
	return out;
}

function mergeNested(current = {}, patch) {
	if (!patch) return current;
	const out = { ...current };
	for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = v;
	return out;
}

export async function createMachine(user, body, { note = '', assetId: givenAssetId = null } = {}) {
	await ready();
	assertPlant(user, body.plant);
	if (body.criticality != null && !can(user.role, 'rateCriticality')) {
		throw new ApiError(403, 'NOT_ALLOWED', 'Only admin or management can rate criticality.');
	}
	await checkDepartment(body.departmentCode);
	const type = body.machineType ? await MachineType.findOne({ name: body.machineType }).lean() : null;
	const erp = await resolveErp(body.plant, body.erpMachineId ?? null);

	const subAssemblies = body.subAssemblies?.length
		? mergeSubAssemblies([], body.subAssemblies)
		: mergeSubAssemblies([], (type?.parts || []).map((name) => ({ name })));

	const assetId = givenAssetId || formatAssetId(body.plant, body.departmentCode, await nextSeq(seqKey(body.plant, body.departmentCode)));
	const doc = await Machine.create({
		...pickFields(body),
		assetId,
		plant: body.plant,
		kind: body.kind || type?.kind || 'Production',
		...erp,
		criticality: body.criticality ?? null,
		status: 'Running',
		statusSince: new Date(),
		contract: mergeNested({ type: 'None' }, body.contract),
		oem: mergeNested({}, body.oem),
		serviceVendor: mergeNested({}, body.serviceVendor),
		subAssemblies,
		createdBy: actorOf(user),
		updatedBy: actorOf(user),
	});
	await audit({ user, entity: 'machine', entityId: assetId, action: 'created', note });
	return present(doc.toObject(), await departmentMap());
}

export async function updateMachine(user, assetId, body, { note = '' } = {}) {
	const m = await findMachine(user, assetId);
	const before = m.toObject();
	if (body.criticality !== undefined && body.criticality !== (before.criticality ?? null) && !can(user.role, 'rateCriticality')) {
		throw new ApiError(403, 'NOT_ALLOWED', 'Only admin or management can rate criticality.');
	}
	if (body.departmentCode && body.departmentCode !== before.departmentCode) await checkDepartment(body.departmentCode);

	Object.assign(m, pickFields(body));
	if (body.criticality !== undefined) m.criticality = body.criticality;
	if (body.erpMachineId !== undefined && body.erpMachineId !== (before.erpMachineId ?? null)) {
		Object.assign(m, await resolveErp(m.plant, body.erpMachineId));
	}
	if (body.contract) m.contract = mergeNested(before.contract, body.contract);
	if (body.oem) m.oem = mergeNested(before.oem, body.oem);
	if (body.serviceVendor) m.serviceVendor = mergeNested(before.serviceVendor, body.serviceVendor);
	if (body.subAssemblies) m.subAssemblies = mergeSubAssemblies(before.subAssemblies, body.subAssemblies);

	const changes = diffMachine(before, m.toObject());
	if (!changes.length) return { machine: present(m.toObject(), await departmentMap()), changed: false };
	m.updatedBy = actorOf(user);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'edited', changes, note });
	return { machine: present(m.toObject(), await departmentMap()), changed: true };
}

export async function setStatus(user, assetId, status) {
	const m = await findMachine(user, assetId);
	if (!['Running', 'Idle'].includes(m.status)) {
		throw new ApiError(409, 'STATUS_FROM_TICKETS', `${assetId} is "${m.status}". That comes from its open tickets and changes when they close.`);
	}
	if (m.status === status) return present(m.toObject(), await departmentMap());
	const from = m.status;
	m.status = status;
	m.statusSince = new Date();
	m.updatedBy = actorOf(user);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'status', changes: [{ field: 'status', from, to: status }] });
	return present(m.toObject(), await departmentMap());
}

export async function setCriticality(user, assetId, criticality) {
	if (criticality !== null && !CRITICALITY.includes(criticality)) throw new ApiError(400, 'VALIDATION_FAILED', 'Criticality is A, B or C.');
	const { machine } = await updateMachine(user, assetId, { criticality });
	return machine;
}

export async function retireMachine(user, assetId, reason) {
	const m = await findMachine(user, assetId);
	if (m.retired) throw new ApiError(409, 'ALREADY_RETIRED', `${assetId} is already retired.`);
	m.retired = true;
	m.retiredAt = new Date();
	m.retiredReason = reason;
	m.updatedBy = actorOf(user);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'retired', note: reason });
	return present(m.toObject(), await departmentMap());
}

export async function restoreMachine(user, assetId) {
	const m = await findMachine(user, assetId);
	if (!m.retired) throw new ApiError(409, 'NOT_RETIRED', `${assetId} is not retired.`);
	m.retired = false;
	m.retiredAt = null;
	m.retiredReason = '';
	m.updatedBy = actorOf(user);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'restored' });
	return present(m.toObject(), await departmentMap());
}

/** Machines for printing QR labels, in the order asked for. */
export async function machinesForLabels(user, assetIds) {
	await ready();
	const rows = await Machine.find({ assetId: { $in: assetIds } }).lean();
	const departments = await departmentMap();
	const byId = new Map(rows.map((m) => [m.assetId, m]));
	return assetIds.map((id) => byId.get(id)).filter((m) => m && user.visiblePlants.includes(m.plant)).map((m) => present(m, departments));
}

export { present as presentMachine, departmentMap, findMachine, actorOf };

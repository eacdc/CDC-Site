import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { formatAssetId, mergeSubAssemblies, diffMachine } from './services/machines.js';
import { normaliseMobile, isValidMobile, isValidPin, visiblePlants } from './auth.js';
import { planImport, rowToBody, normaliseDate, parseSheet, departmentForErp, erpToRow, COLUMNS } from './services/sheet.js';
import { classifyErpMachine } from './services/erp.js';
import { guessMachineType, DEFAULT_DEPARTMENTS, DEFAULT_MACHINE_TYPES } from './seed.js';
import { ASSET_ID_PATTERN, can } from './config.js';

test('asset IDs are PLANT-DEPT-NNN and match the pattern', () => {
	assert.equal(formatAssetId('PAN', 'PRT', 1), 'PAN-PRT-001');
	assert.equal(formatAssetId('AHM', 'UTL', 1234), 'AHM-UTL-1234');
	assert.ok(ASSET_ID_PATTERN.test('PAN-PRT-001'));
	assert.ok(!ASSET_ID_PATTERN.test('KOL-PRT-001'));
	assert.ok(!ASSET_ID_PATTERN.test('PAN-PRT-1'));
});

test('every default department code fits an asset ID', () => {
	for (const d of DEFAULT_DEPARTMENTS) assert.ok(ASSET_ID_PATTERN.test(formatAssetId('PAN', d.code, 1)), d.code);
	assert.equal(new Set(DEFAULT_DEPARTMENTS.map((d) => d.code)).size, DEFAULT_DEPARTMENTS.length);
});

test('sub-assemblies keep their code on rename and are switched off, not dropped', () => {
	const first = mergeSubAssemblies([], [{ name: 'Feeder' }, { name: 'Delivery' }]);
	assert.deepEqual(first.map((s) => s.code), ['SA1', 'SA2']);
	const renamed = mergeSubAssemblies(first, [{ code: 'SA1', name: 'Feeder unit' }, { name: 'Dampening' }]);
	assert.deepEqual(renamed, [
		{ code: 'SA1', name: 'Feeder unit', active: true },
		{ code: 'SA3', name: 'Dampening', active: true },
		{ code: 'SA2', name: 'Delivery', active: false },
	]);
	// Adding back a switched-off name revives its code.
	const revived = mergeSubAssemblies(renamed, [{ code: 'SA1', name: 'Feeder unit' }, { name: 'delivery' }]);
	assert.equal(revived.find((s) => s.name === 'delivery').code, 'SA2');
	assert.equal(revived.find((s) => s.code === 'SA3').active, false);
});

test('diffMachine lists changed fields, including nested ones', () => {
	const a = { name: 'SM102', make: '', contract: { type: 'None' }, oem: {}, subAssemblies: [{ code: 'SA1', name: 'Feeder', active: true }] };
	const b = { name: 'SM102', make: 'Heidelberg', contract: { type: 'AMC', vendor: 'HDI' }, oem: {}, subAssemblies: [{ code: 'SA1', name: 'Feeder', active: true }] };
	const fields = diffMachine(a, b).map((c) => c.field);
	assert.deepEqual(fields, ['make', 'contract.type', 'contract.vendor']);
	assert.deepEqual(diffMachine(a, { ...a, make: undefined }), []);
});

test('mobile numbers and PINs', () => {
	assert.equal(normaliseMobile('+91 98300 12345'), '9830012345');
	assert.equal(normaliseMobile('09830012345'), '9830012345');
	assert.ok(isValidMobile('9830012345'));
	assert.ok(!isValidMobile('1830012345'));
	assert.ok(isValidPin('0420'));
	assert.ok(!isValidPin('42'));
});

test('roles: who sees which plants, who may do what', () => {
	assert.deepEqual(visiblePlants({ role: 'coordinator', plants: [] }), ['PAN', 'AHM']);
	assert.deepEqual(visiblePlants({ role: 'engineer', plants: ['AHM'] }), ['AHM']);
	assert.ok(can('management', 'rateCriticality'));
	assert.ok(!can('coordinator', 'rateCriticality'));
	assert.ok(can('coordinator', 'editMachines'));
	assert.ok(!can('engineer', 'editMachines'));
});

test('ERP rows: Tangra and process buckets are not loaded by default', () => {
	assert.equal(classifyErpMachine('Punching Tangra'), 'old-site');
	assert.equal(classifyErpMachine('Manual Sheet Pasting Pangra'), 'old-site');
	assert.equal(classifyErpMachine('Outsource'), 'not-a-machine');
	assert.equal(classifyErpMachine('SM102'), 'machine');
	const depts = DEFAULT_DEPARTMENTS;
	assert.equal(departmentForErp(depts, 'Corrugation Pasting'), 'COR');
	assert.equal(departmentForErp(depts, 'printing'), 'PRT');
	const row = erpToRow('PAN', { erpMachineId: 35, name: 'Punching Tangra', erpType: '', department: 'PUNCHING', lastProduction: null, category: 'old-site' }, depts);
	assert.equal(row.load, 'N');
	assert.equal(row.departmentCode, 'PNC');
	assert.equal(row.lastProduction, 'never');
});

test('machine type guesses from ERP names land on real types', () => {
	const names = new Set(DEFAULT_MACHINE_TYPES.map((t) => t.name));
	const cases = {
		'SM102-8 Colour': 'Sheetfed offset press',
		'578 Manugraph 2T': 'Web offset press',
		'Bobst punching': 'Die-cutting / punching machine',
		'Perfect Bind - Kolbus 470': 'Perfect binder',
		'Sewing Aster 220 - 1': 'Sewing machine',
		'Flute Laminator': 'Corrugation / flute laminator',
		'Lamination Panchla': 'Lamination machine',
		'Spot UV Panchla': 'Coating / UV machine',
		'VISHON FOLD': 'Folder-gluer',
		'Cutting Mc - HPM115S16': 'Guillotine',
		'Suba Window Patching': 'Window patching machine',
	};
	for (const [name, want] of Object.entries(cases)) {
		assert.equal(guessMachineType({ name }), want, name);
		assert.ok(names.has(want));
	}
});

test('dates from the sheet', () => {
	assert.equal(normaliseDate('2027-3-1'), '2027-03-01');
	assert.equal(normaliseDate('31/03/2027'), '2027-03-31');
	assert.equal(normaliseDate(''), '');
	assert.equal(normaliseDate('next year'), 'next year');
});

function ctx(overrides = {}) {
	const existing = {
		assetId: 'PAN-PRT-001', plant: 'PAN', departmentCode: 'PRT', name: 'SM102', machineType: 'Sheetfed offset press', kind: 'Production',
		make: '', model: '', serialNo: '', yearInstalled: null, location: '', erpMachineId: 15, erpMachineName: 'SM102', criticality: null,
		status: 'Running', notes: '', contract: { type: 'None', vendor: '', startDate: '', endDate: '', notes: '' }, oem: {}, serviceVendor: {}, subAssemblies: [],
	};
	return {
		machinesById: new Map([[existing.assetId, existing]]),
		departments: new Set(['PRT', 'UTL', 'PNC']),
		machineTypes: new Set(['Sheetfed offset press', 'Air compressor']),
		erpIds: { PAN: new Set([15, 64]), AHM: new Set([17]) },
		canRate: true,
		canEdit: true,
		visiblePlants: ['PAN', 'AHM'],
		...overrides,
	};
}

test('sheet plan: update, create, skip, unchanged and errors', () => {
	const rows = [
		{ rowNumber: 2, assetId: 'PAN-PRT-001', plant: 'PAN', departmentCode: 'PRT', name: 'SM102', criticality: 'a', make: 'Heidelberg' },
		{ rowNumber: 3, load: 'Y', plant: 'PAN', departmentCode: 'UTL', name: 'Compressor 1', machineType: 'Air compressor', kind: 'utility' },
		{ rowNumber: 4, load: 'N', plant: 'PAN', departmentCode: 'PNC', name: 'Punching Tangra', erpMachineId: '35' },
		{ rowNumber: 5, load: 'Y', plant: 'PAN', departmentCode: 'PRT', name: 'sm102' },
		{ rowNumber: 6, load: 'Y', plant: 'PAN', departmentCode: 'XYZ', name: 'Mystery' },
		{ rowNumber: 7, load: 'Y', plant: 'AHM', departmentCode: 'PRT', name: 'Press', erpMachineId: '15' },
		{ rowNumber: 8, assetId: 'PAN-PRT-999', name: 'Ghost' },
	];
	const plan = planImport(rows, ctx());
	assert.equal(plan.updates.length, 1);
	assert.deepEqual(plan.updates[0].changes.map((c) => c.field).sort(), ['criticality', 'make']);
	assert.equal(plan.creates.length, 1);
	assert.equal(plan.creates[0].body.kind, 'Utility');
	assert.equal(plan.skipped, 1);
	assert.deepEqual(plan.errors.map((e) => e.row), [5, 6, 7, 8]);
	assert.match(plan.errors[0].message, /already in the register as PAN-PRT-001/);
});

test('sheet plan: a row with nothing new is unchanged; blanks never clear', () => {
	const plan = planImport([{ rowNumber: 2, assetId: 'PAN-PRT-001', plant: 'PAN', departmentCode: 'PRT', name: 'SM102', make: '', notes: '' }], ctx());
	assert.equal(plan.unchanged, 1);
	assert.equal(plan.updates.length, 0);
});

test('sheet plan: management may rate but not edit; others may not rate', () => {
	const mgmt = planImport([
		{ rowNumber: 2, assetId: 'PAN-PRT-001', plant: 'PAN', departmentCode: 'PRT', name: 'SM102', criticality: 'A' },
		{ rowNumber: 3, assetId: 'PAN-PRT-001', plant: 'PAN', departmentCode: 'PRT', name: 'SM102', make: 'X' },
	], ctx({ canEdit: false }));
	assert.equal(mgmt.updates.length, 1);
	assert.equal(mgmt.errors.length, 1); // row 3: duplicate asset ID in the sheet
	const mgmt2 = planImport([{ rowNumber: 2, assetId: 'PAN-PRT-001', name: 'SM102', make: 'X' }], ctx({ canEdit: false }));
	assert.match(mgmt2.errors[0].message, /only change criticality/);
	const coord = planImport([{ rowNumber: 2, assetId: 'PAN-PRT-001', name: 'SM102', criticality: 'B' }], ctx({ canRate: false }));
	assert.match(coord.errors[0].message, /Only admin or management/);
});

test('rowToBody: contract type and dates are normalised', () => {
	const b = rowToBody({ name: 'X', contractType: 'warranty', contractEnd: '31-12-2027', oemPhone: '98300' }, { blankIsUnset: true });
	assert.deepEqual(b.contract, { type: 'Warranty', endDate: '2027-12-31' });
	assert.deepEqual(b.oem, { phone: '98300' });
});

test('parseSheet reads a sheet by its headers, in any column order', () => {
	const headers = ['Machine name', 'Asset ID', 'Plant (PAN/AHM)', 'Department code', 'Load (Y/N)', 'Contract end (YYYY-MM-DD)'];
	const ws = XLSX.utils.aoa_to_sheet([headers, ['Compressor 2', '', 'AHM', 'UTL', 'Y', new Date(2027, 2, 31)], ['', '', '', '', '', '']], { cellDates: true });
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(wb, ws, 'Machines');
	const rows = parseSheet(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].name, 'Compressor 2');
	assert.equal(rows[0].contractEnd, '2027-03-31');
	assert.equal(rows[0].rowNumber, 2);
	assert.ok(COLUMNS.every((c) => c.header));
});

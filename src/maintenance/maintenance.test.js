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

// ── tickets ──

import { reportTemplate, parseReport, jidToMobile, deriveMachineStatus, minutesBetween, formatTicketNo, PROBLEM_LABELS } from './services/tickets.js';
import { planMessage } from './services/wa-ingest.js';
import { waGroups } from './config.js';

const sampleMachine = { assetId: 'PAN-PRT-001', name: 'Heidelberg CD102', departmentName: 'Printing', plantName: 'Panchla' };

test('the QR report reads back as the same machine and type, in every language', () => {
	for (const type of ['Breakdown', 'Issue']) {
		for (const lang of Object.keys(PROBLEM_LABELS)) {
			const typed = reportTemplate(sampleMachine, type, lang) + 'Feeder jam, sheets double';
			assert.deepEqual(parseReport(typed), { assetId: 'PAN-PRT-001', type, problem: 'Feeder jam, sheets double' }, `${type} ${lang}`);
		}
	}
	assert.equal(reportTemplate(sampleMachine, 'Breakdown', 'bn').split('\n')[2], 'Problem / সমস্যা: ');
});

test('a report with nothing written still opens, with an empty problem', () => {
	assert.deepEqual(parseReport(reportTemplate(sampleMachine, 'Breakdown')), { assetId: 'PAN-PRT-001', type: 'Breakdown', problem: '' });
});

test('the problem can run over several lines, or sit above the template', () => {
	const below = reportTemplate(sampleMachine, 'Issue') + 'Noise from gear\nsince morning';
	assert.equal(parseReport(below).problem, 'Noise from gear\nsince morning');
	const above = 'Urgent please\n' + reportTemplate(sampleMachine, 'Issue');
	assert.equal(parseReport(above).problem, 'Urgent please');
	// "Problem:" line deleted: everything after the machine name line.
	assert.equal(parseReport('🔴 BREAKDOWN · pan-prt-001\nHeidelberg CD102\nmotor burnt').problem, 'motor burnt');
	assert.equal(parseReport('🔴 BREAKDOWN · pan-prt-001\nx').assetId, 'PAN-PRT-001');
});

test('a message that only mentions a machine ID is not a report', () => {
	assert.equal(parseReport('PAN-PRT-001 is running fine now'), null);
	assert.equal(parseReport('BREAKDOWN on the folder'), null);
	assert.equal(parseReport(''), null);
	assert.equal(parseReport(undefined), null);
	assert.equal(parseReport('🟡 ISSUE · KOL-PRT-001'), null);
});

test('a WhatsApp sender id becomes a 10-digit mobile', () => {
	assert.equal(jidToMobile('919830012345@c.us'), '9830012345');
	assert.equal(jidToMobile('9830012345@c.us'), '9830012345');
	assert.equal(jidToMobile('18425543938231@lid'), null);
	assert.equal(jidToMobile(null), null);
});

test('open tickets set the machine status; closing the last one sets it running', () => {
	assert.equal(deriveMachineStatus('Running', [{ type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Idle', [{ type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue' }]), 'Running with issue');
	assert.equal(deriveMachineStatus('Idle', [{ type: 'Issue' }]), 'Idle');
	assert.equal(deriveMachineStatus('Down', [{ type: 'Issue' }]), 'Running with issue');
	assert.equal(deriveMachineStatus('Down', []), 'Running');
	assert.equal(deriveMachineStatus('Running with issue', []), 'Running');
	assert.equal(deriveMachineStatus('Idle', []), 'Idle');
	assert.equal(deriveMachineStatus('Under planned maintenance', []), 'Under planned maintenance');
});

test('downtime minutes and ticket numbers', () => {
	assert.equal(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T11:30:20Z'), 90);
	assert.equal(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T09:00:00Z'), 0);
	assert.equal(minutesBetween(null, new Date()), null);
	assert.equal(formatTicketNo('PAN', 7), 'TK-PAN-0007');
	assert.equal(formatTicketNo('AHM', 12345), 'TK-AHM-12345');
});

test('a WhatsApp message is a report, a reply to something, or nothing', () => {
	const report = { msgId: 'a', text: reportTemplate(sampleMachine, 'Breakdown') + 'stopped', threadRootId: 'a' };
	assert.equal(planMessage(report).kind, 'report');
	assert.equal(planMessage({ ...report, fromMe: true }).kind, 'ignore');
	// A root message's thread is itself: not a reply.
	assert.equal(planMessage({ msgId: 'b', text: 'hello', threadRootId: 'b' }).kind, 'ignore');
	assert.deepEqual(planMessage({ msgId: 'c', text: '[image]', quotedMsgId: 'a', threadRootId: 'a' }), { kind: 'reply', refs: ['a'] });
	assert.deepEqual(planMessage({ msgId: 'd', text: 'ok', quotedMsgId: 'c', threadRootId: 'a' }).refs, ['c', 'a']);
});

test('WhatsApp groups come from MAINT_WA_GROUPS, defaulting to CDC Maintenance for Panchla', () => {
	const before = process.env.MAINT_WA_GROUPS;
	try {
		delete process.env.MAINT_WA_GROUPS;
		assert.deepEqual([...waGroups()], [['919830312721-1551352436@g.us', 'PAN']]);
		process.env.MAINT_WA_GROUPS = 'PAN=1@g.us; ahm=2@g.us, junk';
		assert.deepEqual([...waGroups()], [['1@g.us', 'PAN'], ['2@g.us', 'AHM']]);
		process.env.MAINT_WA_GROUPS = '';
		assert.equal(waGroups().size, 0);
	} finally {
		if (before === undefined) delete process.env.MAINT_WA_GROUPS; else process.env.MAINT_WA_GROUPS = before;
	}
});

// ── the QR report form and its WhatsApp post ──

import { msgKey, msgIdForms, sentMsgId, reportPost, ticketNoInPost, isJpeg } from './services/wa-post.js';
import { publicReportBody } from './schemas.js';

test('a WhatsApp message id matches however it is written', () => {
	const stored = 'true_919830312721-1551352436@g.us_3EB046205B1796BF29CD7B_162371339292867@lid';
	assert.equal(msgKey(stored), '3EB046205B1796BF29CD7B');
	assert.equal(msgKey('false_919830312721-1551352436@g.us_3EB046205B1796BF29CD7B'), '3EB046205B1796BF29CD7B');
	assert.equal(msgKey('3EB046205B1796BF29CD7B'), '3EB046205B1796BF29CD7B');
	assert.deepEqual(msgIdForms([stored, '', null]), [stored, '3EB046205B1796BF29CD7B']);
	assert.equal(sentMsgId({ success: true, data: { chatId: 'x@g.us', msgId: 'ABC' } }), 'ABC');
	assert.equal(sentMsgId({ success: true, data: [{ msg_id: 'DEF' }] }), 'DEF');
	assert.equal(sentMsgId({ success: true }), '');
});

test('the group post names the machine, problem, reporter and ticket, and reads back its ticket', () => {
	const text = reportPost({
		machine: sampleMachine, departmentName: 'Printing', plantName: 'Panchla', type: 'Breakdown',
		problem: 'Feeder jam', reporter: { name: 'Ramesh', phone: '9830012345' }, ticketNo: 'TK-PAN-0007', merged: false,
	});
	assert.match(text, /^🔴 \*BREAKDOWN\* · PAN-PRT-001\nHeidelberg CD102 \(Printing, Panchla\)\n\*Problem:\* Feeder jam\n\*Reported by:\* Ramesh · 98300 12345\n\*Ticket:\* TK-PAN-0007\n/);
	assert.equal(ticketNoInPost(text), 'TK-PAN-0007');
	// Our own post is not a new report (it is fromMe), but it is linked to its ticket.
	assert.deepEqual(planMessage({ msgId: 'z', text, fromMe: true }), { kind: 'own-post', ticketNo: 'TK-PAN-0007' });
	assert.equal(planMessage({ msgId: 'y', text: 'hello', fromMe: true }).kind, 'ignore');
	const again = reportPost({ machine: sampleMachine, type: 'Issue', problem: 'Noise', reporter: { name: 'A', phone: '' }, ticketNo: 'TK-PAN-0007', merged: true });
	assert.match(again, /🟡 \*ISSUE\*/);
	assert.match(again, /already open/);
});

test('the report form needs a type, a problem, a name and a valid mobile', () => {
	const ok = publicReportBody.parse({ type: 'Issue', problem: ' Belt slipping ', name: 'Ramesh', mobile: '+91 98300-12345' });
	assert.deepEqual(ok, { type: 'Issue', problem: 'Belt slipping', name: 'Ramesh', mobile: '9830012345' });
	assert.equal(publicReportBody.safeParse({ type: 'Issue', problem: 'Belt', name: 'R', mobile: '9830012345' }).success, false);
	assert.equal(publicReportBody.safeParse({ type: 'Issue', problem: 'Belt', name: 'Ramesh', mobile: '12345' }).success, false);
	assert.equal(publicReportBody.safeParse({ type: 'Other', problem: 'Belt', name: 'Ramesh', mobile: '9830012345' }).success, false);
	assert.equal(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), true);
	assert.equal(isJpeg(Buffer.from('GIF89a')), false);
});

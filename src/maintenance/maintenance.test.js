import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { formatAssetId, mergeSubAssemblies, diffMachine } from './services/machines.js';
import { billPlants } from './config.js';
import { normaliseMobile, isValidMobile, isValidPin, visiblePlants } from './auth.js';
import { planImport, rowToBody, normaliseDate, parseSheet, departmentForErp, erpToRow, COLUMNS } from './services/sheet.js';
import { classifyErpMachine } from './services/erp.js';
import { guessMachineType, DEFAULT_DEPARTMENTS, DEFAULT_MACHINE_TYPES } from './seed.js';
import { ASSET_ID_PATTERN, can } from './config.js';
import { PO_PLANTS, PO_TYPE_CODES, poTypeKeepsStock } from './config.js';
import { fyOf, formatPoNo, parsePoNo, poTotals, gstSplit, inr, usd, rupeesInWords, dollarsInWords, poStatus } from './services/po-money.js';
import { parseRegister } from './services/po-import.js';
import { buildPoPdf, poDate } from './services/po-pdf.js';
import { PDFDocument, PDFName } from 'pdf-lib';
import { decideMatches, billChecks, netRate, lineNet } from './services/bill-ai.js';
import { billKeyOf } from './services/bills.js';
import { registerRows, monthOf } from './services/stock.js';
import { weekStart, misStarts, weekNumbers, misCsv, deficit, dataRows, misDataCsv } from './services/mis.js';
import { downtimePeriods, minutesIn, downtimeNumbers, downtimeCsv, downtimeDataCsv } from './services/downtime.js';
import { setTarget, firstDateAt } from './services/tickets.js';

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
	assert.deepEqual(visiblePlants({ role: 'coordinator', plants: [] }), ['PAN', 'AHM', 'TAN']);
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

import { deriveMachineStatus, minutesBetween, formatTicketNo, dueAtFor, targetLabel, pmDateFor } from './services/tickets.js';
import { pendingDueDates } from './services/pm-dates.js';
import { waGroups, waSendEnabled } from './config.js';
import { reportPost, closedPost, assignedMessage, stoppedMessage, dmTo, fmtMinutes, targetText, isJpeg, groupFor } from './services/wa-post.js';

test("Tangra tickets go to Panchla's WhatsApp group", () => {
	const saved = process.env.MAINT_WA_GROUPS;
	process.env.MAINT_WA_GROUPS = 'PAN=111@g.us;AHM=222@g.us';
	try {
		assert.equal(groupFor('TAN'), '111@g.us');
		assert.equal(groupFor('AHM'), '222@g.us');
		process.env.MAINT_WA_GROUPS = 'PAN=111@g.us;TAN=333@g.us';
		assert.equal(groupFor('TAN'), '333@g.us');
	} finally {
		if (saved === undefined) delete process.env.MAINT_WA_GROUPS; else process.env.MAINT_WA_GROUPS = saved;
	}
});
import { publicReportBody, assignBody, closeBody } from './schemas.js';

const sampleMachine = { assetId: 'PAN-PRT-001', name: 'Heidelberg CD102', departmentName: 'Printing', plantName: 'Panchla' };

test('open tickets set the machine status; closing the last one sets it running', () => {
	assert.equal(deriveMachineStatus('Running', [{ type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Idle', [{ type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue' }]), 'Running with issue');
	assert.equal(deriveMachineStatus('Idle', [{ type: 'Issue' }]), 'Idle');
	assert.equal(deriveMachineStatus('Down', [{ type: 'Issue' }]), 'Running with issue');
	// Several open tickets on one machine: any Breakdown keeps it Down.
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue' }, { type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Down', []), 'Running');
	assert.equal(deriveMachineStatus('Running with issue', []), 'Running');
	assert.equal(deriveMachineStatus('Idle', []), 'Idle');
	// Planned maintenance tickets: Under planned maintenance while open; a Breakdown still wins.
	assert.equal(deriveMachineStatus('Running', [{ type: 'Planned maintenance' }]), 'Under planned maintenance');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue' }, { type: 'Planned maintenance' }]), 'Under planned maintenance');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Planned maintenance' }, { type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Under planned maintenance', []), 'Running');
});

test('a planned maintenance ticket is for a plan date still to do', () => {
	const plan = { startDate: '2026-11-01', unit: 'months', every: 1, setAt: new Date('2026-10-30T06:00:00Z') };
	const pending = pendingDueDates(plan, [{ dueDate: '2026-11-01' }], '2026-12-15');
	assert.deepEqual(pending, [{ date: '2026-12-01', missed: true }, { date: '2027-01-01', missed: false }, { date: '2027-02-01', missed: false }]);
	const m = { assetId: 'PAN-PRT-001', pmPlan: plan, pmDone: [{ dueDate: '2026-11-01' }] };
	assert.equal(pmDateFor({ ...m }, 'Issue'), '', 'only for planned maintenance');
	assert.equal(pmDateFor({ assetId: 'X', pmPlan: null }, 'Planned maintenance'), '', 'no plan: nothing to fill');
	assert.throws(() => pmDateFor(m, 'Planned maintenance', '2026-11-01'), /not one of/, 'a date already done');
});

test('downtime minutes and ticket numbers', () => {
	assert.equal(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T11:30:20Z'), 90);
	assert.equal(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T09:00:00Z'), 0);
	assert.equal(minutesBetween(null, new Date()), null);
	assert.equal(formatTicketNo('PAN', 7), 'TK-PAN-0007');
	assert.equal(formatTicketNo('AHM', 12345), 'TK-AHM-12345');
	assert.equal(fmtMinutes(150), '2 h 30 min');
	assert.equal(fmtMinutes(45), '45 min');
	assert.equal(fmtMinutes(120), '2 h');
	assert.equal(fmtMinutes(1500), '1 day 1 h');
});

test('WhatsApp groups come from MAINT_WA_GROUPS, defaulting to the Panchla and Ahmedabad maintenance groups', () => {
	const before = process.env.MAINT_WA_GROUPS;
	try {
		delete process.env.MAINT_WA_GROUPS;
		assert.deepEqual([...waGroups()], [['919830312721-1551352436@g.us', 'PAN'], ['120363407187142375@g.us', 'AHM']]);
		process.env.MAINT_WA_GROUPS = 'PAN=1@g.us; ahm=2@g.us, junk';
		assert.deepEqual([...waGroups()], [['1@g.us', 'PAN'], ['2@g.us', 'AHM']]);
		process.env.MAINT_WA_GROUPS = '';
		assert.equal(waGroups().size, 0);
	} finally {
		if (before === undefined) delete process.env.MAINT_WA_GROUPS; else process.env.MAINT_WA_GROUPS = before;
	}
});

test('MAINT_WA_SEND=off switches WhatsApp sending off; anything else leaves it on', () => {
	const before = process.env.MAINT_WA_SEND;
	try {
		delete process.env.MAINT_WA_SEND;
		assert.equal(waSendEnabled(), true);
		for (const v of ['off', 'OFF', 'false', '0', 'no']) { process.env.MAINT_WA_SEND = v; assert.equal(waSendEnabled(), false, v); }
		process.env.MAINT_WA_SEND = 'on';
		assert.equal(waSendEnabled(), true);
	} finally {
		if (before === undefined) delete process.env.MAINT_WA_SEND; else process.env.MAINT_WA_SEND = before;
	}
});

// ── WhatsApp messages ──

const sampleTicket = {
	ticketNo: 'TK-PAN-0007', assetId: 'PAN-PRT-001', machineName: 'Heidelberg CD102', type: 'Breakdown', problem: 'Feeder jam',
	reportedBy: { name: 'Ramesh', phone: '9830012345' }, reportedAt: new Date('2026-12-02T07:41:00Z'), downtimeMinutes: 80,
};

test('the new-ticket post names the machine, problem, reporter and ticket', () => {
	const text = reportPost({
		machine: sampleMachine, departmentName: 'Printing', plantName: 'Panchla', type: 'Breakdown',
		problem: 'Feeder jam', reporter: { name: 'Ramesh', phone: '9830012345' }, ticketNo: 'TK-PAN-0007',
	});
	assert.equal(text, '🔴 *BREAKDOWN* · PAN-PRT-001\nHeidelberg CD102 (Printing, Panchla)\n*Problem:* Feeder jam\n*Reported by:* Ramesh · 98300 12345\n*Ticket:* TK-PAN-0007');
	assert.match(reportPost({ machine: sampleMachine, type: 'Issue', problem: 'Noise', reporter: { name: 'A' }, ticketNo: 'TK-PAN-0008' }), /^🟡 \*ISSUE\*/);
});

test('the closed post carries the work done and, for a breakdown, the downtime', () => {
	const text = closedPost({ ticket: sampleTicket, departmentName: 'Printing', plantName: 'Panchla', closedBy: 'Sanjib Maity', note: 'Replaced feeder belt' });
	assert.equal(text, '✅ *CLOSED* · PAN-PRT-001\nHeidelberg CD102 (Printing, Panchla)\n*Ticket:* TK-PAN-0007 (Breakdown: Feeder jam)\n*Closed by:* Sanjib Maity\n*Work done:* Replaced feeder belt\n*Downtime:* 1 h 20 min');
	const issue = closedPost({ ticket: { ...sampleTicket, type: 'Issue', downtimeMinutes: null }, closedBy: 'X', note: '' });
	assert.doesNotMatch(issue, /Work done|Downtime/);
});

test('the engineer gets the ticket, when it is due, who assigned it, and a link to it', () => {
	const text = assignedMessage({ ticket: sampleTicket, departmentName: 'Printing', plantName: 'Panchla', assignedBy: 'Manu', target: 'Within 3 days (by 05 Dec)' });
	assert.match(text, /^🔧 \*Ticket assigned to you\* · TK-PAN-0007\nHeidelberg CD102 \(PAN-PRT-001, Printing, Panchla\)\n🔴 Breakdown: Feeder jam\n\*Reported:\* Ramesh · 98300 12345, 02 Dec, 1:11 pm\n\*To be done:\* Within 3 days \(by 05 Dec\)\n\*Assigned by:\* Manu\nOpen it: /);
	assert.match(text, /#\/ticket\/TK-PAN-0007$/);
	assert.equal(dmTo('9830012345'), '919830012345');
	assert.equal(dmTo(''), '');
	assert.equal(dmTo('12345'), '');
});

test('the report form needs a type, a problem, a name and a valid mobile', () => {
	const ok = publicReportBody.parse({ type: 'Issue', problem: ' Belt slipping ', name: 'Ramesh', mobile: '+91 98300-12345' });
	assert.deepEqual(ok, { type: 'Issue', problem: 'Belt slipping', pmDueDate: '', name: 'Ramesh', mobile: '9830012345' });
	assert.equal(publicReportBody.parse({ type: 'Planned maintenance', problem: 'Monthly service', pmDueDate: '2026-12-01', name: 'Ramesh', mobile: '9830012345' }).pmDueDate, '2026-12-01');
	assert.equal(publicReportBody.safeParse({ type: 'Issue', problem: 'Belt', name: 'R', mobile: '9830012345' }).success, false);
	assert.equal(publicReportBody.safeParse({ type: 'Issue', problem: 'Belt', name: 'Ramesh', mobile: '12345' }).success, false);
	assert.equal(publicReportBody.safeParse({ type: 'Other', problem: 'Belt', name: 'Ramesh', mobile: '9830012345' }).success, false);
	assert.equal(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), true);
	assert.equal(isJpeg(Buffer.from('GIF89a')), false);
});

test('targets: due at the end of the day in India, N days after assigning', () => {
	// 2 Dec 2026, 1:13 pm IST.
	const at = new Date('2026-12-02T07:43:00Z');
	assert.equal(dueAtFor('same-day', at).toISOString(), '2026-12-02T18:29:59.999Z');
	assert.equal(dueAtFor('3-days', at).toISOString(), '2026-12-05T18:29:59.999Z');
	assert.equal(dueAtFor('7-days', at).toISOString(), '2026-12-09T18:29:59.999Z');
	assert.equal(dueAtFor('over-7-days', at), null);
	assert.equal(dueAtFor('nonsense', at), null);
	// 11:50 pm IST is still the same day; 12:10 am is the next.
	assert.equal(dueAtFor('same-day', new Date('2026-12-02T18:20:00Z')).toISOString(), '2026-12-02T18:29:59.999Z');
	assert.equal(dueAtFor('same-day', new Date('2026-12-02T18:40:00Z')).toISOString(), '2026-12-03T18:29:59.999Z');
	assert.equal(targetLabel('3-days'), 'Within 3 days');
	// A picked date: due by the end of that day, India time.
	assert.equal(dueAtFor('date', at, '2026-12-10').toISOString(), '2026-12-10T18:29:59.999Z');
	assert.equal(dueAtFor('date', at, ''), null);
	assert.equal(targetLabel('date', dueAtFor('date', at, '2026-12-10')), 'By 10 Dec');
	assert.equal(assignBody.safeParse({ target: 'date' }).success, false, 'a specific date needs the date');
	assert.equal(assignBody.parse({ target: 'date', targetDate: '2026-12-10' }).targetDate, '2026-12-10');
	assert.equal(targetText('Within 3 days', dueAtFor('3-days', at)), 'Within 3 days (by 05 Dec)');
	assert.equal(targetText('Same day', dueAtFor('same-day', at), { sameDay: true }), 'Same day (today, 02 Dec)');
	assert.equal(targetText('More than 7 days', null), 'More than 7 days');
});

test('assigning needs a target; the person is checked by ticket type; closing needs no note', () => {
	const id = '0123456789abcdef01234567';
	assert.deepEqual(assignBody.parse({ userId: id, target: '3-days' }), { userId: id, target: '3-days' });
	assert.equal(assignBody.safeParse({ userId: id }).success, false);
	assert.equal(assignBody.safeParse({ userId: id, target: '2-days' }).success, false);
	// No person: allowed by the body, refused by the service unless it is planned maintenance.
	assert.deepEqual(assignBody.parse({ target: 'same-day' }), { userId: '', target: 'same-day' });
	assert.equal(assignBody.safeParse({ userId: 'nobody', target: 'same-day' }).success, false);
	assert.deepEqual(closeBody.parse({}), { note: '' });
	assert.deepEqual(closeBody.parse({ note: ' Belt changed ' }), { note: 'Belt changed' });
	assert.equal(fmtMinutes(90), '1 h 30 min');
});

// ── QR labels as a PDF ──

import { buildLabelsPdf, LAYOUTS, latin1, qrPath } from './services/labels-pdf.js';

test('label layouts fit on A4', () => {
	for (const [name, L] of Object.entries(LAYOUTS)) {
		const right = L.left + L.cols * L.w + (L.cols - 1) * L.gapX;
		const bottom = L.top + L.rows * L.h + (L.rows - 1) * L.gapY;
		assert.ok(right <= 210 - 5, `${name} too wide: ${right}`);
		assert.ok(bottom <= 297 - 5, `${name} too tall: ${bottom}`);
	}
	assert.equal(LAYOUTS.small.cols * LAYOUTS.small.rows, 21);
	assert.equal(LAYOUTS.large.cols * LAYOUTS.large.rows, 6);
});

test('label text keeps to what the PDF fonts can draw; the QR is a square of modules', () => {
	assert.equal(latin1('PAN–BND “1” ✓ সমস্যা'), 'PAN-BND "1"  ');
	const { d, modules } = qrPath('https://cdcapi.onrender.com/m/PAN-PRT-001');
	assert.ok(modules >= 23 && modules <= 35);
	assert.match(d, /^M\d+ \d+h1v1h-1z/);
});

test('the label PDF has one A4 page per 21 small or 6 large labels', async () => {
	const ms = Array.from({ length: 23 }, (_, i) => ({ assetId: `PAN-BND-${String(i + 1).padStart(3, '0')}`, name: `Machine ${i + 1}`, plantName: 'Panchla', departmentName: 'Binding' }));
	const { PDFDocument } = await import('pdf-lib');
	const small = await PDFDocument.load(await buildLabelsPdf(ms, 'small'));
	assert.equal(small.getPageCount(), 2);
	const [w, h] = [small.getPage(0).getWidth(), small.getPage(0).getHeight()];
	assert.ok(Math.abs(w - 595.28) < 0.5 && Math.abs(h - 841.89) < 0.5, `${w}×${h}`);
	const large = await PDFDocument.load(await buildLabelsPdf(ms, 'large'));
	assert.equal(large.getPageCount(), 4);
});

test('the engineer is told when someone else closes or cancels their ticket', () => {
	const closed = stoppedMessage({ ticket: sampleTicket, departmentName: 'Printing', plantName: 'Panchla', kind: 'closed', by: 'Samagni', note: 'Fixed by vendor' });
	assert.equal(closed, '✅ *Your ticket was closed* · TK-PAN-0007\nHeidelberg CD102 (PAN-PRT-001, Printing, Panchla)\n🔴 Breakdown: Feeder jam\n*Closed by:* Samagni\n*Work done:* Fixed by vendor\nNo more work is needed on it.');
	const cancelled = stoppedMessage({ ticket: { ...sampleTicket, type: 'Issue' }, kind: 'cancelled', by: 'Samagni', note: 'Reported twice' });
	assert.match(cancelled, /^❌ \*Your ticket was cancelled\* · TK-PAN-0007\n/);
	assert.match(cancelled, /\*Cancelled by:\* Samagni\n\*Reason:\* Reported twice\n/);
	assert.doesNotMatch(stoppedMessage({ ticket: sampleTicket, kind: 'closed', by: 'X' }), /Work done/);
});

// ── the module's own WhatsApp number ──

import { waPhoneId } from './config.js';
import { senderFor } from '../whatsapp-monitor/maytapi/client.js';

test('maintenance messages go out from MAINT_MAYTAPI_PHONE_ID when it is set', async () => {
	const before = process.env.MAINT_MAYTAPI_PHONE_ID;
	const realFetch = globalThis.fetch;
	const seen = [];
	globalThis.fetch = async (url, init) => {
		seen.push({ url: String(url), body: JSON.parse(init.body) });
		return new Response(JSON.stringify({ success: true }), { status: 200 });
	};
	try {
		process.env.MAINT_MAYTAPI_PHONE_ID = ' 47493 ';
		assert.equal(waPhoneId(), '47493');
		const s = senderFor(waPhoneId());
		await s.sendMessage('919830312721-1551352436@g.us', 'hello');
		await s.sendMedia('919800000002', 'https://x/y.jpg', 'cap');
		assert.match(seen[0].url, /\/47493\/sendMessage$/);
		assert.deepEqual(seen[0].body, { to_number: '919830312721-1551352436@g.us', type: 'text', message: 'hello' });
		assert.deepEqual(seen[1].body, { to_number: '919800000002', type: 'media', message: 'https://x/y.jpg', text: 'cap' });
		delete process.env.MAINT_MAYTAPI_PHONE_ID;
		assert.equal(waPhoneId(), '');
		await senderFor(waPhoneId()).sendMessage('x', 'y');
		assert.doesNotMatch(seen[2].url, /\/47493\//, 'falls back to the monitor phone');
	} finally {
		globalThis.fetch = realFetch;
		if (before === undefined) delete process.env.MAINT_MAYTAPI_PHONE_ID; else process.env.MAINT_MAYTAPI_PHONE_ID = before;
	}
});

// ── maintenance plans ──

import ExcelJS from 'exceljs';
import { addMonths, dueDatesBetween, isDueDate, pmSummary, planLabel, monthsBetween, monthTab, isYmd } from './services/pm-dates.js';
import { pmWorkbook } from './services/pm-plan.js';
import { pmPlanBody, pmQuery } from './schemas.js';

test('month plans keep the day, or the month end when the month is shorter', () => {
	assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
	assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
	assert.equal(addMonths('2027-11-15', 3), '2028-02-15');
	const plan = { startDate: '2027-01-31', unit: 'months', every: 1 };
	// Worked out from the start each time, so it returns to the 31st.
	assert.deepEqual(dueDatesBetween(plan, '2027-01-01', '2027-04-30'), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
	assert.deepEqual(dueDatesBetween({ startDate: '2027-01-01', unit: 'months', every: 3 }, '2027-03-01', '2027-12-31'), ['2027-04-01', '2027-07-01', '2027-10-01']);
	assert.deepEqual(dueDatesBetween({ startDate: '2027-01-01', unit: 'months', every: 12 }, '2027-02-01', '2028-01-31'), ['2028-01-01']);
	assert.deepEqual(dueDatesBetween(plan, '2026-01-01', '2026-12-31'), [], 'nothing before the start');
});

test('day plans fall several times in a month', () => {
	const plan = { startDate: '2027-01-01', unit: 'days', every: 10 };
	assert.deepEqual(dueDatesBetween(plan, '2027-01-01', '2027-01-31'), ['2027-01-01', '2027-01-11', '2027-01-21', '2027-01-31']);
	assert.deepEqual(dueDatesBetween(plan, '2027-02-01', '2027-02-28'), ['2027-02-10', '2027-02-20']);
	assert.ok(isDueDate(plan, '2027-02-10'));
	assert.ok(!isDueDate(plan, '2027-02-11'));
	assert.equal(planLabel(plan), 'Every 10 days');
	assert.equal(planLabel({ unit: 'months', every: 1 }), 'Every month');
	assert.equal(planLabel({ unit: 'months', every: 6 }), 'Every 6 months');
});

test('the summary gives the next undone date and counts missed ones since the plan was saved', () => {
	const plan = { startDate: '2027-01-01', unit: 'months', every: 1, setAt: new Date('2026-12-20T06:00:00Z') };
	const s = pmSummary(plan, [{ dueDate: '2027-01-01', doneOn: '2027-01-02' }], '2027-03-15');
	assert.equal(s.nextDue, '2027-04-01');
	assert.equal(s.overdue, 2, 'Feb and Mar not done');
	assert.equal(s.oldestOverdue, '2027-02-01');
	assert.equal(s.lastDoneOn, '2027-01-02');
	// A plan saved today with a start in the past: the earlier dates are not "missed".
	const late = pmSummary({ ...plan, setAt: new Date('2027-03-10T06:00:00Z') }, [], '2027-03-15');
	assert.equal(late.overdue, 0);
	assert.equal(late.nextDue, '2027-04-01');
	assert.equal(pmSummary(null), null);
});

test('plan and export requests are checked', () => {
	assert.deepEqual(pmPlanBody.parse({ plan: { startDate: '2027-01-01', unit: 'days', every: '90' } }).plan, { startDate: '2027-01-01', unit: 'days', every: 90 });
	assert.equal(pmPlanBody.parse({ plan: null }).plan, null);
	assert.throws(() => pmPlanBody.parse({ plan: { startDate: '2027-02-30', unit: 'months', every: 1 } }));
	assert.throws(() => pmPlanBody.parse({ plan: { startDate: '2027-01-01', unit: 'weeks', every: 1 } }));
	assert.throws(() => pmPlanBody.parse({ plan: { startDate: '2027-01-01', unit: 'days', every: 0 } }));
	assert.throws(() => pmQuery.parse({ from: '2027-01', to: '2028-06' }), 'at most 12 months');
	assert.throws(() => pmQuery.parse({ from: '2027-05', to: '2027-01' }));
	assert.ok(!isYmd('2027-13-01'));
	assert.deepEqual(monthsBetween('2026-11', '2027-02'), ['2026-11', '2026-12', '2027-01', '2027-02']);
	assert.equal(monthTab('2027-01'), 'Jan 27');
	assert.ok(can('admin', 'planMaintenance') && !can('coordinator', 'planMaintenance'));
	assert.ok(can('engineer', 'recordMaintenance') && !can('operator', 'recordMaintenance'));
});

test('the export is the plant plan sheet: one tab per month, departments apart, actual date filled', async () => {
	const row = (assetId, name, departmentCode, dueDate, doneOn = null) => ({ assetId, name, plant: 'PAN', departmentCode, dueDate, doneOn });
	const rows = [
		row('PAN-PRT-001', 'HEIDELBERG CD 102 (1)', 'PRT', '2027-01-27', '2027-01-28'),
		row('PAN-PRT-002', 'HEIDELBERG SM 102 8 COLOR', 'PRT', '2027-01-07'),
		row('PAN-CUT-001', 'POLAR 115E', 'CUT', '2027-01-06'),
		row('PAN-CUT-001', 'POLAR 115E', 'CUT', '2027-01-16'),
	];
	const machines = [{ assetId: 'PAN-CUT-001', name: 'POLAR 115E', plant: 'PAN', departmentCode: 'CUT', pmPlan: { startDate: '2027-01-06', unit: 'days', every: 10 }, pmDone: [] }];
	const buf = await pmWorkbook({ plants: ['PAN'], from: '2027-01', to: '2027-02', rows, machines, departments: new Map([['CUT', { name: 'Cutting' }]]) });
	const wb = new ExcelJS.Workbook();
	await wb.xlsx.load(buf);
	assert.deepEqual(wb.worksheets.map((w) => w.name), ['Jan 27', 'Feb 27', 'All plans']);
	const ws = wb.getWorksheet('Jan 27');
	assert.equal(ws.getCell('A1').value, 'CDC PRINTERS PVT. LTD.');
	assert.match(ws.getCell('A2').value, /Panchla/);
	assert.equal(ws.getCell('A4').value, 'MONTHLY MAINTENANCE PLAN - January 2027');
	assert.deepEqual(ws.getRow(5).values.slice(1), ['SL NO.', 'Machine No', 'MACHINE DETAILS', 'DATE', 'ACTUAL DATE']);
	assert.deepEqual(ws.getRow(6).values.slice(1, 4), [1, 'PAN-PRT-001', 'HEIDELBERG CD 102 (1)']);
	assert.equal(ws.getCell('D6').value.toISOString().slice(0, 10), '2027-01-27');
	assert.equal(ws.getCell('E6').value.toISOString().slice(0, 10), '2027-01-28');
	assert.equal(ws.getCell('E7').value, null, 'not done yet');
	assert.equal(ws.getCell('A8').value, null, 'blank row between departments');
	assert.deepEqual([ws.getCell('A9').value, ws.getCell('A10').value], [3, 4]);
	assert.equal(wb.getWorksheet('Feb 27').getCell('C6').value, 'No maintenance planned this month');
	assert.equal(wb.getWorksheet('All plans').getCell('F2').value, 'Every 10 days');
	const pics = ws.getImages();
	assert.equal(pics.length, 1, 'the company logo is on each month sheet');
	assert.equal(Math.floor(pics[0].range.tl.nativeRow), 0, 'in the first row, with the company name');
});

// ── purchase orders ─────────────────────────────────────────────────────

const PO_298 = {
	poNo: 'PO/CDC-K/298/26-27', plant: 'PAN', date: '2026-12-02',
	supplier: { name: 'ALEX PRINTING MACHINERY SERVICES', address1: 'BF-72, FIRST FLOOR', address2: 'JANAKPURI', city: 'New Delhi', state: 'Delhi', pin: '110058', gstin: '07ATJPB2454P1ZF' },
	billTo: PO_PLANTS.PAN.addresses[0].text, shipTo: PO_PLANTS.PAN.addresses[1].text,
	lines: [{ lineNo: 1, description: 'Worm Gear', qty: 2, unit: 'Pcs', rate: 810 }],
	discount: 0, packing: 0, freight: 500, cgst: 0, sgst: 0, igst: 18,
	paymentTerms: '', deliveryTerms: '', otherTerms: 'PI NO. AL-QU/26-27/120 Dated 02-12-2026',
};

test('PO numbers and financial years follow the register', () => {
	assert.equal(fyOf('2026-12-02'), '26-27');
	assert.equal(fyOf('2027-03-31'), '26-27');
	assert.equal(fyOf('2027-04-01'), '27-28');
	assert.equal(formatPoNo('CDC-K', 299, '26-27'), 'PO/CDC-K/299/26-27');
	assert.deepEqual(parsePoNo('PO/CDC-K/298/26-27'), { series: 'CDC-K', seq: 298, fy: '26-27' });
	assert.equal(parsePoNo('PO 298'), null);
});

test('PO sums are the register sheet\'s: GST on basic − discount + packing + freight, total to the rupee', () => {
	const t = poTotals(PO_298);
	assert.deepEqual([t.basic, t.taxable, t.igst, t.total], [1620, 2120, 381.6, 2502]);
	const local = poTotals({ lines: [{ qty: 3, rate: 99.71 }], discount: 10, packing: 20, freight: 0, cgst: 9, sgst: 9 });
	assert.deepEqual([local.basic, local.taxable, local.cgst, local.sgst, local.total], [299.13, 309.13, 27.82, 27.82, 365]);
	assert.deepEqual(gstSplit(18, 'West Bengal', 'West Bengal'), { cgst: 9, sgst: 9, igst: 0 });
	assert.deepEqual(gstSplit(18, 'New Delhi', 'West Bengal'), { cgst: 0, sgst: 0, igst: 18 });
	assert.equal(inr(303242.4), '3,03,242.40');
	assert.equal(inr(810), '810.00');
});

test('amounts in words are Indian style, as on the printed PO', () => {
	assert.equal(rupeesInWords(2502), 'Rupees Two Thousand Five Hundred Two Only');
	assert.equal(rupeesInWords(357826), 'Rupees Three Lakh Fifty Seven Thousand Eight Hundred Twenty Six Only');
	assert.equal(rupeesInWords(32900000), 'Rupees Three Crore Twenty Nine Lakh Only');
	assert.equal(rupeesInWords(100), 'Rupees One Hundred Only');
});

test('a PO is Open, Part billed or Closed (by hand, or fully billed)', () => {
	const po = (billed, closed = false) => ({ closed, lines: [{ qty: 2, billedQty: billed[0] }, { qty: 1, billedQty: billed[1] }] });
	assert.equal(poStatus(po([0, 0])), 'Open');
	assert.equal(poStatus(po([1, 0])), 'Part billed');
	assert.equal(poStatus(po([2, 1])), 'Closed', 'fully billed closes it');
	assert.equal(poStatus(po([1, 0], true)), 'Closed');
	assert.equal(poStatus({ ...po([2, 1]), reopened: true }), 'Part billed', 'a reopened fully billed PO stays open');
	assert.equal(poStatus({ ...po([2, 1], true), reopened: true }), 'Closed', 'until closed by hand');
});

test('the register is read into suppliers and POs; invoiced lines count as billed', () => {
	const head = ['PO Sl No', 'PO No', 'PO DATE', 'SUPPLIER', 'ADDRESS1', 'ADDRESS2', 'ADDRESS3', 'CITY', 'STATE', 'PIN', 'GSTIN', 'BILL TO', 'SHIP TO', 'ITEM', 'Qty', 'UoM', 'Rate',
		'Discount', 'Packing Charges', 'Freight', 'CGST Tax Rate', 'SGST Tax Rate', 'IGST Tax Rate', 'Delivery Terms', 'Payment Terms', 'Special Instructions', 'Invoice No'];
	const row = (o) => head.map((h) => o[h] ?? '');
	const data = [head.map((_, i) => String(i)), head,
		row({ 'PO No': 'PO/CDC-K/2/26-27', 'PO DATE': 46113, SUPPLIER: 'JSR Instruments', STATE: 'Uttarakhand', PIN: 247667, ITEM: 'BLADE FOR ROUND CUTTER', Qty: 6, UoM: 'Pcs', Rate: 150, Freight: 125, 'IGST Tax Rate': 0.18, 'Invoice No': 'JSR/2410' }),
		row({ 'PO No': 'PO/CDC-K/2/26-27', ITEM: 'PAD FOR THE CUTTER', Qty: 2, UoM: 'Pcs', Rate: 550 }),
		row({ ITEM: 'SPARE PAD', Qty: 1, UoM: 'Pcs', Rate: 10 }),
		row({ 'PO No': 'PO/CDC-K/3/26-27', 'PO DATE': 46113, SUPPLIER: 'Joy Pack (India) Pvt Ltd', STATE: 'Delhi', ITEM: 'Punching Roller', Qty: 4, UoM: 'Nos', Rate: 750, 'CGST Tax Rate': 0.09, 'SGST Tax Rate': 0.09 }),
		row({ 'PO No': 'PO/CDC-K/202/26-27', 'PO DATE': 46274, SUPPLIER: 'RobotJet Co., Ltd', CITY: 'Beijing City', ITEM: 'Digital Book Edge Printer', Qty: 1, UoM: 'Set', Rate: 22000 }),
		row({ 'PO No': 'PO/XYZ/1/26-27', 'PO DATE': 46113, SUPPLIER: 'X', ITEM: 'Y', Qty: 1, UoM: 'Nos', Rate: 1 }),
	];
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(data), 'PO Data');
	XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Client', 'ADDRESS1', 'ADDRESS2', 'ADDRESS3', 'CITY', 'STATE', 'PIN', 'GSTIN'], ['JSR INSTRUMENTS', '711/87', '', '', 'Haridwar', 'Uttarakhand', 247667, '05AAEFJ7572J2Z2']]), 'Supplier Master');
	const r = parseRegister(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
	assert.equal(r.suppliers.length, 3, 'JSR once (master and PO rows are the same supplier), Joy Pack, RobotJet');
	assert.equal(r.suppliers.find((s) => /jsr/i.test(s.name)).gstin, '05AAEFJ7572J2Z2');
	assert.deepEqual(r.pos.map((p) => p.poNo), ['PO/CDC-K/2/26-27', 'PO/CDC-K/3/26-27', 'PO/CDC-K/202/26-27']);
	assert.deepEqual(r.pos.map((p) => p.currency), ['INR', 'INR', 'USD'], 'no state, PIN, GSTIN or GST: a supplier abroad');
	const p2 = r.pos[0];
	assert.equal(p2.date, '2026-04-01');
	assert.equal(p2.lines.length, 3, 'a row with a blank PO No belongs to the PO above');
	assert.deepEqual(p2.lines.map((l) => l.billedQty), [6, 0, 0]);
	assert.deepEqual([p2.igst, p2.freight, p2.supplier.pin], [18, 125, '247667']);
	assert.deepEqual([r.pos[1].cgst, r.pos[1].sgst], [9, 9]);
	assert.equal(r.problems.length, 1);
	assert.match(r.problems[0], /XYZ/);
});

test('the PO page builds, with the live-location links', async () => {
	const pdf = await buildPoPdf(PO_298);
	const doc = await PDFDocument.load(pdf);
	assert.equal(doc.getPageCount(), 1);
	const annots = doc.getPage(0).node.Annots();
	const urls = Array.from({ length: annots.size() }, (_, i) => annots.lookup(i).lookup(PDFName.of('A')).lookup(PDFName.of('URI')).decodeText());
	assert.deepEqual(urls, [PO_PLANTS.PAN.addresses[0].mapUrl, PO_PLANTS.PAN.addresses[1].mapUrl]);
	const many = { ...PO_298, lines: Array.from({ length: 45 }, (_, i) => ({ lineNo: i + 1, description: `Part ${i + 1} with a fairly long description that wraps onto a second line`, qty: 1, unit: 'Nos', rate: 10 })) };
	assert.ok((await PDFDocument.load(await buildPoPdf(many))).getPageCount() >= 2, 'a long PO runs on to more pages');
	assert.equal(poDate('2026-12-02'), '2-Dec-2026');
});

test('stock types: Spare Part and Electronics always, Chemical and General Goods when ticked', () => {
	assert.ok(!PO_TYPE_CODES.includes('Electrical'), 'Electrical is part of Electronics');
	assert.ok(poTypeKeepsStock('Spare Part') && poTypeKeepsStock('Electronics'));
	assert.ok(!poTypeKeepsStock('Chemical') && poTypeKeepsStock('Chemical', true));
	assert.ok(!poTypeKeepsStock('General Goods') && poTypeKeepsStock('General Goods', true));
	assert.ok(!poTypeKeepsStock('Repairing Charge', true) && !poTypeKeepsStock('Piping & Fittings'));
});

test('a USD PO reads like the USD sheet of the register', async () => {
	assert.equal(dollarsInWords(22000), 'USD Twenty Two Thousand');
	assert.equal(dollarsInWords(1250300), 'USD One Million Two Hundred Fifty Thousand Three Hundred');
	assert.equal(usd(1234567.5), '1,234,567.50');
	const po = { ...PO_298, currency: 'USD', igst: 0, freight: 0, supplier: { name: 'RobotJet Co., Ltd', city: 'Beijing City' }, lines: [{ lineNo: 1, description: 'Digital Book Edge Printer', qty: 1, unit: 'Set', rate: 22000 }] };
	assert.equal(poTotals(po).total, 22000);
	assert.equal((await PDFDocument.load(await buildPoPdf(po))).getPageCount(), 1);
	assert.equal(PO_PLANTS.AHM.gstin, '24AABCC2946B1Z8');
	assert.ok(PO_PLANTS.AHM.ready && PO_PLANTS.AHM.addresses.length === 1);
});

// ── bills ───────────────────────────────────────────────────────────────

test('a bill line is matched only at 95 or more and when the checks agree', () => {
	const lines = [
		{ description: 'Worm Gear', qty: 2, rate: 810 },
		{ description: 'Worm Gear', qty: 1, rate: 900 },
		{ description: 'Gripper spring', qty: 4, rate: 100 },
		{ description: 'Service visit', qty: 1, rate: 3000 },
		{ description: 'Roller', qty: 1, rate: 50 },
		{ description: 'Belt', qty: 1, rate: 10 },
	];
	const candidates = new Map([
		['PO/CDC-K/298/26-27#1', { poNo: 'PO/CDC-K/298/26-27', line: 1, qtyPending: 2, rate: 810, assetId: '', machineName: '' }],
		['PO/CDC-K/299/26-27#2', { poNo: 'PO/CDC-K/299/26-27', line: 2, qtyPending: 4, rate: 125.5, assetId: 'PAN-PRT-001', machineName: 'CD 102' }],
	]);
	const machines = new Map([['PAN-PRT-001', 'CD 102']]);
	const out = decideMatches(lines, [
		{ line: 1, poNo: 'PO/CDC-K/298/26-27', poLine: 1, assetId: 'PAN-PRT-001', confidence: 98, reason: 'same item' },
		{ line: 2, poNo: 'PO/CDC-K/298/26-27', poLine: 1, confidence: 97, reason: 'same item again' },
		{ line: 3, poNo: 'PO/CDC-K/299/26-27', poLine: 2, confidence: 90, reason: 'probably' },
		{ line: 4, assetId: 'pan-prt-001', confidence: 96, reason: 'bill names CD 102' },
		{ line: 5, poNo: 'PO/CDC-K/1/26-27', poLine: 1, confidence: 99, reason: 'made up' },
		{ line: 6, assetId: 'PAN-XYZ-009', confidence: 99, reason: 'not a machine here' },
	], candidates, machines);
	assert.deepEqual(out.map((x) => [x.kind, x.applied]), [['po', true], ['po', false], ['po', false], ['machine', true], ['', false], ['', false]]);
	assert.match(out[1].flags.join(), /More than the PO has pending \(0 left\)/, 'the first line already took the 2 pending');
	assert.match(out[1].flags.join(), /above the PO rate/);
	assert.equal(out[2].applied, false, '90 is not sure enough');
	assert.equal(out[3].assetId, 'PAN-PRT-001');
	assert.equal(out[0].assetId, 'PAN-PRT-001', 'a PO line with no machine takes the one the bill names');
	assert.equal(out[2].assetId, 'PAN-PRT-001', "a PO line's own machine stays"); 
	assert.match(out[4].reason, /not one of this supplier's pending lines/);
});

test('a line discount lowers the amount and the rate compared with the PO', () => {
	const l = { qty: 4, rate: 2500, discPct: 10, amount: 9000 };
	assert.equal(lineNet(l), 9000);
	assert.equal(netRate(l), 2250);
	const c = billChecks({ lines: [l], cgst: 810, sgst: 810, total: 10620 });
	assert.deepEqual([c.lineSum, c.badLines, c.totalOk], [9000, 0, true]);
	const cand = new Map([['PO/CDC-K/9/26-27#1', { poNo: 'PO/CDC-K/9/26-27', line: 1, qtyPending: 4, rate: 2300 }]]);
	const [ok] = decideMatches([l], [{ line: 1, poNo: 'PO/CDC-K/9/26-27', poLine: 1, confidence: 97, reason: 'same' }], cand, new Map());
	assert.equal(ok.flags.length, 0, '2500 less 10% = 2250 is not above the PO rate 2300');
	const [high] = decideMatches([{ ...l, discPct: 0, amount: 10000 }], [{ line: 1, poNo: 'PO/CDC-K/9/26-27', poLine: 1, confidence: 97, reason: 'same' }], cand, new Map());
	assert.match(high.flags.join(), /above the PO rate 2300/);
});

test('bill sums: lines, charges and taxes against the total', () => {
	const ok = billChecks({ lines: [{ qty: 2, rate: 810, amount: 1620 }], freight: 500, igst: 381.6, roundOff: 0.4, total: 2502 });
	assert.deepEqual([ok.lineSum, ok.taxable, ok.totalOk, ok.badLines], [1620, 2120, true, 0]);
	const off = billChecks({ lines: [{ qty: 2, rate: 810, amount: 1700 }], total: 1620 });
	assert.equal(off.totalOk, false);
	assert.equal(off.badLines, 1);
	assert.equal(billKeyOf(' al/26-27 / 0120 '), 'AL26270120');
});

// ── stock ───────────────────────────────────────────────────────────────

test('stock register: opening, in, out, adjust, closing per part for a period', () => {
	const m = (itemCode, date, kind, qty, cancelled = false) => ({ itemCode, itemName: itemCode, unit: 'Nos', date, kind, qty, cancelled });
	const rows = registerRows([
		m('IT-0001', '2026-12-03', 'opening', 10),
		m('IT-0001', '2026-12-05', 'in', 5),
		m('IT-0001', '2026-12-06', 'out', -3),
		m('IT-0001', '2026-12-07', 'out', -1, true),
		m('IT-0001', '2027-01-02', 'out', -2),
		m('IT-0002', '2026-11-20', 'in', 4),
		m('IT-0002', '2026-12-10', 'adjust', -1),
	], '2026-12-01', '2026-12-31');
	const a = rows.find((r) => r.itemCode === 'IT-0001');
	const b = rows.find((r) => r.itemCode === 'IT-0002');
	assert.deepEqual([a.opening, a.in, a.out, a.adjust, a.closing], [10, 5, 3, 0, 12], 'cancelled and later moves left out');
	assert.deepEqual([b.opening, b.in, b.out, b.adjust, b.closing], [4, 0, 0, -1, 3], 'November stock is December\'s opening');
	const jan = registerRows([m('IT-0001', '2026-12-03', 'opening', 10), m('IT-0001', '2026-12-06', 'out', -3), m('IT-0001', '2027-01-02', 'out', -2)], '2027-01-01', '2027-01-31')[0];
	assert.deepEqual([jan.opening, jan.out, jan.closing], [7, 2, 5]);
	assert.deepEqual(monthOf('2027-02-14'), { from: '2027-02-01', to: '2027-02-28' });
});

// ── a bill as one PDF ──

test('bill PDF: the mapping page, then each photo on its own page; a bad file gets a note', async () => {
	const { buildBillPdf } = await import('./services/bill-pdf.js');
	const { default: sharp } = await import('sharp');
	const { PDFDocument } = await import('pdf-lib');
	const tall = await sharp({ create: { width: 600, height: 900, channels: 3, background: '#fff' } }).png().toBuffer();
	const wide = await sharp({ create: { width: 900, height: 500, channels: 3, background: '#eee' } }).webp().toBuffer();
	const bill = {
		billId: 'BL-PAN-0099', plantName: 'Panchla', status: 'submitted', supplierName: 'Test Supplier', billNo: 'T/1', billDate: '2026-12-01', currency: 'INR', total: 1180,
		submittedBy: 'Akash', submittedAt: new Date(), grnNos: ['GR-PAN-0009'], supplier: { gstin: '19AAAAA0000A1Z5' },
		lines: [
			{ lineNo: 1, description: 'Bearing 6205', qty: 2, unit: 'NOS', rate: 500, discPct: 0, amount: 1000, map: { kind: 'po', poNo: 'PO/CDC-K/1/26-27', poLine: 1, assetId: 'PAN-PRT-001', machineName: 'Heidelberg' } },
			{ lineNo: 2, description: 'Not mapped line', qty: 1, unit: '', rate: 0, amount: 0, map: null },
		],
		igst: 180, checks: { lineSum: 1000 },
	};
	const pdf = await buildBillPdf(bill, [
		{ name: 'p1.png', type: 'image/png', buffer: tall },
		{ name: 'p2.webp', type: 'image/webp', buffer: wide },
		{ name: 'broken.jpg', type: 'image/jpeg', buffer: Buffer.from('not an image') },
	]);
	const doc = await PDFDocument.load(pdf);
	assert.equal(doc.getPageCount(), 4, 'mapping page + 2 photos + a note for the bad file');
	const [, p1, p2] = doc.getPages();
	assert.ok(p1.getHeight() > p1.getWidth(), 'a tall photo on a portrait page');
	assert.ok(p2.getWidth() > p2.getHeight(), 'a wide photo on a landscape page');
});

test('bill PDF: the PO date is under the PO number', async () => {
	const { wentTo } = await import('./services/bill-pdf.js');
	const l = { map: { kind: 'po', poNo: 'PO/CDC-K/355/26-27', poLine: 1, assetId: 'GENERAL', machineName: 'General (not for one machine)' } };
	assert.deepEqual(wentTo(l, { 'PO/CDC-K/355/26-27': '2026-12-09' }), [['PO/CDC-K/355/26-27 line 1', true], ['PO date: 9 Dec 2026', false], ['General (not for one machine)', false]]);
	// PO not found: no date line
	assert.equal(wentTo(l).length, 2);
	assert.deepEqual(wentTo({ map: null }), [['not mapped', false]]);
});

import { poBody, billSaveBody } from './schemas.js';

test('a PO or bill line can be for General instead of a machine', () => {
	const po = (assetId) => poBody.safeParse({ plant: 'PAN', date: '2026-12-01', type: 'Repairing Charge', supplierId: 'a'.repeat(24), billTo: 'x', shipTo: 'x',
		lines: [{ description: 'Hand tools', assetId, qty: 1, unit: 'Nos', rate: 10 }] });
	assert.equal(po('general').data.lines[0].assetId, 'GENERAL');
	assert.equal(po('PAN-PR-001').data.lines[0].assetId, 'PAN-PR-001');
	assert.equal(po('').data.lines[0].assetId, '');
	assert.equal(po('NOT-A-MACHINE').success, false);
	const map = (m) => billSaveBody.safeParse({ lines: [{ description: 'x', qty: 1, rate: 1, map: m }] });
	assert.equal(map({ kind: 'machine', assetId: 'GENERAL' }).success, true);
	assert.equal(map({ kind: 'machine', assetId: '' }).success, false);
	assert.equal(map({ kind: 'po', poNo: 'PO/CDC-K/2/26-27', poLine: 1, assetId: 'GENERAL' }).success, true);
});

import { nameLoginKey } from './config.js';
import { viewOnlyGuard } from './auth.js';

test('view-only: signs in by name, can look but not change', () => {
	assert.equal(nameLoginKey('  Ravi   Kumar '), 'name:ravi kumar');
	const run = (role, method, path) => {
		let err = null;
		viewOnlyGuard({ mt: { user: { role } }, method, path }, null, (e) => { err = e || null; });
		return err ? err.code : 'ok';
	};
	assert.equal(run('viewer', 'GET', '/pos'), 'ok');
	assert.equal(run('viewer', 'POST', '/tickets/export'), 'ok');
	assert.equal(run('viewer', 'POST', '/me/pin'), 'ok');
	assert.equal(run('viewer', 'POST', '/tickets/TK-PAN-0001/close'), 'VIEW_ONLY');
	assert.equal(run('viewer', 'PUT', '/machines/PAN-PRT-001'), 'VIEW_ONLY');
	assert.equal(run('viewer', 'DELETE', '/machines/PAN-PRT-001/pm-done/2026-12-01'), 'VIEW_ONLY');
	assert.equal(run('admin', 'POST', '/pos'), 'ok');
});

test('MIS weeks run Monday to Sunday, India time', () => {
	// Monday 7 Dec 2026, 00:10 IST is still that week; Sunday 6 Dec 23:50 IST is the week before.
	assert.equal(weekStart(new Date('2026-12-06T18:40:00Z')).toISOString(), '2026-12-06T18:30:00.000Z');
	assert.equal(weekStart(new Date('2026-12-06T18:20:00Z')).toISOString(), '2026-11-29T18:30:00.000Z');
	assert.equal(weekStart(new Date('2026-12-09T10:00:00Z')).toISOString(), '2026-12-06T18:30:00.000Z');
});

test('MIS shows finished weeks: current week is last week, last week the one before', () => {
	// Wed 16 Dec 2026: current week 7-13 Dec, last week 30 Nov-6 Dec
	const [last, cur] = misStarts(new Date('2026-12-16T06:00:00Z'));
	assert.equal(cur.toISOString(), '2026-12-06T18:30:00.000Z');
	assert.equal(last.toISOString(), '2026-11-29T18:30:00.000Z');
	// Monday 14 Dec 00:10 IST: the week of 7 Dec has just finished
	assert.equal(misStarts(new Date('2026-12-13T18:40:00Z'))[1].toISOString(), '2026-12-06T18:30:00.000Z');
});

test('MIS: assigned within 3 hours, closed by the date, extensions and backlog', () => {
	const start = weekStart(new Date('2026-12-08T00:00:00Z'));
	const now = new Date('2026-12-10T06:00:00Z'); // Thursday 11:30 IST
	const h = (iso) => new Date(iso);
	const rows = [
		// assigned after 1 hour, due Tue, closed Tue: on time both ways
		{ status: 'Closed', reportedAt: h('2026-12-07T04:00:00Z'), firstTargetAt: h('2026-12-07T05:00:00Z'), closedAt: h('2026-12-08T10:00:00Z'), target: { dueAt: h('2026-12-08T18:29:59.999Z') } },
		// assigned after 5 hours (read from the timeline), due Wed, still open: late both ways, in both backlogs? no: it has a date
		{ status: 'Assigned', reportedAt: h('2026-12-07T04:00:00Z'), updates: [{ kind: 'assigned', at: h('2026-12-07T09:00:00Z'), text: 'Assigned' }], target: { dueAt: h('2026-12-09T18:29:59.999Z') }, extensions: [{ reason: 'spares' }] },
		// raised 1 hour ago, nobody yet: not counted yet
		{ status: 'Open', reportedAt: h('2026-12-10T05:00:00Z') },
		// raised Monday, still no date: late, and in the backlog
		{ status: 'Open', reportedAt: h('2026-12-07T06:00:00Z') },
		// closed in 2 hours without assigning: within time
		{ status: 'Closed', reportedAt: h('2026-12-08T06:00:00Z'), closedAt: h('2026-12-08T08:00:00Z') },
		// cancelled: not counted
		{ status: 'Cancelled', reportedAt: h('2026-12-08T06:00:00Z'), closedAt: h('2026-12-08T12:00:00Z') },
		// due Saturday, open: not due yet
		{ status: 'Assigned', reportedAt: h('2026-12-09T06:00:00Z'), firstTargetAt: h('2026-12-09T06:30:00Z'), target: { dueAt: h('2026-12-12T18:29:59.999Z') } },
	];
	const w = weekNumbers(rows, start, now);
	assert.equal(w.from, '2026-12-07');
	assert.equal(w.to, '2026-12-13');
	assert.deepEqual(w.assign, { planned: 5, actual: 3, backlog: 1 });
	assert.deepEqual(w.close, { planned: 2, actual: 1, extended: 1, backlog: 1 });
	assert.equal(deficit(w.assign), -40);
	const csv = misCsv({ updatedAt: now, weeks: [w, w] });
	assert.match(csv, /^,,,LAST WEEK,,,CURRENT WEEK,,\r\n/);
	assert.match(csv, /Report From:,,,2026-12-07,,,2026-12-07/);
	assert.match(csv, /,5,3,-40.00%,5,3,-40.00%/);
	assert.match(csv, /Updated \(India time\):,,,2026-12-10 11:30/);
	assert.equal(firstDateAt(rows[1]).toISOString(), '2026-12-07T09:00:00.000Z');
});

test('moving the to-be-done date later needs a reason; same choice keeps the date', () => {
	const user = { id: 'u1', name: 'Coordinator' };
	const now = new Date('2026-12-07T06:00:00Z');
	const t = { target: null, extensions: [], updates: [] };
	setTarget(t, user, { target: '3-days' }, now);
	assert.equal(t.target.dueAt.toISOString(), '2026-12-10T18:29:59.999Z');
	assert.equal(t.firstTargetAt.toISOString(), now.toISOString());
	// a day later, the same choice (another engineer): the date stays, no reason needed
	const later = new Date('2026-12-08T06:00:00Z');
	setTarget(t, user, { target: '3-days' }, later);
	assert.equal(t.target.dueAt.toISOString(), '2026-12-10T18:29:59.999Z');
	// sooner: fine without a reason
	setTarget(t, user, { target: 'same-day' }, later);
	assert.equal(t.target.dueAt.toISOString(), '2026-12-08T18:29:59.999Z');
	// later: needs a reason
	assert.throws(() => setTarget(t, user, { target: 'date', targetDate: '2026-12-15' }, later), (e) => e.code === 'EXTENSION_REASON');
	const r = setTarget(t, user, { target: 'date', targetDate: '2026-12-15', reason: 'Waiting for the bearing' }, later);
	assert.equal(t.extensions.length, 1);
	assert.equal(t.extensions[0].reason, 'Waiting for the bearing');
	assert.match(r.said, /extended from Same day .*Reason: Waiting for the bearing/);
	assert.equal(t.firstTargetAt.toISOString(), now.toISOString());
	// to "More than 7 days" (no date) is an extension too
	assert.throws(() => setTarget(t, user, { target: 'over-7-days' }, later), (e) => e.code === 'EXTENSION_REASON');
});

test('MIS raw data: one row per ticket counted, saying how it counted each week', () => {
	const now = new Date('2026-12-10T06:00:00Z');
	const cur = weekStart(now);
	const last = new Date(cur.getTime() - 7 * 86400000);
	const h = (iso) => new Date(iso);
	const rows = [
		{ ticketNo: 'TK-PAN-0001', plant: 'PAN', assetId: 'PAN-PRT-001', machineName: 'Heidelberg', type: 'Breakdown', status: 'Closed',
			reportedAt: h('2026-12-03T04:00:00Z'), firstTargetAt: h('2026-12-03T05:30:00Z'), closedAt: h('2026-12-08T10:00:00Z'),
			target: { dueAt: h('2026-12-08T18:29:59.999Z') },
			extensions: [{ at: h('2026-12-05T06:00:00Z'), fromText: 'Same day', toText: 'By 08 Dec', reason: 'Waiting, for the part' }] },
		// raised 1 hour ago, no date yet: not counted anywhere yet
		{ ticketNo: 'TK-PAN-0002', plant: 'PAN', assetId: 'PAN-PRT-002', type: 'Issue', status: 'Open', reportedAt: h('2026-12-10T05:00:00Z') },
	];
	const out = dataRows(rows, [last, cur], now);
	assert.equal(out.length, 1);
	const r = out[0];
	assert.equal(r.reportedAt, '2026-12-03 09:30');
	assert.equal(r.hoursToDate, '1:30');
	assert.equal(r.assignLast, 'Yes');
	assert.equal(r.assignThis, '');
	assert.equal(r.closeLast, '');
	assert.equal(r.closeThis, 'Yes');
	assert.equal(r.extendedTimes, 1);
	assert.equal(r.backlogLast, '');
	const csv = misDataCsv(out);
	assert.match(csv, /^Ticket,Plant,Machine ID,/);
	assert.match(csv, /"2026-12-05 11:30 Same day → By 08 Dec: Waiting, for the part"/);
});

test('downtime periods: weeks, month till date, last 30 / 90 / 365 days (India time)', () => {
	const now = new Date('2026-12-10T06:00:00Z'); // Thu 10 Dec, 11:30 IST
	const p = Object.fromEntries(downtimePeriods(now).map((x) => [x.key, x]));
	// finished weeks only: current week 30 Nov-6 Dec, last week 23-29 Nov
	assert.equal(p.lastWeek.from.toISOString(), '2026-11-22T18:30:00.000Z');
	assert.equal(p.lastWeek.to.toISOString(), '2026-11-29T18:30:00.000Z');
	assert.equal(p.thisWeek.from.toISOString(), '2026-11-29T18:30:00.000Z');
	assert.equal(p.thisWeek.to.toISOString(), '2026-12-06T18:30:00.000Z');
	assert.equal(p.thisWeek.label, 'Current week');
	assert.equal(p.mtd.from.toISOString(), '2026-11-30T18:30:00.000Z');
	assert.equal(p.d30.from.toISOString(), '2026-11-10T18:30:00.000Z');
	assert.equal(p.d365.from.toISOString(), '2025-12-10T18:30:00.000Z');
});

test('downtime by criticality: hours inside each period, open ones till now, not rated apart', () => {
	const now = new Date('2026-12-14T06:00:00Z'); // Mon 14 Dec, 11:30 IST: current week 7-13 Dec
	const periods = downtimePeriods(now);
	const h = (iso) => new Date(iso);
	const tickets = [
		// A: Sun 6 Dec 22:00 IST → Mon 7 Dec 02:00 IST: 2 h last week, 2 h current week
		{ ticketNo: 'TK-PAN-0001', plant: 'PAN', assetId: 'PAN-PRT-001', status: 'Closed', downSince: h('2026-12-06T16:30:00Z'), runningAt: h('2026-12-06T20:30:00Z') },
		// C machine, still down since Mon 14 Dec 9:30 IST: 2 h till now, in neither finished week
		{ ticketNo: 'TK-PAN-0002', plant: 'PAN', assetId: 'PAN-PRT-002', status: 'Assigned', downSince: h('2026-12-14T04:00:00Z') },
		// not rated, in October: only in 90 / 365 days
		{ ticketNo: 'TK-AHM-0001', plant: 'AHM', assetId: 'AHM-PRT-001', status: 'Closed', downSince: h('2026-10-01T04:00:00Z'), runningAt: null, closedAt: h('2026-10-01T05:30:00Z') },
	];
	const machines = new Map([['PAN-PRT-001', { name: 'Heidelberg', criticality: 'A' }], ['PAN-PRT-002', { name: 'Komori', criticality: 'C' }], ['AHM-PRT-001', { name: 'AHM Press', criticality: null }]]);
	assert.equal(minutesIn(tickets[0], periods[0], now), 120);
	assert.equal(minutesIn(tickets[0], periods[1], now), 120);
	const r = downtimeNumbers(tickets, machines, periods, now);
	const g = Object.fromEntries(r.groups.map((x) => [x.label, x.per]));
	assert.deepEqual(g.A.lastWeek, { breakdowns: 1, minutes: 120 });
	assert.deepEqual(g.A.thisWeek, { breakdowns: 1, minutes: 120 });
	assert.deepEqual(g.A.d30, { breakdowns: 1, minutes: 240 });
	assert.deepEqual(g.C.thisWeek, { breakdowns: 0, minutes: 0 });
	assert.deepEqual(g.C.mtd, { breakdowns: 1, minutes: 120 });
	assert.deepEqual(g['Not rated'].d30, { breakdowns: 0, minutes: 0 });
	assert.deepEqual(g['Not rated'].d90, { breakdowns: 1, minutes: 90 });
	assert.deepEqual(g.Total.d365, { breakdowns: 3, minutes: 450 });
	assert.equal(r.machines.find((m) => m.assetId === 'PAN-PRT-002').down, true);
	const csv = downtimeCsv(r);
	assert.match(csv, /Period,Last week,,Current week,,Month till date,,Last 30 days,,Last 90 days,,Last 365 days,/);
	assert.match(csv, /\r\nA,1,2\.0,1,2\.0,1,4\.0,1,4\.0,1,4\.0,1,4\.0\r\n/);
	assert.match(csv, /\r\nTotal,1,2\.0,1,2\.0,2,6\.0,2,6\.0,3,7\.5,3,7\.5\r\n/);
	const data = downtimeDataCsv(r);
	assert.match(data, /TK-PAN-0002,Panchla,PAN-PRT-002,Komori,C,Assigned,2026-12-14 09:30,Still down,2:00,,,2\.0,/);
});

test('PO lines carry their own discount %: amount, totals and the net rate', async () => {
	const { lineAmount, lineNetRate } = await import('./services/po-money.js');
	assert.equal(lineAmount({ qty: 3, rate: 1000, discPct: 10 }), 2700);
	assert.equal(lineAmount({ qty: 3, rate: 1000 }), 3000);
	assert.equal(lineNetRate({ rate: 1234.5, discPct: 10 }), 1111.05);
	const t = poTotals({ lines: [{ qty: 2, rate: 500, discPct: 10 }, { qty: 1, rate: 200, discPct: 0 }], packing: 50, cgst: 9, sgst: 9 });
	assert.equal(t.basic, 1100);
	assert.equal(t.discount, 0);
	assert.equal(t.taxable, 1150);
	assert.equal(t.total, Math.round(1150 * 1.18));
});

test('PO export: which lines are pending, and their value at the net rate', async () => {
	const { lineState } = await import('./services/purchase-export.js');
	const open = { lines: [{ qty: 10, rate: 100, discPct: 10, billedQty: 4 }, { qty: 2, rate: 50, billedQty: 2 }] };
	assert.deepEqual(lineState(open, open.lines[0]), { pending: 6, pendingValue: 540, state: 'Part billed', waiting: true });
	assert.equal(lineState(open, open.lines[1]).state, 'Billed');
	assert.equal(lineState(open, open.lines[1]).waiting, false);
	const closed = { closed: true, lines: [{ qty: 3, rate: 10, billedQty: 0 }] };
	assert.deepEqual(lineState(closed, closed.lines[0]), { pending: 3, pendingValue: 0, state: 'Not billed, PO closed', waiting: false });
});

test('Tangra POs share Panchla’s series and numbering', async () => {
	const { PO_PLANTS, poSeriesPlant } = await import('./config.js');
	assert.equal(PO_PLANTS.TAN.series, PO_PLANTS.PAN.series);
	assert.equal(PO_PLANTS.TAN.gstin, PO_PLANTS.PAN.gstin);
	assert.equal(poSeriesPlant('TAN'), 'PAN');
	assert.equal(poSeriesPlant('PAN'), 'PAN');
	assert.equal(poSeriesPlant('AHM'), 'AHM');
	assert.ok(PO_PLANTS.TAN.addresses.some((a) => a.code === PO_PLANTS.TAN.shipTo));
});

// ── stops for the work of an Issue or planned maintenance ──

import { checkStops, openStop, stopMinutes } from './services/stops.js';
import { spansLeft } from './services/downtime.js';
import { machineStoppedPost } from './services/wa-post.js';
import { stopsBody, stopTimeBody } from './schemas.js';
import { ticketSchema } from './db.js';

test('a machine stopped for the work: its status, and back when it runs again', () => {
	const on = [{ from: new Date(), to: null }];
	const off = [{ from: new Date(), to: new Date() }];
	assert.equal(deriveMachineStatus('Running with issue', [{ type: 'Issue', stops: on }]), 'Stopped for repair');
	assert.equal(deriveMachineStatus('Stopped for repair', [{ type: 'Issue', stops: off }]), 'Running with issue');
	assert.equal(deriveMachineStatus('Under planned maintenance', [{ type: 'Planned maintenance', stops: on }]), 'Stopped for maintenance');
	assert.equal(deriveMachineStatus('Stopped for maintenance', [{ type: 'Planned maintenance', stops: off }]), 'Under planned maintenance');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue', stops: on }, { type: 'Planned maintenance', stops: on }]), 'Stopped for repair');
	assert.equal(deriveMachineStatus('Running', [{ type: 'Issue', stops: on }, { type: 'Breakdown' }]), 'Down');
	assert.equal(deriveMachineStatus('Stopped for repair', []), 'Running');
	assert.equal(deriveMachineStatus('Stopped for maintenance', []), 'Running');
	assert.ok(ticketSchema.path('stops'), 'kept on the ticket');
});

test('stops: checked for order, overlap, future and closing time', () => {
	const now = new Date('2026-12-30T12:00:00Z');
	const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 30, h, m));
	const opts = { reportedAt: at(5), now };
	const list = checkStops([{ from: at(9), to: null }, { from: at(6), to: at(8) }], opts);
	assert.deepEqual(list.map((s) => +s.from), [+at(6), +at(9)], 'in time order');
	assert.equal(stopMinutes({ stops: list }, now), 120 + 180);
	assert.equal(+openStop({ stops: list }).from, +at(9));
	assert.equal(openStop({}), null);
	assert.equal(stopMinutes({}), 0);
	checkStops([{ from: at(6), to: at(8) }, { from: at(8), to: at(9) }], opts); // one right after the other
	assert.throws(() => checkStops([{ from: at(6), to: at(8) }, { from: at(7), to: at(9) }], opts), /overlap/);
	assert.throws(() => checkStops([{ from: at(6), to: null }, { from: at(7), to: at(9) }], opts), /overlap/);
	assert.throws(() => checkStops([{ from: at(8), to: at(7) }], opts), /before the machine stopped/);
	assert.throws(() => checkStops([{ from: at(13), to: null }], opts), /future/);
	assert.throws(() => checkStops([{ from: at(8), to: at(13) }], opts), /future/);
	assert.throws(() => checkStops([{ from: new Date('2026-12-28T00:00:00Z'), to: at(6) }], opts), /more than a day before/);
	assert.throws(() => checkStops([{ from: at(8), to: null }], { ...opts, closedAt: at(10) }), /say when/);
	assert.throws(() => checkStops([{ from: at(8), to: at(11) }], { ...opts, closedAt: at(10) }), /after the ticket was closed/);
});

test('stop requests are checked', () => {
	assert.deepEqual(stopTimeBody.parse({}), {});
	assert.equal(stopTimeBody.safeParse({ at: 'yesterday' }).success, false);
	assert.equal(stopsBody.safeParse({ stops: [{ from: '2026-12-30T06:00:00Z', to: null }] }).success, true);
	assert.equal(stopsBody.safeParse({ stops: [{ from: '2026-12-30T06:00:00Z' }] }).success, false);
	assert.equal(closeBody.safeParse({ stopped: { from: '2026-12-30T06:00:00Z' } }).success, false);
});

test('the stopped post says why, since when and on which ticket; the closed post gives the hours', () => {
	const issue = { ...sampleTicket, type: 'Issue', downtimeMinutes: null };
	const text = machineStoppedPost({ ticket: issue, departmentName: 'Printing', plantName: 'Panchla', by: 'Sanjib Maity', at: '2026-12-30T08:30:00Z' });
	assert.equal(text, '🔧 *MACHINE STOPPED FOR REPAIR* · PAN-PRT-001\nHeidelberg CD102 (Printing, Panchla)\n*Problem:* Feeder jam\n*Stopped at:* 30 Dec, 2:00 pm\n*Marked by:* Sanjib Maity\n*Ticket:* TK-PAN-0007');
	const pm = { ...issue, type: 'Planned maintenance' };
	assert.match(machineStoppedPost({ ticket: pm, by: 'X', at: new Date() }), /MACHINE STOPPED FOR PLANNED MAINTENANCE.*\n.*\n\*Work:\*/);
	const stops = [{ from: '2026-12-30T08:30:00Z', to: '2026-12-30T11:30:00Z' }, { from: '2026-12-30T12:00:00Z', to: '2026-12-30T12:30:00Z' }];
	assert.match(closedPost({ ticket: { ...issue, stops }, closedBy: 'X' }), /\*Machine stopped for repair:\* 3 h 30 min$/);
	assert.match(closedPost({ ticket: { ...pm, stops }, closedBy: 'X' }), /\*Machine stopped for maintenance:\* 3 h 30 min$/);
});

test('downtime: stops counted apart from breakdowns, and no hour twice', () => {
	assert.deepEqual(spansLeft(0, 10, [[2, 4], [6, 12]]), [[0, 2], [4, 6]]);
	assert.deepEqual(spansLeft(0, 10, [[0, 10]]), []);
	const now = new Date('2026-12-30T06:00:00Z'); // Wed 30 Dec: current week 21-27 Dec
	const periods = downtimePeriods(now);
	const d = (day, h) => new Date(Date.UTC(2026, 11, day, h));
	const base = { plant: 'PAN', assetId: 'PAN-PRT-001', status: 'Closed', closedAt: d(29, 0) };
	const tickets = [
		{ ...base, ticketNo: 'TK-PAN-0001', type: 'Breakdown', downSince: d(22, 4), runningAt: d(22, 6) },
		// 03-07 UTC: 4 h, 2 of them inside the breakdown; then 1 h the next day
		{ ...base, ticketNo: 'TK-PAN-0002', type: 'Issue', downSince: null, stops: [{ from: d(22, 3), to: d(22, 7) }, { from: d(23, 3), to: d(23, 4) }] },
		// 06-09 UTC: 3 h, 1 of them already counted as repair
		{ ...base, ticketNo: 'TK-PAN-0003', type: 'Planned maintenance', downSince: null, stops: [{ from: d(22, 6), to: d(22, 9) }] },
		// another machine, stopped now for 2 h; one wholly inside a breakdown adds nothing
		{ ...base, ticketNo: 'TK-PAN-0004', assetId: 'PAN-PRT-002', type: 'Issue', status: 'Assigned', closedAt: null, downSince: null, stops: [{ from: d(30, 4), to: null }] },
		{ ...base, ticketNo: 'TK-PAN-0005', type: 'Issue', downSince: null, stops: [{ from: d(22, 4), to: d(22, 5) }] },
	];
	const machines = new Map([['PAN-PRT-001', { name: 'Heidelberg', criticality: 'A' }], ['PAN-PRT-002', { name: 'Komori', criticality: null }]]);
	const r = downtimeNumbers(tickets, machines, periods, now);
	const g = Object.fromEntries(r.groups.map((x) => [x.label, x]));
	assert.deepEqual(g.A.per.thisWeek, { breakdowns: 1, minutes: 120 }, 'breakdowns as before');
	assert.deepEqual(g.A.stopPer.thisWeek, { repair: { stops: 2, minutes: 180 }, maintenance: { stops: 1, minutes: 120 }, all: { stops: 4, minutes: 420 } });
	assert.deepEqual(g['Not rated'].stopPer.mtd.repair, { stops: 1, minutes: 120 });
	assert.deepEqual(g.Total.stopPer.thisWeek.all, { stops: 4, minutes: 420 });
	assert.deepEqual(g.Total.stopPer.d30.all, { stops: 5, minutes: 540 });
	assert.deepEqual(g.Total.stopPer.lastWeek.all, { stops: 0, minutes: 0 });
	assert.equal(r.machines.find((m) => m.assetId === 'PAN-PRT-002').stopped, 'repair');
	assert.equal(r.machines.find((m) => m.assetId === 'PAN-PRT-002').down, false);
	const lines = downtimeCsv(r).split('\r\n');
	assert.match(lines[5], /^A,0,0\.0,1,2\.0,/, 'the breakdown table stays where it was');
	assert.match(lines[11], /^Updated/);
	const at = (title) => lines.findIndex((l) => l.startsWith(title));
	assert.match(lines[at('Machine stopped for repair') + 3], /^A,0,0\.0,2,3\.0,/);
	assert.match(lines[at('Machine stopped for planned maintenance') + 3], /^A,0,0\.0,1,2\.0,/);
	assert.match(lines[at('All downtime') + 7], /^Total,0,0\.0,4,7\.0,5,9\.0,/);
	const data = downtimeDataCsv(r).split('\r\n');
	assert.match(data[0], /,Kind$/);
	assert.match(data[1], /^TK-PAN-0001,.*,Breakdown$/);
	assert.ok(data.some((l) => /^TK-PAN-0004,.*,Still stopped,2:00,.*,Stopped for repair$/.test(l)));
	assert.ok(!data.some((l) => l.startsWith('TK-PAN-0005')));
});

test('a bill reaches the POs and machines of plants sharing a PO series', () => {
	assert.deepEqual(billPlants('PAN'), ['PAN', 'TAN']);
	assert.deepEqual(billPlants('TAN'), ['TAN', 'PAN']);
	assert.deepEqual(billPlants('AHM'), ['AHM']);
});

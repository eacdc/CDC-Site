import { test } from 'node:test';
import assert from 'node:assert/strict';

import { assembleStores, mapContent } from './queries.js';
import { floorForStore, orderPlates, parseJobCode, plateSizeFromName } from './logic.js';
import { issueBody } from './routes.js';
import { oneAtATime } from './service.js';
import { issuesWorkbook } from './excel.js';
import { plateWritesEnabled } from './config.js';
import { parse } from '../issue-tool/schemas.js';
import { ApiError, fromSqlError } from '../issue-tool/errors.js';

test('a QR gives one content, with or without the space old QR codes have', () => {
	assert.deepEqual(parseJobCode('J00101_26_27[1_3]'), { contentNo: 'J00101_26_27[1_3]' });
	assert.deepEqual(parseJobCode(' j00102_25_26 [1_1]\n'), { contentNo: 'J00102_25_26[1_1]' });
});

test('a typed job number works with or without the J, the zeros and the year', () => {
	assert.deepEqual(parseJobCode('J00101_26_27'), { jobNo: 'J00101_26_27' });
	assert.deepEqual(parseJobCode('12345'), { jobNumber: 'J12345' });
	assert.deepEqual(parseJobCode('j618'), { jobNumber: 'J00618' });
});

test('anything else is not a job card', () => {
	for (const text of ['', null, 'https://example.com', 'IS00001_26_27', "J1' OR 1=1", '%', 'J00101_26_27[1_3']) {
		assert.equal(parseJobCode(text), null, String(text));
	}
});

test('a store issues to its own floor, or to the only floor there is', () => {
	const two = [{ warehouseName: 'Floor-North', warehouseId: 1 }, { warehouseName: 'Floor-South', warehouseId: 2 }];
	assert.equal(floorForStore('South ', two).warehouseId, 2);
	assert.equal(floorForStore('East', two), null);
	assert.equal(floorForStore('East', [{ warehouseName: 'Floor', warehouseId: 9 }]).warehouseId, 9);
});

test('stores take the department they normally use, else CTP; a store with no floor is left out', () => {
	const stores = assembleStores(
		[{ WarehouseName: 'North', DepartmentID: 100 }, { WarehouseName: 'South', DepartmentID: null }, { WarehouseName: 'East', DepartmentID: 100 }],
		[{ WarehouseID: 1, WarehouseName: 'Floor-North' }, { WarehouseID: 2, WarehouseName: 'Floor-South' }],
		[{ DepartmentID: -5, DepartmentName: 'CTP' }, { DepartmentID: 100, DepartmentName: 'PRINTING' }],
	);
	assert.deepEqual(stores.map((s) => [s.storeName, s.floorWarehouseId, s.departmentId]), [['North', 1, 100], ['South', 2, -5]]);
});

test('plate size is read from the name whichever side comes first', () => {
	assert.deepEqual(plateSizeFromName('Plate-CTP-790 X 1030'), [790, 1030]);
	assert.deepEqual(plateSizeFromName('Process Free Plate - 1030 x 790 (0.27)'), [790, 1030]);
	assert.equal(plateSizeFromName('Plate Developer'), null);
});

test('plates used before on the machine come first, then its size, then the most stock', () => {
	const plates = [
		{ itemName: 'A 576 x 889', stock: 9000, usedOnMachine: 0 },
		{ itemName: 'B 790 x 1030', stock: 10, usedOnMachine: 0 },
		{ itemName: 'C 600 x 730', stock: 5, usedOnMachine: 4 },
		{ itemName: 'D 665 x 910', stock: 20, usedOnMachine: 0 },
	];
	const ordered = orderPlates(plates, { plateLength: 1030, plateWidth: 790 });
	assert.deepEqual(ordered.map((p) => p.itemName[0]), ['C', 'B', 'A', 'D']);
	assert.deepEqual(ordered.map((p) => p.suggested), [true, true, false, false]);
});

test('a job shows its balance, and why plates cannot be issued', () => {
	const row = { ContentID: 5, JobCardContentNo: 'J1[1_1]', PlateQty: 6, Issued: 4, IsClose: false, IsCancel: false };
	assert.equal(mapContent(row).balance, 2);
	assert.equal(mapContent(row).blockedReason, null);
	assert.equal(mapContent({ ...row, Issued: 9 }).balance, 0);
	assert.equal(mapContent({ ...row, Issued: null }).issued, 0);
	assert.match(mapContent({ ...row, IsCancel: true }).blockedReason, /cancelled/);
	assert.match(mapContent({ ...row, IsClose: true }).blockedReason, /closed/);
	const gang = mapContent({ ...row, MainContentID: 7, MainContentNo: 'J2[1_1]' });
	assert.deepEqual(gang.gangMain, { contentId: 7, contentNo: 'J2[1_1]' });
	assert.match(gang.blockedReason, /main job J2\[1_1\]/);
});

const issue = {
	requestId: '3f2b8a52-6c1d-4a8e-9f0b-1d2c3e4f5a6b', contentId: 5, itemId: 9, quantity: 4, storeName: 'North',
};

test('an issue always needs a job, a plate and a whole number', () => {
	assert.ok(parse(issueBody, issue));
	for (const bad of [{ contentId: undefined }, { contentId: 0 }, { itemId: null }, { quantity: 0 }, { quantity: 1.5 }, { quantity: -2 }, { quantity: '4' }]) {
		assert.throws(() => parse(issueBody, { ...issue, ...bad }), ApiError, JSON.stringify(bad));
	}
});

test('the reason comes from the list, and Other needs a remark', () => {
	assert.ok(parse(issueBody, { ...issue, reasonCode: 'PLATE_DAMAGE' }));
	assert.ok(parse(issueBody, { ...issue, reasonCode: 'OTHER', reasonRemark: 'Scratched' }));
	assert.throws(() => parse(issueBody, { ...issue, reasonCode: 'BECAUSE' }), ApiError);
	assert.throws(() => parse(issueBody, { ...issue, reasonCode: 'OTHER', reasonRemark: '  ' }), ApiError);
});

test('the procedure asking for a reason reaches the screen as REASON_REQUIRED', () => {
	const err = fromSqlError({ number: 51107, message: 'REASON_REQUIRED: The job card allows 4.' });
	assert.deepEqual([err.status, err.code, err.message], [409, 'REASON_REQUIRED', 'The job card allows 4.']);
});

test('issues of one plant run one after another, and a failure does not stop the next', async () => {
	const log = [];
	const job = (name, fail) => oneAtATime('T', async () => {
		log.push(`${name} start`);
		await new Promise((r) => setTimeout(r, 5));
		log.push(`${name} end`);
		if (fail) throw new Error(name);
		return name;
	});
	const results = await Promise.allSettled([job('a', true), job('b')]);
	assert.deepEqual(log, ['a start', 'a end', 'b start', 'b end']);
	assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled']);
});

test('saving is off unless switched on', () => {
	const before = process.env.PLATE_ISSUE_ALLOW_WRITES;
	delete process.env.PLATE_ISSUE_ALLOW_WRITES;
	assert.equal(plateWritesEnabled(), false);
	process.env.PLATE_ISSUE_ALLOW_WRITES = ' "True" ';
	assert.equal(plateWritesEnabled(), true);
	if (before === undefined) delete process.env.PLATE_ISSUE_ALLOW_WRITES;
	else process.env.PLATE_ISSUE_ALLOW_WRITES = before;
});

test('the Excel file has one row per issue', async () => {
	const { default: ExcelJS } = await import('exceljs');
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(await issuesWorkbook([
		{ voucherNo: 'IS1', quantity: 4, issuedAt: '2027-01-01T10:20:30', cancelled: true },
		{ voucherNo: 'IS2', quantity: 2, issuedAt: '2027-01-01T11:00:00', cancelled: false },
	]));
	const sheet = book.worksheets[0];
	assert.equal(sheet.rowCount, 3);
	assert.ok(sheet.getRow(2).values.includes('Cancelled'));
	assert.ok(sheet.getRow(2).values.includes('10:20'));
});

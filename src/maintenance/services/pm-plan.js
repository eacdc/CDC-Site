/**
 * Preventive maintenance plans: set by an admin per machine, marked done by
 * the maintenance team, and exported as the plant's monthly plan sheet
 * (Document no. CDCPPL-MNT-PMC): SL NO. / Machine No / MACHINE DETAILS / DATE /
 * ACTUAL DATE, one sheet per month, machines grouped by department.
 */

import ExcelJS from 'exceljs';
import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { ready, Machine, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { PLANTS } from '../config.js';
import { assertPlant } from '../auth.js';
import { findMachine, presentMachine, departmentMap, actorOf } from './machines.js';
import { dueDatesBetween, isDueDate, monthRange, monthsBetween, monthTab, monthTitle, planLabel, todayIst, pmSummary } from './pm-dates.js';

/** The header lines of the plan sheet, per plant. */
const PLANT_ADDRESS = {
	PAN: 'JL No. 27, Mouza - Satgharia, Bikihakola, Panchla, Howrah - 711322, West Bengal',
	AHM: 'Super Industrial Park, Plot No. 46, 47, 52, 53, Village Dhanvada, Taluka Bavla, Ahmedabad - 382220, Gujarat',
	TAN: 'Plot No. 5, 6, 16, 17, Tangra Industrial Estate - II, 45 Radhanath Chowdhury Road, Kolkata - 700015, West Bengal',
};
const DOC_NO = 'Document no. CDCPPL-MNT-PMC';

/** The company logo shown before the company name (the backend's images/cdc logo.png). */
const LOGO_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'images', 'cdc logo.png');
let logoCache;
function companyLogo() {
	if (logoCache === undefined) logoCache = existsSync(LOGO_PATH) ? readFileSync(LOGO_PATH) : null;
	return logoCache;
}
const ISSUE = 'Issue no. 01, Issue date - 01.06.2026';
const REVISION = 'Revision no. 00, date - NA';

function planText(plan) {
	return plan ? `${planLabel(plan)} from ${plan.startDate}` : 'none';
}

/** Set, change or clear (plan = null) a machine's plan. Admin only (route). */
export async function setPmPlan(user, assetId, plan) {
	const m = await findMachine(user, assetId);
	if (m.retired) throw new ApiError(409, 'RETIRED', `${assetId} is deleted from the register.`);
	const before = m.pmPlan ? m.pmPlan.toObject() : null;
	const same = before && plan && before.startDate === plan.startDate && before.unit === plan.unit && before.every === plan.every;
	if (same || (!before && !plan)) return { machine: presentMachine(m.toObject(), await departmentMap()), changed: false };
	m.pmPlan = plan ? { ...plan, setBy: actorOf(user), setAt: new Date() } : null;
	m.updatedBy = actorOf(user);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'pm-plan', changes: [{ field: 'pmPlan', from: planText(before), to: planText(plan) }] });
	return { machine: presentMachine(m.toObject(), await departmentMap()), changed: true };
}

/** Mark one due date of the plan done (or correct when it was done). */
export async function recordPmDone(user, assetId, { dueDate, doneOn, note = '' }) {
	const m = await findMachine(user, assetId);
	if (!m.pmPlan) throw new ApiError(409, 'NO_PM_PLAN', `${assetId} has no maintenance plan.`);
	const known = (m.pmDone || []).some((d) => d.dueDate === dueDate);
	if (!known && !isDueDate(m.pmPlan, dueDate)) {
		throw new ApiError(400, 'NOT_A_DUE_DATE', `${dueDate} is not a due date in ${assetId}'s plan (${planLabel(m.pmPlan)} from ${m.pmPlan.startDate}).`);
	}
	if (doneOn > todayIst()) throw new ApiError(400, 'VALIDATION_FAILED', 'The actual date cannot be in the future.');
	const entry = { dueDate, doneOn, note, by: actorOf(user), at: new Date() };
	m.pmDone = [...(m.pmDone || []).filter((d) => d.dueDate !== dueDate), entry];
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'pm-done', changes: [{ field: 'pmDone', from: dueDate, to: doneOn }], note });
	return { machine: presentMachine(m.toObject(), await departmentMap()) };
}

export async function undoPmDone(user, assetId, dueDate) {
	const m = await findMachine(user, assetId);
	const had = (m.pmDone || []).find((d) => d.dueDate === dueDate);
	if (!had) throw new ApiError(404, 'NOT_DONE', `${dueDate} is not marked done for ${assetId}.`);
	m.pmDone = m.pmDone.filter((d) => d.dueDate !== dueDate);
	await m.save();
	await audit({ user, entity: 'machine', entityId: assetId, action: 'pm-undone', changes: [{ field: 'pmDone', from: had.doneOn, to: null }], note: `Due ${dueDate}` });
	return { machine: presentMachine(m.toObject(), await departmentMap()) };
}

function plantsFor(user, plant) {
	if (plant) {
		assertPlant(user, plant);
		return [plant];
	}
	return user.visiblePlants;
}

/**
 * Every planned maintenance due from the first day of `from` to the last day
 * of `to` ('YYYY-MM'), with its actual date when done. Deleted (retired)
 * machines are left out.
 */
export async function pmSchedule(user, { plant, from, to }) {
	await ready();
	const plants = plantsFor(user, plant);
	const first = monthRange(from).first;
	const last = monthRange(to || from).last;
	const [machines, departments] = await Promise.all([
		Machine.find({ plant: { $in: plants }, retired: { $ne: true } }).lean(),
		departmentMap(),
	]);
	const today = todayIst();
	const rows = [];
	let planned = 0;
	for (const m of machines) {
		if (!m.pmPlan) continue;
		planned += 1;
		const done = new Map((m.pmDone || []).map((d) => [d.dueDate, d]));
		const dept = departments.get(m.departmentCode);
		// As in the register's count: dates before the plan was saved are not "missed".
		const saved = m.pmPlan.setAt ? todayIst(new Date(m.pmPlan.setAt)) : '';
		for (const dueDate of dueDatesBetween(m.pmPlan, first, last)) {
			const d = done.get(dueDate);
			rows.push({
				assetId: m.assetId,
				name: m.name,
				plant: m.plant,
				plantName: PLANTS[m.plant]?.name || m.plant,
				departmentCode: m.departmentCode,
				departmentName: dept?.name || m.departmentCode,
				deptSort: dept?.sort ?? 9999,
				plan: planLabel(m.pmPlan),
				dueDate,
				doneOn: d?.doneOn || null,
				doneBy: d?.by?.name || '',
				note: d?.note || '',
				overdue: !d && dueDate < today && dueDate >= saved,
			});
		}
	}
	rows.sort((a, b) => a.plant.localeCompare(b.plant) || a.deptSort - b.deptSort || a.departmentName.localeCompare(b.departmentName)
		|| a.assetId.localeCompare(b.assetId) || a.dueDate.localeCompare(b.dueDate));
	return {
		from,
		to: to || from,
		today,
		planned,
		unplanned: machines.length - planned,
		rows: rows.map(({ deptSort, ...r }) => r),
	};
}

const THIN = { style: 'thin' };
const BOX = { top: THIN, left: THIN, bottom: THIN, right: THIN };

function ymdToDate(ymd) {
	return ymd ? new Date(`${ymd}T00:00:00Z`) : null;
}

/** One month's plan sheet in the plant's format. */
function addMonthSheet(wb, name, plant, ym, rows, logoId) {
	const ws = wb.addWorksheet(name, {
		pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 } },
	});
	ws.columns = [{ width: 12 }, { width: 16 }, { width: 46 }, { width: 15 }, { width: 16 }];
	const head = (r, text, font, align = 'center') => {
		const cell = ws.getCell(r);
		cell.value = text;
		cell.font = font;
		cell.alignment = { horizontal: align, vertical: 'middle', wrapText: true };
	};
	ws.mergeCells('A1:E1');
	head('A1', 'CDC PRINTERS PVT. LTD.', { name: 'Calibri', size: 20, bold: true });
	ws.mergeCells('A2:E2');
	head('A2', PLANT_ADDRESS[plant] || PLANTS[plant]?.name || plant, { name: 'Calibri', size: 10, bold: true });
	ws.mergeCells('A3:B3');
	head('A3', DOC_NO, { name: 'Calibri', size: 10 }, 'left');
	head('C3', ISSUE, { name: 'Calibri', size: 10 });
	ws.mergeCells('D3:E3');
	head('D3', REVISION, { name: 'Calibri', size: 10 }, 'left');
	ws.mergeCells('A4:E4');
	head('A4', `MONTHLY MAINTENANCE PLAN - ${monthTitle(ym)}`, { name: 'Arial', size: 16, bold: true });
	['SL NO.', 'Machine No', 'MACHINE DETAILS', 'DATE', 'ACTUAL DATE'].forEach((h, i) => {
		head(`${'ABCDE'[i]}5`, h, { name: 'Arial', size: 12, bold: true });
	});
	ws.getRow(1).height = 56;
	if (logoId != null) {
		// In the top-left corner, before the centred company name.
		// Corner to corner inside A1 (63 × 56 pt), placed in exact points: Excel
		// refuses ExcelJS's fixed-size anchor, and fractional cells come out wrong.
		const pt = (n) => Math.round(n * 12700); // EMU per point
		ws.addImage(logoId, {
			tl: { nativeCol: 0, nativeColOff: pt(8), nativeRow: 0, nativeRowOff: pt(5) },
			br: { nativeCol: 0, nativeColOff: pt(55), nativeRow: 0, nativeRowOff: pt(51) },
			editAs: 'oneCell',
		});
	}
	ws.getRow(2).height = 27;
	ws.getRow(3).height = 30;
	ws.getRow(4).height = 29;
	ws.getRow(5).height = 32;

	let sl = 0;
	let dept = null;
	const font = { name: 'Arial', size: 12 };
	const addRow = (values) => {
		const row = ws.addRow(values);
		row.height = 24;
		row.eachCell({ includeEmpty: true }, (cell, col) => {
			cell.font = font;
			cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: col === 3 };
			if (col >= 4) cell.numFmt = 'dd-mm-yyyy';
		});
		return row;
	};
	for (const r of rows) {
		// A blank row between departments, as in the plant's sheet.
		if (dept !== null && r.departmentCode !== dept) addRow([null, null, null, null, null]);
		dept = r.departmentCode;
		sl += 1;
		addRow([sl, r.assetId, r.name, ymdToDate(r.dueDate), ymdToDate(r.doneOn)]);
	}
	if (!rows.length) {
		const row = addRow([null, null, 'No maintenance planned this month', null, null]);
		row.getCell(3).font = { ...font, italic: true };
	}
	for (let r = 1; r <= ws.rowCount; r += 1) {
		for (let c = 1; c <= 5; c += 1) ws.getRow(r).getCell(c).border = BOX;
	}
	ws.pageSetup.printTitlesRow = '5:5';
	return ws;
}

/** Every planned machine with its plan, for checking the plans themselves. */
function addPlansSheet(wb, machines, departments) {
	const ws = wb.addWorksheet('All plans');
	ws.columns = [
		{ header: 'Plant', width: 11 }, { header: 'Department', width: 22 }, { header: 'Machine No', width: 15 },
		{ header: 'Machine', width: 42 }, { header: 'Starts on', width: 12 }, { header: 'Frequency', width: 18 },
		{ header: 'Next due', width: 12 }, { header: 'Missed', width: 9 }, { header: 'Last done', width: 12 },
	];
	ws.getRow(1).font = { bold: true };
	ws.views = [{ state: 'frozen', ySplit: 1 }];
	for (const m of machines) {
		const s = pmSummary(m.pmPlan, m.pmDone || []);
		ws.addRow([
			PLANTS[m.plant]?.name || m.plant, departments.get(m.departmentCode)?.name || m.departmentCode, m.assetId, m.name,
			ymdToDate(s.startDate), s.label, ymdToDate(s.nextDue), s.overdue || '', ymdToDate(s.lastDoneOn),
		]);
	}
	for (const col of [5, 7, 9]) ws.getColumn(col).numFmt = 'dd-mm-yyyy';
	return ws;
}

/** The plan as an .xlsx: one sheet per month (per plant when there are two), then all plans. */
export async function buildPmWorkbook(user, { plant, from, to }) {
	const sched = await pmSchedule(user, { plant, from, to });
	const plants = plantsFor(user, plant);
	const [machines, departments] = await Promise.all([
		Machine.find({ plant: { $in: plants }, retired: { $ne: true }, pmPlan: { $ne: null } }).sort({ plant: 1, departmentCode: 1, assetId: 1 }).lean(),
		departmentMap(),
	]);
	return pmWorkbook({ plants, from, to: to || from, rows: sched.rows, machines, departments });
}

/** The workbook from already-read data (kept apart from the database for tests). */
export async function pmWorkbook({ plants, from, to, rows, machines, departments }) {
	const wb = new ExcelJS.Workbook();
	wb.creator = 'CDC Maintenance';
	wb.created = new Date();
	const logo = companyLogo();
	// The file is named .png but holds a JPEG; Excel refuses a picture of the wrong type.
	const logoId = logo ? wb.addImage({ buffer: logo, extension: logo[0] === 0xff && logo[1] === 0xd8 ? 'jpeg' : 'png' }) : null;
	for (const p of plants) {
		for (const ym of monthsBetween(from, to)) {
			const { first, last } = monthRange(ym);
			const monthRows = rows.filter((r) => r.plant === p && r.dueDate >= first && r.dueDate <= last);
			addMonthSheet(wb, plants.length > 1 ? `${monthTab(ym)} ${p}` : monthTab(ym), p, ym, monthRows, logoId);
		}
	}
	addPlansSheet(wb, machines, departments);
	return Buffer.from(await wb.xlsx.writeBuffer());
}

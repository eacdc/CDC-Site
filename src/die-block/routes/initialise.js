/**
 * Admin-only Initialise: import a Google Sheet register (packaging, commercial,
 * the Kongsberg films or the foil job work POs; see parse.js). Importing the
 * same file again updates its orders and adds the new rows.
 */

import { Router } from 'express';
import { db, jsonable } from '../db.js';
import { h, ApiError } from '../errors.js';
import { audit } from '../audit.js';
import { requireRole } from '../auth.js';
import { saveFile, loadFile } from '../files.js';
import { parseWorkbook, todayIST, KINDS } from '../initialise/parse.js';
import { runImport, vendorReport } from '../initialise/importer.js';
import { sheet, workbook, sendXlsx, XLSX_TYPE } from '../xlsx.js';
import { upload } from './core.js';
import { parse, z } from '../validate.js';

const router = Router();
const admin = requireRole('admin');

async function parsedFile(fileId, today) {
	const { doc, data } = await loadFile(fileId);
	if (doc.kind !== 'import') throw new ApiError(404, 'Not an import file');
	return parseWorkbook(data, today);
}

const tabRow = (t) => ({
	tool_type: t.tool_type, tab: t.tab, rows_read: t.rows_read, will_import: t.will_import, warnings: t.warnings, rejected: t.rejected, skipped: t.skipped || 0,
	next_number: t.max_by_fy ? null : t.next_number,
});

async function report(fileId, parsed) {
	const vendors = await db().collection('vendors').find().toArray();
	return {
		file_id: fileId,
		kind: parsed.kind,
		register: KINDS[parsed.kind],
		tabs: Object.values(parsed.tabs).map(tabRow),
		vendors: vendorReport(parsed.vendorNames, vendors),
		issues_sample: parsed.issues.slice(0, 200),
		issues_total: parsed.issues.length,
		already_imported: await db().collection('orders').countDocuments({ legacy: true, tool_type: { $in: Object.keys(parsed.tabs) } }),
	};
}

router.post('/initialise/dry-run', admin, upload.single('file'), h(async (req, res) => {
	if (!req.file) throw new ApiError(422, 'file: required');
	if (!String(req.file.originalname || '').toLowerCase().endsWith('.xlsx')) throw new ApiError(422, 'Upload the register as an .xlsx file');
	let parsed;
	try {
		parsed = parseWorkbook(req.file.buffer, todayIST());
	} catch (e) {
		throw new ApiError(422, `Could not read the workbook: ${e.message}`);
	}
	const stored = await saveFile(req.file.buffer, req.file.originalname || 'register.xlsx', 'import', XLSX_TYPE, req.user);
	await audit(req.user, 'initialise', stored._id, 'dry_run', null, { tabs: Object.fromEntries(Object.values(parsed.tabs).map((t) => [t.tool_type, t.rows_read])) });
	res.json(await report(String(stored._id), parsed));
}));

router.get('/initialise/:id/issues.xlsx', admin, h(async (req, res) => {
	const parsed = await parsedFile(req.params.id, todayIST());
	const tabs = Object.fromEntries(Object.values(parsed.tabs).map((t) => [t.tool_type, t.tab]));
	const rows = [...parsed.issues]
		.sort((a, b) => (a.tool_type < b.tool_type ? -1 : a.tool_type > b.tool_type ? 1 : a.row - b.row))
		.map((i) => [tabs[i.tool_type] || i.tool_type, i.row, i.order_code, i.severity, i.reason]);
	const data = workbook([['Warnings and rejections', sheet(['Tab', 'Row', 'Order code', 'Severity', 'Reason'], rows, [24, 8, 18, 10, 90])]]);
	sendXlsx(res, data, 'register-import-warnings.xlsx');
}));

router.post('/initialise/:id/import', admin, h(async (req, res) => {
	const body = parse(z.object({ vendor_map: z.record(z.string(), z.string()).default({}) }), req.body);
	const today = todayIST();
	const parsed = await parsedFile(req.params.id, today);
	const result = await runImport(db(), parsed, body.vendor_map, today, req.user);
	await audit(req.user, 'initialise', req.params.id, 'import', null, result);
	res.json(jsonable(result));
}));

export default router;

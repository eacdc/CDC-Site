/** Small helpers to write .xlsx downloads with SheetJS. */

import XLSX from 'xlsx';

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** A sheet from a header row and data rows, with optional column widths (characters). */
export function sheet(header, rows, widths) {
	const ws = XLSX.utils.aoa_to_sheet([header, ...rows.map((r) => r.map((v) => (v === undefined ? null : v)))]);
	if (widths) ws['!cols'] = widths.map((wch) => ({ wch }));
	return ws;
}

/** Workbook bytes from [name, sheet] pairs (names cut to Excel's 31 characters). */
export function workbook(sheets) {
	const wb = XLSX.utils.book_new();
	for (const [name, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, String(name).slice(0, 31));
	return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
}

export function sendXlsx(res, data, filename) {
	res.setHeader('Content-Type', XLSX_TYPE);
	res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
	res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
	res.end(data);
}

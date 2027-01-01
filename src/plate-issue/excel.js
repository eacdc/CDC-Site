/** The plate issue list as an Excel file. */

import ExcelJS from 'exceljs';

const COLUMNS = [
	['Date', 'voucherDate', 12], ['Time', 'time', 8], ['Issue No.', 'voucherNo', 16], ['Job Card', 'contentNo', 22],
	['Client', 'clientName', 30], ['Job Name', 'jobName', 40], ['Content', 'contentName', 22], ['Machine', 'machineName', 16],
	['Plate', 'itemName', 46], ['Plates', 'quantity', 9], ['As Per Job Card', 'planned', 15], ['Issued Before', 'issuedBefore', 13],
	['Extra', 'extra', 8], ['Reason', 'reason', 30], ['Remark', 'reasonRemark', 30], ['Issued By', 'issuedBy', 16],
	['Status', 'status', 12], ['Cancelled By', 'cancelledBy', 16],
];

export async function issuesWorkbook(rows) {
	const book = new ExcelJS.Workbook();
	const sheet = book.addWorksheet('Plate issues', { views: [{ state: 'frozen', ySplit: 1 }] });
	sheet.columns = COLUMNS.map(([header, key, width]) => ({ header, key, width }));
	sheet.getRow(1).font = { bold: true };
	for (const r of rows) {
		sheet.addRow({ ...r, time: r.issuedAt?.slice(11, 16) ?? null, status: r.cancelled ? 'Cancelled' : 'Issued' });
	}
	sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLUMNS.length } };
	return Buffer.from(await book.xlsx.writeBuffer());
}

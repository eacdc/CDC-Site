/**
 * Excel exports of purchase orders and bills, as shown on their lists
 * (Manu, 12 Dec 2026: "full details, which item of which PO is pending").
 *
 *   POs:   Pending items (one row per PO line still waiting for a bill),
 *          PO items (every line), POs (one row per PO).
 *   Bills: Bill items (every line, with the PO line or machine it went to),
 *          Bills (one row per bill).
 */

import { ready, PurchaseOrder, Bill } from '../db.js';
import { PLANTS, GENERAL_ASSET, GENERAL_NAME, poTypeKeepsStock } from '../config.js';
import { poTotals, poStatus, lineAmount, lineNetRate } from './po-money.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
/** A YYYY-MM-DD as an Excel date. */
const day = (ymd) => (/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || '')) ? new Date(`${ymd}T00:00:00Z`) : null);
/** A moment as India time, which Excel shows as it reads. */
const ist = (d) => (d ? new Date(new Date(d).getTime() + 330 * 60000) : null);
const machineName = (assetId, name) => (assetId === GENERAL_ASSET ? GENERAL_NAME : name || '');

/** Adds a sheet: bold header, borders, frozen header row, filters, dates and money formatted. */
function addSheet(wb, name, cols, rows) {
	const ws = wb.addWorksheet(name, { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
	ws.columns = cols.map(([header, width]) => ({ header, width }));
	const head = ws.getRow(1);
	head.font = { bold: true };
	head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
	head.alignment = { vertical: 'middle', wrapText: true };
	for (const r of rows) ws.addRow(r);
	const thin = { style: 'thin', color: { argb: 'FFB0B7C3' } };
	const money = new Set(cols.map(([, , kind], i) => (kind === 'money' ? i + 1 : 0)).filter(Boolean));
	const when = new Set(cols.map(([, , kind], i) => (kind === 'time' ? i + 1 : 0)).filter(Boolean));
	ws.eachRow((row, i) => {
		row.eachCell({ includeEmpty: true }, (c, col) => {
			c.border = { top: thin, left: thin, bottom: thin, right: thin };
			if (i === 1) return;
			c.alignment = { vertical: 'top', wrapText: true };
			if (c.value instanceof Date) c.numFmt = when.has(col) ? 'dd-mmm-yy hh:mm' : 'dd-mmm-yy';
			else if (money.has(col) && typeof c.value === 'number') c.numFmt = '#,##0.00';
		});
	});
	ws.views = [{ state: 'frozen', ySplit: 1 }];
	if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
	return ws;
}

/** A PO line's state: what is pending on it. */
export function lineState(po, l) {
	const qty = Number(l.qty) || 0;
	const billed = Number(l.billedQty) || 0;
	const pending = r3(Math.max(0, qty - billed));
	const status = poStatus(po);
	let state;
	if (billed >= qty && qty > 0) state = 'Billed';
	else if (status === 'Closed') state = billed > 0 ? 'Part billed, PO closed' : 'Not billed, PO closed';
	else state = billed > 0 ? 'Part billed' : 'Pending';
	const open = status !== 'Closed';
	return { pending, pendingValue: open ? r2(pending * lineNetRate(l)) : 0, state, waiting: open && pending > 0 };
}

const LINE_COLS = [
	['PO no.', 20], ['PO date', 11], ['Plant', 11], ['PO type', 14], ['Supplier', 28], ['PO status', 12],
	['Line', 6], ['Item / description', 44], ['Item code', 11], ['Machine ID', 14], ['Machine', 24],
	['Qty', 9], ['Unit', 7], ['Rate', 12, 'money'], ['Disc %', 7], ['Net rate', 12, 'money'], ['Amount', 13, 'money'],
	['Billed qty', 9], ['Pending qty', 9], ['Pending value', 13, 'money'], ['Received qty', 9], ['Bill / invoice nos.', 22], ['Line status', 20],
];

function lineRow(po, l) {
	const s = lineState(po, l);
	return [
		po.poNo, day(po.date), PLANTS[po.plant]?.name || po.plant, po.type || '', po.supplier?.name || '', poStatus(po),
		l.lineNo, l.description, l.itemCode || '', l.assetId || '', machineName(l.assetId, l.machineName),
		r3(l.qty), l.unit || '', r2(l.rate), l.discPct || '', lineNetRate(l), lineAmount(l),
		r3(l.billedQty), s.pending, s.pendingValue, poTypeKeepsStock(po.type, po.addToStock) ? r3(l.receivedQty) : '', (l.invoiceNos || []).join(', '), s.state,
	];
}

/** The POs given (in the user's plants), in that order. */
export async function posWorkbook(user, poNos) {
	await ready();
	const docs = await PurchaseOrder.find({ poNo: { $in: poNos }, plant: { $in: user.visiblePlants } }).lean();
	const byNo = new Map(docs.map((p) => [p.poNo, p]));
	const pos = poNos.map((n) => byNo.get(n)).filter(Boolean);
	const { default: ExcelJS } = await import('exceljs');
	const wb = new ExcelJS.Workbook();

	const pending = [];
	const every = [];
	for (const po of pos) {
		for (const l of po.lines || []) {
			const row = lineRow(po, l);
			every.push(row);
			if (lineState(po, l).waiting) pending.push(row);
		}
	}
	addSheet(wb, 'Pending items', LINE_COLS, pending);
	addSheet(wb, 'PO items', LINE_COLS, every);

	addSheet(wb, 'POs', [
		['PO no.', 20], ['PO date', 11], ['Plant', 11], ['PO type', 14], ['Supplier', 28], ['Supplier GSTIN', 17], ['Currency', 8],
		['Lines', 6], ['Lines pending', 8], ['Total basic', 13, 'money'], ['Discount (whole PO)', 11, 'money'], ['Packing', 11, 'money'], ['Freight', 11, 'money'],
		['CGST', 11, 'money'], ['SGST', 11, 'money'], ['IGST', 11, 'money'], ['Total', 14, 'money'], ['Pending value', 13, 'money'],
		['Status', 12], ['Closed by', 16], ['Closed at', 15, 'time'], ['Close reason', 28],
		['Payment terms', 24], ['Delivery terms', 18], ['Other terms', 30], ['Created by', 16], ['From', 10],
	], pos.map((po) => {
		const t = poTotals(po);
		const states = (po.lines || []).map((l) => lineState(po, l));
		return [
			po.poNo, day(po.date), PLANTS[po.plant]?.name || po.plant, po.type || '', po.supplier?.name || '', po.supplier?.gstin || '', po.currency || 'INR',
			(po.lines || []).length, states.filter((s) => s.waiting).length, t.basic, t.discount || '', t.packing || '', t.freight || '',
			t.cgst || '', t.sgst || '', t.igst || '', t.total, r2(states.reduce((n, s) => n + s.pendingValue, 0)),
			poStatus(po), po.closed ? po.closedBy?.name || '' : '', po.closed ? ist(po.closedAt) : null, po.closed ? po.closeReason || '' : '',
			po.paymentTerms || '', po.deliveryTerms || '', po.otherTerms || '', po.createdBy?.name || '', po.source === 'register' ? 'Excel register' : 'App',
		];
	}));
	return Buffer.from(await wb.xlsx.writeBuffer());
}

const BILL_STATUS = { reading: 'Reading', review: 'To check', failed: 'Could not read', submitted: 'Submitted', cancelled: 'Cancelled', discarded: 'Discarded' };

/** The bills given (in the user's plants), in that order. */
export async function billsWorkbook(user, billIds) {
	await ready();
	const docs = await Bill.find({ billId: { $in: billIds }, plant: { $in: user.visiblePlants } }, { read: 0 }).lean();
	const byId = new Map(docs.map((b) => [b.billId, b]));
	const bills = billIds.map((id) => byId.get(id)).filter(Boolean);
	const { default: ExcelJS } = await import('exceljs');
	const wb = new ExcelJS.Workbook();

	const items = [];
	for (const b of bills) {
		for (const l of b.lines || []) {
			const m = l.map || {};
			const goes = m.kind === 'po' ? `${m.poNo} line ${m.poLine}` : m.kind === 'machine' ? 'Machine (no PO)' : 'Not matched yet';
			items.push([
				b.billId, b.billNo || '', day(b.billDate), PLANTS[b.plant]?.name || b.plant, b.supplier?.name || '', BILL_STATUS[b.status] || b.status,
				l.lineNo, l.description, l.hsn || '', r3(l.qty), l.unit || '', r2(l.rate), l.discPct || '', r2(l.amount), l.gstRate ?? '',
				goes, m.kind === 'po' ? m.poNo : '', m.kind === 'po' ? m.poLine : '', m.assetId || '', machineName(m.assetId, m.machineName),
				m.by === 'ai' ? 'Matched automatically' : m.by === 'admin' ? 'Checked by admin' : '', (l.flags || []).join('; '),
			]);
		}
	}
	addSheet(wb, 'Bill items', [
		['Bill', 13], ['Bill no.', 16], ['Bill date', 11], ['Plant', 11], ['Supplier', 28], ['Status', 12],
		['Line', 6], ['Description', 44], ['HSN', 10], ['Qty', 9], ['Unit', 7], ['Rate', 12, 'money'], ['Disc %', 7], ['Amount', 13, 'money'], ['GST %', 7],
		['Goes to', 26], ['PO no.', 20], ['PO line', 7], ['Machine ID', 14], ['Machine', 24], ['Matched', 18], ['Notes', 30],
	], items);

	addSheet(wb, 'Bills', [
		['Bill', 13], ['Bill no.', 16], ['Bill date', 11], ['Plant', 11], ['Supplier', 28], ['Supplier GSTIN', 17], ['Status', 12],
		['Lines', 6], ['POs', 26], ['Machines', 26], ['Lines total', 13, 'money'], ['Discount', 11, 'money'], ['Packing', 11, 'money'], ['Freight', 11, 'money'],
		['Other charges', 11, 'money'], ['CGST', 11, 'money'], ['SGST', 11, 'money'], ['IGST', 11, 'money'], ['Round off', 9, 'money'], ['Total', 14, 'money'],
		['Uploaded by', 16], ['Uploaded at', 15, 'time'], ['Submitted by', 16], ['Submitted at', 15, 'time'], ['GRN nos.', 18], ['Cancelled by', 16], ['Cancel reason', 28],
	], bills.map((b) => {
		const lines = b.lines || [];
		return [
			b.billId, b.billNo || '', day(b.billDate), PLANTS[b.plant]?.name || b.plant, b.supplier?.name || '', b.supplier?.gstin || '', BILL_STATUS[b.status] || b.status,
			lines.length, [...new Set(lines.map((l) => l.map?.poNo).filter(Boolean))].join(', '), [...new Set(lines.map((l) => l.map?.assetId).filter(Boolean))].join(', '),
			r2(lines.reduce((n, l) => n + (Number(l.amount) || 0), 0)), b.discount || '', b.packing || '', b.freight || '',
			b.otherCharges || '', b.cgst || '', b.sgst || '', b.igst || '', b.roundOff || '', r2(b.total),
			b.createdBy?.name || '', ist(b.createdAt), b.submittedBy?.name || '', ist(b.submittedAt), (b.grnNos || []).join(', '),
			b.status === 'cancelled' ? b.cancelledBy?.name || '' : '', b.status === 'cancelled' ? b.cancelReason || '' : '',
		];
	}));
	return Buffer.from(await wb.xlsx.writeBuffer());
}

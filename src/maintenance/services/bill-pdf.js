/**
 * A bill as one PDF to download and file: first a page (or more) with the
 * bill as entered and where each line went (PO line, machine, stock), the
 * charges and totals, who submitted it and its goods receipts; then the
 * supplier's bill itself, as uploaded: PDF pages copied in, photos one per
 * page (turned upright, fitted to A4).
 */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { money } from './po-money.js';
import { latin1 } from './labels-pdf.js';

const MM = 72 / 25.4;
const A4 = { w: 210, h: 297 };
const LEFT = 15;
const WIDTH = 180;
const TOP = 15;
const BOTTOM = 15;
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.38, 0.42, 0.48);
const LINE = rgb(0.8, 0.82, 0.86);
const HEAD_BG = rgb(0.95, 0.96, 0.97);

/** #, Description, Qty, Rate, Disc %, Amount, Went to: widths in mm, adding up to WIDTH. */
const COLS = [8, 58, 20, 20, 13, 23, 38];
const COL_X = COLS.reduce((xs, w, i) => [...xs, xs[i] + w], [LEFT]);
const RIGHT_COLS = new Set([0, 2, 3, 4, 5]);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ymd) => {
	const [y, m, d] = String(ymd || '').split('-').map(Number);
	return y && m && d ? `${d} ${MONTHS[m - 1]} ${y}` : '';
};
const when = (at) => {
	if (!at) return '';
	const t = new Date(new Date(at).getTime() + 330 * 60000);
	const h = t.getUTCHours();
	return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}, ${String(h % 12 || 12).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
const num = (n) => {
	const v = Number(n) || 0;
	return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, '');
};

/** Text split into lines that fit `width` mm (long words are cut). */
function wrap(text, font, size, width) {
	const out = [];
	const max = width * MM;
	for (const para of latin1(String(text ?? '').replace(/\r/g, '')).split('\n')) {
		let line = '';
		for (const word of para.split(/\s+/).filter(Boolean)) {
			const next = line ? `${line} ${word}` : word;
			if (font.widthOfTextAtSize(next, size) <= max) { line = next; continue; }
			if (line) out.push(line);
			let w = word;
			while (font.widthOfTextAtSize(w, size) > max && w.length > 1) {
				let cut = w.length - 1;
				while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > max) cut -= 1;
				out.push(w.slice(0, cut));
				w = w.slice(cut);
			}
			line = w;
		}
		out.push(line);
	}
	while (out.length > 1 && !out[out.length - 1]) out.pop();
	return out;
}

/** Where a line went, as lines of [text, bold?]. `poDates`: PO no. → its date (YYYY-MM-DD). */
export function wentTo(l, poDates = {}) {
	const m = l.map || {};
	const out = [];
	if (m.kind === 'po') {
		out.push([`${m.poNo} line ${m.poLine}`, true]);
		if (day(poDates[m.poNo])) out.push([`PO date: ${day(poDates[m.poNo])}`, false]);
	}
	if (m.assetId === 'GENERAL') out.push([m.machineName || 'General', m.kind === 'machine']);
	else if (m.assetId) out.push([`${m.assetId} ${m.machineName || ''}`.trim(), m.kind === 'machine']);
	else if (m.kind === 'po') out.push(['for stock', false]);
	if (!m.kind) out.push(['not mapped', false]);
	return out;
}

/** The mapping page(s). `b`: the bill as presentBill({ full: true }) gives it. */
function drawSummary(doc, fonts, b, filePages, poDates) {
	const { reg, bold } = fonts;
	let page = null;
	let y = 0;
	const newPage = () => {
		page = doc.addPage([A4.w * MM, A4.h * MM]);
		y = A4.h - TOP;
	};
	const text = (s, x, yy, { size = 9, font = reg, color = BLACK, right = false } = {}) => {
		const t = latin1(s);
		const w = font.widthOfTextAtSize(t, size) / MM;
		page.drawText(t, { x: (right ? x - w : x) * MM, y: yy * MM, size, font, color });
	};
	const hline = (yy, color = LINE, thickness = 0.5) => page.drawLine({ start: { x: LEFT * MM, y: yy * MM }, end: { x: (LEFT + WIDTH) * MM, y: yy * MM }, thickness, color });

	newPage();
	// Heading: the bill and the supplier.
	text(`${b.billId}${b.supplierName ? ` - ${b.supplierName}` : ''}`, LEFT, y - 5, { size: 14, font: bold });
	y -= 11;
	const sub = [b.plantName, b.billNo ? `Bill no. ${b.billNo}` : '', day(b.billDate), b.total ? money(b.total, b.currency) + (b.currency === 'USD' ? ' USD' : '') : ''].filter(Boolean).join('  |  ');
	text(sub, LEFT, y, { size: 9.5, color: GREY });
	y -= 6;
	const s = b.supplier || {};
	const supplierLine = [s.gstin ? `GSTIN ${s.gstin}` : '', [s.address, s.city, s.state, s.pin].filter(Boolean).join(', ')].filter(Boolean).join('  |  ');
	for (const l of wrap(supplierLine, reg, 8.5, WIDTH)) { if (!l) continue; text(l, LEFT, y, { size: 8.5, color: GREY }); y -= 4.2; }

	// Status box.
	const status = b.status === 'submitted'
		? `Submitted by ${b.submittedBy || '-'}, ${when(b.submittedAt)}.${b.grnNos?.length ? ` Goods received into stock: ${b.grnNos.join(', ')}.` : ''}`
		: b.status === 'cancelled' ? `Cancelled by ${b.cancelledBy || '-'}, ${when(b.cancelledAt)}: ${b.cancelReason}` : `Status: ${b.status} (not submitted yet).`;
	const statusLines = wrap(status, reg, 9, WIDTH - 6);
	const boxH = statusLines.length * 4.4 + 4;
	y -= 2;
	page.drawRectangle({ x: LEFT * MM, y: (y - boxH) * MM, width: WIDTH * MM, height: boxH * MM, color: rgb(0.93, 0.95, 0.99) });
	statusLines.forEach((l, i) => text(l, LEFT + 3, y - 4.8 - i * 4.4, { size: 9 }));
	y -= boxH + 7;

	// Lines table.
	const heads = ['#', 'Description', 'Qty', 'Rate', 'Disc %', 'Amount', 'Went to'];
	const drawHead = () => {
		page.drawRectangle({ x: LEFT * MM, y: (y - 6) * MM, width: WIDTH * MM, height: 6 * MM, color: HEAD_BG });
		heads.forEach((h, i) => text(h.toUpperCase(), RIGHT_COLS.has(i) ? COL_X[i + 1] - 1.5 : COL_X[i] + 1.5, y - 4.2, { size: 7, font: bold, color: GREY, right: RIGHT_COLS.has(i) }));
		y -= 6;
	};
	text('LINES', LEFT, y, { size: 8.5, font: bold, color: GREY });
	y -= 3;
	drawHead();
	for (const l of b.lines || []) {
		const desc = wrap(l.description, reg, 8.5, COLS[1] - 3);
		const went = wentTo(l, poDates).flatMap(([t, isBold]) => wrap(t, isBold ? bold : reg, 7.5, COLS[6] - 3).map((x) => [x, isBold]));
		const h = Math.max(desc.length * 3.8, went.length * 3.5, 3.8) + 3.4;
		if (y - h < BOTTOM + 8) { newPage(); drawHead(); }
		const top = y - 4.6;
		text(String(l.lineNo), COL_X[1] - 1.5, top, { size: 8.5, color: GREY, right: true });
		desc.forEach((d, i) => text(d, COL_X[1] + 1.5, top - i * 3.8, { size: 8.5 }));
		text(`${num(l.qty)} ${l.unit || ''}`.trim(), COL_X[3] - 1.5, top, { size: 8.5, right: true });
		text(money(l.rate, b.currency), COL_X[4] - 1.5, top, { size: 8.5, right: true });
		if (l.discPct) text(`${num(l.discPct)}%`, COL_X[5] - 1.5, top, { size: 8.5, right: true });
		text(money(l.amount, b.currency), COL_X[6] - 1.5, top, { size: 8.5, right: true });
		went.forEach(([t, isBold], i) => text(t, COL_X[6] + 1.5, top - i * 3.5, { size: 7.5, font: isBold ? bold : reg, color: t === 'not mapped' || t === 'for stock' ? GREY : BLACK }));
		y -= h;
		hline(y);
	}

	// Charges and total, on the right.
	const c = b.checks || {};
	const rows = [['Lines', c.lineSum], ['Discount', -(b.discount || 0)], ['Packing', b.packing], ['Freight', b.freight], ['Other charges', b.otherCharges],
		['CGST', b.cgst], ['SGST', b.sgst], ['IGST', b.igst], ['Round off', b.roundOff]].filter(([, v]) => Number(v));
	const sumsH = rows.length * 5.6 + 9;
	if (y - sumsH - 6 < BOTTOM + 8) newPage();
	y -= 4;
	const sx = LEFT + WIDTH - 80;
	for (const [label, v] of rows) {
		text(label, sx + 1.5, y - 4, { size: 8.5 });
		text(money(v, b.currency), LEFT + WIDTH - 1.5, y - 4, { size: 8.5, right: true });
		y -= 5.6;
		page.drawLine({ start: { x: sx * MM, y: y * MM }, end: { x: (LEFT + WIDTH) * MM, y: y * MM }, thickness: 0.4, color: LINE });
	}
	page.drawLine({ start: { x: sx * MM, y: y * MM }, end: { x: (LEFT + WIDTH) * MM, y: y * MM }, thickness: 1, color: GREY });
	text('Bill total', sx + 1.5, y - 5.5, { size: 10, font: bold });
	text(money(b.total, b.currency), LEFT + WIDTH - 1.5, y - 5.5, { size: 10, font: bold, right: true });
	y -= 9;

	// Footer on every summary page.
	const footer = `CDC Maintenance - ${b.billId}: bill and mapping. ${filePages ? `The supplier's bill follows (${filePages} page${filePages === 1 ? '' : 's'}).` : 'No file of the bill is attached.'}`;
	for (const p of doc.getPages()) {
		p.drawText(latin1(footer), { x: LEFT * MM, y: 8 * MM, size: 7.5, font: reg, color: GREY });
	}
}

/** A page saying a file could not be put in, so the PDF still downloads. */
function notePage(doc, font, message) {
	const p = doc.addPage([A4.w * MM, A4.h * MM]);
	wrap(message, font, 11, WIDTH).forEach((l, i) => p.drawText(l, { x: LEFT * MM, y: (A4.h - 30 - i * 6) * MM, size: 11, font, color: GREY }));
}

/**
 * The bill as one PDF. `bill`: presentBill({ full: true }); `files`:
 * [{ name, type, buffer }] in the order uploaded; `poDates`: PO no. → date.
 */
export async function buildBillPdf(bill, files = [], poDates = {}) {
	const doc = await PDFDocument.create();
	doc.setTitle(`Bill ${bill.billId}${bill.billNo ? ` (${bill.billNo})` : ''}`);
	doc.setCreator('CDC Maintenance');
	const fonts = { reg: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };

	// Count the bill's own pages first, for the footer; then the summary goes in front.
	const parts = [];
	for (const f of files) {
		try {
			if (f.type === 'application/pdf') {
				const src = await PDFDocument.load(f.buffer, { ignoreEncryption: true });
				parts.push({ kind: 'pdf', src, count: src.getPageCount() });
			} else {
				const { default: sharp } = await import('sharp');
				// Turned upright from the phone's EXIF, and kept to a sensible size.
				const jpg = await sharp(f.buffer).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
				parts.push({ kind: 'image', jpg, count: 1 });
			}
		} catch {
			parts.push({ kind: 'note', message: `${f.name || 'A file'} of this bill could not be put into the PDF. Open it from the bill page in CDC Maintenance.`, count: 1 });
		}
	}
	drawSummary(doc, fonts, bill, parts.reduce((n, p) => n + p.count, 0), poDates);

	for (const part of parts) {
		if (part.kind === 'pdf') {
			const pages = await doc.copyPages(part.src, part.src.getPageIndices());
			pages.forEach((p) => doc.addPage(p));
		} else if (part.kind === 'image') {
			const img = await doc.embedJpg(part.jpg);
			const wide = img.width > img.height;
			const [pw, ph] = wide ? [A4.h, A4.w] : [A4.w, A4.h];
			const p = doc.addPage([pw * MM, ph * MM]);
			const margin = 8;
			const scale = Math.min(((pw - 2 * margin) * MM) / img.width, ((ph - 2 * margin) * MM) / img.height);
			const w = img.width * scale;
			const h = img.height * scale;
			p.drawImage(img, { x: (pw * MM - w) / 2, y: (ph * MM - h) / 2, width: w, height: h });
		} else {
			notePage(doc, fonts.reg, part.message);
		}
	}
	return Buffer.from(await doc.save());
}

/**
 * A purchase order as the page sent to the supplier, laid out like the
 * register's PO Format INR sheet (PO/CDC-K/298/26-27): logo and company
 * header, PO no. and date, supplier, bill-to / ship-to with the live-location
 * links, the item table, the sums, the amount in words, the special
 * instructions and an empty signature box (signed by hand after printing).
 *
 * A4 portrait. Long POs run on to further pages, the table header repeated;
 * the sums and signature go on the last page. A USD PO (supplier abroad)
 * reads as the register's PO Format USD: ZIP for PIN, its charge labels,
 * "Other Reference", dollar grouping and "USD … " in words.
 */

import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { PDFDocument, StandardFonts, rgb, PDFName, PDFString } from 'pdf-lib';
import { PO_COMPANY, PO_PLANTS } from '../config.js';
import { poTotals, amountInWords, money, lineAmount } from './po-money.js';
import { latin1 } from './labels-pdf.js';

const MM = 72 / 25.4;
const PAGE = { w: 210, h: 297 };
const LEFT = 15;
const WIDTH = 180;
const BOTTOM = 12;
/** Column widths in mm, in the proportions of the register sheet's columns A–G. */
const COLS = [12.4, 61, 19.9, 14.3, 15.9, 23.6, 32.9];
const COL_X = COLS.reduce((xs, w, i) => [...xs, xs[i] + w], [LEFT]);
const ROW = 5;
const MIN_ROWS = 14;
const BLACK = rgb(0, 0, 0);
const LINK = rgb(0.07, 0.33, 0.8);

const LOGO_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'images', 'cdc logo.png');

const SPECIAL = [
	['1) Please quote this order no. in all supply documents and correspondence.', true],
	['2) Please notify immediately if you cannot supply this material as per the delivery schedule given above.', false],
	['3) Please send commercial invoice to our registered office address given above.', false],
	['4) Supplies are liable for rejection if the consignment is not supplied as per our required specifications.', false],
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-12-02 → 2-Dec-2026 */
export function poDate(ymd) {
	const [y, m, d] = String(ymd).split('-').map(Number);
	return `${d}-${MONTHS[m - 1]}-${y}`;
}

const qtyText = (n) => (Number(n) || 0).toFixed(2);

/** Words split into lines that fit `width` (mm); words too long for a line are cut. */
function wrap(text, font, size, width) {
	const out = [];
	for (const para of String(text ?? '').replace(/\r/g, '').split('\n')) {
		const max = width * MM;
		let line = '';
		for (const word of latin1(para).split(/\s+/).filter(Boolean)) {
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

export async function buildPoPdf(po) {
	const doc = await PDFDocument.create();
	doc.setTitle(`Purchase Order ${po.poNo}`);
	doc.setAuthor(PO_COMPANY.name);
	const f = { r: await doc.embedFont(StandardFonts.Helvetica), b: await doc.embedFont(StandardFonts.HelveticaBold) };
	const logoBytes = existsSync(LOGO_PATH) ? readFileSync(LOGO_PATH) : null;
	const logo = logoBytes ? await (logoBytes[0] === 0xff && logoBytes[1] === 0xd8 ? doc.embedJpg(logoBytes) : doc.embedPng(logoBytes)) : null;
	const conf = PO_PLANTS[po.plant] || PO_PLANTS.PAN;
	const t = poTotals(po);
	const usd = po.currency === 'USD';
	const fmt = (n) => money(n, po.currency);

	let page;
	let y; // mm from the top
	let boxTop;

	const Y = (top) => (PAGE.h - top) * MM;
	const text = (s, x, top, { font = f.r, size = 8, align = 'left', width = 0, color = BLACK } = {}) => {
		const str = latin1(s);
		const w = font.widthOfTextAtSize(str, size);
		let px = x * MM;
		if (align === 'center') px = (x + width / 2) * MM - w / 2;
		if (align === 'right') px = (x + width) * MM - w - 1.2 * MM;
		else if (align === 'left') px += 1.2 * MM;
		page.drawText(str, { x: px, y: Y(top) - size * 0.85, size, font, color });
		return w / MM;
	};
	const hline = (top, x1 = LEFT, x2 = LEFT + WIDTH, thickness = 0.6) => page.drawLine({ start: { x: x1 * MM, y: Y(top) }, end: { x: x2 * MM, y: Y(top) }, thickness, color: BLACK });
	const vline = (x, top, bottom, thickness = 0.6) => page.drawLine({ start: { x: x * MM, y: Y(top) }, end: { x: x * MM, y: Y(bottom) }, thickness, color: BLACK });
	const link = (url, x, top, w, h) => {
		const annot = doc.context.obj({
			Type: 'Annot', Subtype: 'Link', Rect: [x * MM, Y(top + h), (x + w) * MM, Y(top)], Border: [0, 0, 0],
			A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
		});
		const ref = doc.context.register(annot);
		const annots = page.node.lookup(PDFName.of('Annots'));
		if (annots) annots.push(ref);
		else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
	};
	const closeBox = () => {
		page.drawRectangle({ x: LEFT * MM, y: Y(y), width: WIDTH * MM, height: (y - boxTop) * MM, borderColor: BLACK, borderWidth: 0.8 });
	};

	const tableHeader = () => {
		hline(y);
		['Sr. No.', 'Item Descriptions', 'Qty', 'UoM', 'Rate', 'Net Amount', 'Delivery Terms'].forEach((h, i) => {
			text(h, COL_X[i], y + 1.3, { font: f.b, size: 9, align: i === 1 ? 'left' : 'center', width: COLS[i] });
		});
		y += ROW + 0.5;
		hline(y);
	};

	const newPage = (first) => {
		page = doc.addPage([PAGE.w * MM, PAGE.h * MM]);
		if (first) {
			if (logo) page.drawImage(logo, { x: LEFT * MM, y: Y(30), width: 19 * MM, height: 19 * MM });
			const cx = LEFT + 20;
			const cw = WIDTH - 40;
			text(PO_COMPANY.name, cx, 12, { font: f.b, size: 12, align: 'center', width: cw });
			let hy = 18;
			for (const line of [...conf.header, `GSTIN : ${conf.gstin}`, `State Name : ${conf.state}, Code : ${conf.stateCode}`]) {
				text(line, cx, hy, { font: f.b, size: 7.5, align: 'center', width: cw });
				hy += 4;
			}
			y = 38;
		} else {
			text(`Purchase Order ${po.poNo} (continued)`, LEFT, 12, { font: f.b, size: 9 });
			y = 18;
		}
		boxTop = y;
	};

	// ── first page head ────────────────────────────────────────────────
	newPage(true);
	text('PURCHASE ORDER', LEFT, y + 1.3, { font: f.b, size: 11, align: 'center', width: WIDTH });
	y += 6.5;
	hline(y);
	y += 2.5;
	hline(y);
	text('PO No', LEFT, y + 1.4, { font: f.b, size: 9 });
	text(po.poNo, LEFT + COLS[0], y + 1.4, { font: f.b, size: 9 });
	text('PO DATE', COL_X[5], y + 1.4, { font: f.b, size: 9 });
	text(poDate(po.date), COL_X[6], y + 1.4, { font: f.b, size: 9, align: 'right', width: COLS[6] });
	vline(COL_X[5], y, y + ROW + 1);
	y += ROW + 1;
	hline(y);
	y += 2.5;
	hline(y);

	const s = po.supplier || {};
	text('SUPPLIER:', LEFT, y + 1, { font: f.b, size: 9 });
	y += ROW;
	for (const line of [s.name, s.address1, s.address2, s.address3].filter(Boolean)) {
		for (const part of wrap(line, f.b, 9, WIDTH - 60)) {
			text(part, LEFT, y + 0.6, { font: f.b, size: 9 });
			y += 4.6;
		}
	}
	y += 1.5;
	text(`City - ${s.city || ''}`, LEFT, y + 0.6, { font: f.b, size: 9 });
	text(`${usd ? 'ZIP' : 'PIN'} - ${s.pin || ''}`, COL_X[2], y + 0.6, { font: f.b, size: 9 });
	text(`State - ${s.state || ''}`, COL_X[5], y + 0.6, { font: f.b, size: 9 });
	y += 4.6;
	text(`GSTIN - ${s.gstin || ''}`, LEFT, y + 0.6, { font: f.b, size: 9 });
	y += 5;
	hline(y);

	const addrRow = (label, value) => {
		const a = conf.addresses.find((x) => x.text === value);
		const lines = wrap(`${label}: ${value || ''}`, f.b, 5.6, a?.mapUrl ? COL_X[6] - LEFT - 1 : WIDTH - 2);
		for (const [i, line] of lines.entries()) text(line, LEFT, y + 0.6 + i * 2.6, { font: f.b, size: 5.6 });
		if (a?.mapUrl) {
			const w = text(a.mapLabel, COL_X[6], y + 0.4, { size: 7, color: LINK });
			link(a.mapUrl, COL_X[6] + 1, y, w + 0.5, 3);
		}
		y += Math.max(3.4, lines.length * 2.6 + 0.8);
		hline(y, LEFT, LEFT + WIDTH, 0.4);
	};
	addrRow('BILL TO', po.billTo);
	addrRow('SHIP TO', po.shipTo);
	y += 3;
	text('Please supply the following item(s) subject to the terms and condition stated below :', LEFT, y, { size: 8 });
	y += 4.2;

	// ── item table ─────────────────────────────────────────────────────
	const FOOT = 8 * ROW + 8 + 34; // sums, amount in words, instructions and signature
	tableHeader();
	let tableTop = y - ROW - 0.5;
	const lines = po.lines || [];
	const rows = lines.map((l, i) => ({ l, i, desc: wrap(l.description, f.r, 7.5, COLS[1] - 2.4) }));
	const pctText = (n) => `${Number(n).toFixed(2).replace(/\.?0+$/, '')}%`;
	const fill = Math.max(0, MIN_ROWS - rows.length);
	const all = [...rows, ...Array.from({ length: fill }, () => null)];
	const gridDown = (from, to) => COL_X.slice(1, -1).forEach((x) => vline(x, from, to, 0.4));
	for (const [k, r] of all.entries()) {
		// A line with a discount shows it under its rate, so it needs two text rows.
		const h = r ? Math.max(ROW - 1, r.desc.length * 3.2 + 1, r.l.discPct ? 2 * 3.2 + 1 : 0) : ROW - 1;
		const isLast = k === all.length - 1;
		if (y + h + (isLast ? ROW + FOOT : 0) > PAGE.h - BOTTOM) {
			if (!r) continue; // spare blank rows can go
			gridDown(tableTop, y);
			closeBox();
			newPage(false);
			tableHeader();
			tableTop = y - ROW - 0.5;
		}
		if (r) {
			const top = y + 0.5;
			text(String(r.i + 1), COL_X[0], top, { size: 7.5, align: 'center', width: COLS[0] });
			r.desc.forEach((d, j) => text(d, COL_X[1], top + j * 3.2, { size: 7.5 }));
			text(qtyText(r.l.qty), COL_X[2], top, { size: 7.5, align: 'center', width: COLS[2] });
			text(r.l.unit || '', COL_X[3], top, { size: 7.5, align: 'center', width: COLS[3] });
			text(fmt(r.l.rate), COL_X[4], top, { size: 7.5, align: 'right', width: COLS[4] });
			if (r.l.discPct) text(`less ${pctText(r.l.discPct)}`, COL_X[4], top + 3.2, { size: 6.5, align: 'right', width: COLS[4] });
			text(fmt(lineAmount(r.l)), COL_X[5], top, { size: 7.5, align: 'right', width: COLS[5] });
			if (r.i === 0 && po.deliveryTerms) {
				wrap(po.deliveryTerms, f.r, 7, COLS[6] - 2.4).slice(0, Math.floor(h / 3)).forEach((d, j) => text(d, COL_X[6], top + j * 3, { size: 7 }));
			}
		}
		y += h;
		hline(y, LEFT, LEFT + WIDTH, 0.3);
	}
	gridDown(tableTop, y);

	// Total row
	hline(y, LEFT, LEFT + WIDTH, 0.8);
	text('Total', LEFT, y + 1.2, { font: f.b, size: 10 });
	text(qtyText(t.qty), COL_X[2], y + 1.2, { font: f.b, size: 10, align: 'center', width: COLS[2] });
	text(fmt(t.basic), COL_X[5], y + 1.2, { font: f.b, size: 10, align: 'right', width: COLS[5] });
	COL_X.slice(2, -1).forEach((x) => vline(x, y, y + ROW + 1, 0.4));
	y += ROW + 1;
	hline(y, LEFT, LEFT + WIDTH, 0.8);

	// ── sums (right) and terms (left) ──────────────────────────────────
	const sumsTop = y;
	const pct = (n) => `${Number(n).toFixed(2)}%`;
	const sums = [
		[usd ? 'Total' : 'Total Basic', '', t.basic, true],
		[t.discount ? (usd ? 'Discount' : 'Less: Discount') : '', '', t.discount, false],
		[t.packing ? (usd ? 'Packing & Forwarding Charges' : 'Packing Charges') : '', '', t.packing, false],
		[t.freight ? (usd ? 'Freight Charges' : 'Freight') : '', '', t.freight, false],
		[po.cgst ? 'CGST' : '', po.cgst ? pct(po.cgst) : '', t.cgst, false],
		[po.sgst ? 'SGST' : '', po.sgst ? pct(po.sgst) : '', t.sgst, false],
		[po.igst ? 'IGST' : '', po.igst ? pct(po.igst) : '', t.igst, false],
	];
	for (const [label, rate, amount, bold] of sums) {
		if (label) {
			text(label, COL_X[2], y + 1, { font: f.b, size: 9 });
			if (rate) text(rate, COL_X[3], y + 1, { font: f.b, size: 9 });
			text(fmt(amount), COL_X[6], y + 1, { font: f.b, size: 9, align: 'right', width: COLS[6] });
		}
		if (bold) hline(y + ROW, COL_X[2], LEFT + WIDTH, 0.4);
		y += ROW;
	}
	hline(y, COL_X[2], LEFT + WIDTH, 0.6);
	text('Total Amount', COL_X[2], y + 1, { font: f.b, size: 9 });
	text(fmt(t.total), COL_X[6], y + 1, { font: f.b, size: 9, align: 'right', width: COLS[6] });
	y += ROW;
	vline(COL_X[2], sumsTop, y, 0.6);
	vline(COL_X[6], sumsTop, y, 0.4);

	let ly = sumsTop + 1;
	text('Payment Terms:', LEFT, ly, { font: f.b, size: 9 });
	if (po.paymentTerms) {
		for (const part of wrap(po.paymentTerms, f.r, 7.5, COL_X[2] - LEFT - 2.4).slice(0, 2)) {
			ly += 3.6;
			text(part, LEFT, ly, { size: 7.5 });
		}
	}
	ly = Math.max(ly + 4.2, sumsTop + ROW + 0.5);
	hline(ly - 0.5, LEFT, COL_X[2], 0.4);
	text(usd ? 'Other Reference :' : 'Other Terms :', LEFT, ly, { size: 8 });
	for (const part of wrap(po.otherTerms, f.r, 7.5, COL_X[2] - LEFT - 2.4)) {
		ly += 3.4;
		if (ly > y - 3) break;
		text(part, LEFT, ly, { size: 7.5 });
	}
	hline(y, LEFT, LEFT + WIDTH, 0.8);

	// ── amount in words, instructions, signature ───────────────────────
	text(amountInWords(t.total, po.currency), LEFT, y + 1.6, { font: f.b, size: 10 });
	y += 7;
	hline(y, LEFT, LEFT + WIDTH, 0.6);
	y += 2.5;
	hline(y, LEFT, LEFT + WIDTH, 0.6);
	const signX = COL_X[5] - 6;
	text('Special Instructions', LEFT, y + 1, { size: 7.5 });
	SPECIAL.forEach(([line, bold], i) => text(line, LEFT, y + 4.6 + i * 3.4, { font: bold ? f.b : f.r, size: 6.8 }));
	text(`For ${PO_COMPANY.signName}`, signX, y + 1, { font: f.b, size: 10, align: 'center', width: LEFT + WIDTH - signX });
	text('(Authorised Signatory)', signX, y + 25, { font: f.b, size: 10, align: 'center', width: LEFT + WIDTH - signX });
	y += 31;
	closeBox();

	const pages = doc.getPages();
	if (pages.length > 1) {
		pages.forEach((p, i) => {
			const label = `Page ${i + 1} of ${pages.length}`;
			p.drawText(label, { x: (LEFT + WIDTH) * MM - f.r.widthOfTextAtSize(label, 7), y: 6 * MM, size: 7, font: f.r, color: BLACK });
		});
	}
	return Buffer.from(await doc.save());
}

/**
 * The QR label sheets as a PDF, for downloading and sending to a printer.
 *
 * Same content as the Print view on the QR labels page, drawn with vector QR
 * codes so they stay sharp at any size:
 *
 *   small  21 a page, 63.5 × 38.1 mm, on the standard A4 21-up label grid
 *          (L7160 layout), so it prints on plain paper or on label sheets
 *   large  6 a page, 95 × 90 mm, for the machine whiteboard
 *
 * The PDF uses the built-in Helvetica/Courier fonts, so the label text is in
 * English; the Bengali / Hindi / Gujarati "scan to report" line of the large
 * on-screen label is left out.
 */

import qr from 'qr-image';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { qrUrl } from './machines.js';

const MM = 72 / 25.4;
const A4 = { w: 210, h: 297 };

export const LAYOUTS = {
	small: { cols: 3, rows: 7, w: 63.5, h: 38.1, left: 7.2, top: 15.15, gapX: 2.55, gapY: 0, qr: 29 },
	large: { cols: 2, rows: 3, w: 95, h: 90, left: 8, top: 8, gapX: 4, gapY: 4, qr: 50 },
};

/** The built-in fonts only know Latin-1: anything else would stop the PDF. */
export function latin1(s) {
	return String(s ?? '')
		.replace(/[‐-―]/g, '-')
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[^\x20-\x7e\xa0-\xff]/g, '');
}

/** Breaks text into at most `max` lines that fit `width`; the last one ends in "…" if cut. */
export function fitLines(text, font, size, width, max) {
	const words = latin1(text).split(/\s+/).filter(Boolean);
	const lines = [];
	let line = '';
	const fits = (s) => font.widthOfTextAtSize(s, size) <= width;
	for (let i = 0; i < words.length; i += 1) {
		const next = line ? `${line} ${words[i]}` : words[i];
		if (fits(next)) { line = next; continue; }
		if (line) lines.push(line);
		line = words[i];
		if (lines.length === max) { line = ''; break; }
	}
	if (line && lines.length < max) lines.push(line);
	const used = lines.join(' ').split(/\s+/).filter(Boolean).length;
	if (used < words.length && lines.length) {
		let last = lines[lines.length - 1];
		while (last && !fits(`${last}…`)) last = last.slice(0, -1).trimEnd();
		lines[lines.length - 1] = `${last}…`;
	}
	// A single word longer than the width: cut it.
	return lines.map((l) => {
		let s = l;
		while (s.length > 1 && !fits(s)) s = `${s.slice(0, -2)}…`;
		return s;
	});
}

/** The QR code as one SVG path of unit squares, with a one-module quiet zone. */
export function qrPath(text) {
	const matrix = qr.matrix(text, 'M');
	const n = matrix.length;
	let d = '';
	for (let y = 0; y < n; y += 1) {
		for (let x = 0; x < n; x += 1) {
			if (matrix[y][x]) d += `M${x + 1} ${y + 1}h1v1h-1z`;
		}
	}
	return { d, modules: n + 2 };
}

function drawQr(page, text, x, y, size) {
	const { d, modules } = qrPath(text);
	// drawSvgPath puts the path's origin at (x, y) with y growing downward.
	page.drawSvgPath(d, { x, y: y + size, scale: size / modules, color: rgb(0, 0, 0), borderWidth: 0 });
}

function dashedBox(page, x, y, w, h) {
	page.drawRectangle({ x, y, width: w, height: h, borderColor: rgb(0.7, 0.7, 0.7), borderWidth: 0.6, borderDashArray: [3, 2], color: undefined });
}

/** machines: [{ assetId, name, plantName, departmentName }] in label order. */
export async function buildLabelsPdf(machines, size = 'small') {
	const L = LAYOUTS[size] || LAYOUTS.small;
	const doc = await PDFDocument.create();
	doc.setTitle(`CDC Maintenance QR labels (${machines.length})`);
	doc.setCreator('CDC Maintenance');
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const mono = await doc.embedFont(StandardFonts.CourierBold);
	const grey = rgb(0.33, 0.33, 0.33);
	const perPage = L.cols * L.rows;

	let page = null;
	machines.forEach((m, i) => {
		if (i % perPage === 0) page = doc.addPage([A4.w * MM, A4.h * MM]);
		const slot = i % perPage;
		const col = slot % L.cols;
		const row = Math.floor(slot / L.cols);
		// Cell in points, with y measured from the bottom of the page.
		const x = (L.left + col * (L.w + L.gapX)) * MM;
		const top = (A4.h - L.top - row * (L.h + L.gapY)) * MM;
		const w = L.w * MM;
		const h = L.h * MM;
		const y = top - h;
		dashedBox(page, x + 0.5, y + 0.5, w - 1, h - 1);
		const url = qrUrl(m.assetId);
		const meta = `CDC ${m.plantName} · ${m.departmentName}`;

		if (size === 'large') {
			const q = L.qr * MM;
			const cx = x + w / 2;
			const black = rgb(0, 0, 0);
			// QR, then the lines of text; the whole block is centred in the label.
			const rows = [
				{ text: latin1(m.assetId), font: mono, size: 20, color: black, gapBefore: 3.5 * MM },
				...fitLines(m.name, bold, 13, w - 8 * MM, 2).map((t, k) => ({ text: t, font: bold, size: 13, color: black, gapBefore: k ? 0 : 1 * MM })),
				...fitLines(meta, regular, 9, w - 8 * MM, 1).map((t) => ({ text: t, font: regular, size: 9, color: grey, gapBefore: 1 * MM })),
				{ text: 'Scan to report a problem', font: regular, size: 9, color: grey, gapBefore: 0 },
			];
			const lineH = (r) => r.size * 1.2;
			const blockH = q + rows.reduce((s, r) => s + r.gapBefore + lineH(r), 0);
			let cursor = top - (h - blockH) / 2;
			drawQr(page, url, cx - q / 2, cursor - q, q);
			cursor -= q;
			for (const r of rows) {
				cursor -= r.gapBefore + lineH(r);
				page.drawText(r.text, { x: cx - r.font.widthOfTextAtSize(r.text, r.size) / 2, y: cursor + r.size * 0.2, size: r.size, font: r.font, color: r.color });
			}
			return;
		}

		const pad = 3 * MM;
		const q = L.qr * MM;
		drawQr(page, url, x + pad, y + (h - q) / 2, q);
		const tx = x + pad + q + 2.5 * MM;
		const tw = x + w - pad - tx;
		const lines = [];
		lines.push({ text: fitLines(m.assetId, mono, 10.5, tw, 1)[0] || '', font: mono, size: 10.5, color: rgb(0, 0, 0), after: 1.5 });
		for (const l of fitLines(m.name, bold, 8.5, tw, 2)) lines.push({ text: l, font: bold, size: 8.5, color: rgb(0, 0, 0), after: 0.6 });
		lines[lines.length - 1].after = 1.5;
		for (const l of fitLines(meta, regular, 7, tw, 2)) lines.push({ text: l, font: regular, size: 7, color: grey, after: 0.4 });
		lines[lines.length - 1].after = 1.2;
		for (const l of fitLines('Scan to report a problem', regular, 6.5, tw, 2)) lines.push({ text: l, font: regular, size: 6.5, color: grey, after: 0.3 });
		// Centre the block of text vertically in the label.
		const blockH = lines.reduce((s, l) => s + l.size + l.after * MM * 0.5, 0);
		let cursor = y + h / 2 + blockH / 2;
		for (const l of lines) {
			cursor -= l.size;
			page.drawText(l.text, { x: tx, y: cursor, size: l.size, font: l.font, color: l.color });
			cursor -= l.after * MM * 0.5;
		}
	});
	if (!machines.length) doc.addPage([A4.w * MM, A4.h * MM]);
	return Buffer.from(await doc.save());
}

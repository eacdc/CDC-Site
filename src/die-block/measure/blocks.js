/**
 * Measure foil block and emboss block artwork PDFs (Illustrator exports).
 *
 * Foil block: the largest stroked, unfilled rectangle is the block size (mm);
 * pieces come from a "9 PCS" style text note.
 *
 * Emboss block: the upper set of blocks sits above a label starting with
 * "MALE"; the bounding box of every drawing at least 10 mm wide above that
 * label is the artwork extent (cm).
 */

import { getDrawings, getText, getWords, pageSizeMm, ptToMm, PT_PER_MM } from './pdf.js';
import { round1, round2 } from './round.js';

const PCS_RE = /(\d+)\s*PCS/i;
const MIN_EMBOSS_DRAWING_MM = 10.0;

function result(method, wMm, hMm) {
	return { method, page_w_mm: round1(wMm), page_h_mm: round1(hMm), width_mm: null, height_mm: null, pieces: null, warnings: [], width_cm: null, height_cm: null };
}

/** width_cm / height_cm from the mm figures. */
function withCm(m) {
	m.width_cm = m.width_mm === null ? null : round2(m.width_mm / 10);
	m.height_cm = m.height_mm === null ? null : round2(m.height_mm / 10);
	return m;
}

const area = (r) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
const isEmpty = (r) => r[0] >= r[2] || r[1] >= r[3];
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Sine of the angle at p between p->c and p->q (PyMuPDF's util_sine_between). */
function sineAt(c, p, q) {
	const a = [c[0] - p[0], c[1] - p[1]];
	const b = [q[0] - p[0], q[1] - p[1]];
	const la = Math.hypot(...a);
	const lb = Math.hypot(...b);
	if (!la || !lb) return 0;
	return Math.abs(a[0] * b[1] - a[1] * b[0]) / (la * lb);
}

/** A quad with three right-angled corners (PyMuPDF's Quad.is_rectangular), as its bounding rect. */
function quadRect(q) {
	const [ul, ur, ll, lr] = q;
	const EPS = 1e-5;
	if (Math.abs(sineAt(ul, ur, lr) - 1) > EPS || Math.abs(sineAt(ur, lr, ll) - 1) > EPS || Math.abs(sineAt(lr, ll, ul) - 1) > EPS) return null;
	const xs = [ul[0], ur[0], ll[0], lr[0]];
	const ys = [ul[1], ur[1], ll[1], lr[1]];
	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * A drawing that is one rectangle: an 're' item, an axis-aligned quad, or four
 * straight lines that close into an axis-aligned box.
 */
export function axisRect(items) {
	if (items.length === 1 && items[0][0] === 're') {
		const [x0, y0, x1, y1] = items[0][1];
		return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
	}
	if (items.length === 1 && items[0][0] === 'qu') return quadRect(items[0][1]);
	if (items.length >= 3 && items.length <= 5 && items.every((it) => it[0] === 'l')) {
		const pts = [...items.map((it) => it[1]), items[items.length - 1][2]];
		const ok = pts.slice(1).every((b, i) => Math.abs(pts[i][0] - b[0]) < 0.5 || Math.abs(pts[i][1] - b[1]) < 0.5);
		if (ok) return pts.reduce((r, p) => union(r, [p[0], p[1], p[0], p[1]]), [pts[0][0], pts[0][1], pts[0][0], pts[0][1]]);
	}
	return null;
}

export function measureFoil(doc) {
	const page = doc.loadPage(0);
	const [wMm, hMm] = pageSizeMm(page);
	const m = result('outline', wMm, hMm);

	let best = null;
	for (const d of getDrawings(page)) {
		if (d.type !== 's' || d.fill !== null) continue; // stroked and unfilled only
		const r = axisRect(d.items || []);
		if (!r || isEmpty(r)) continue;
		if (!best || area(r) > area(best)) best = r;
	}
	if (!best) {
		m.method = 'manual';
		m.warnings.push('No block outline found. Type the block size by hand.');
	} else {
		// the outline is drawn on its stroke centre line; report it as drawn
		m.width_mm = round1(ptToMm(best[2] - best[0]));
		m.height_mm = round1(ptToMm(best[3] - best[1]));
	}
	const hit = PCS_RE.exec(getText(page));
	if (hit) m.pieces = Number(hit[1]);
	return withCm(m);
}

export function measureEmboss(doc) {
	const page = doc.loadPage(0);
	const [wMm, hMm] = pageSizeMm(page);
	const m = result('male_label', wMm, hMm);

	let labelTop = null;
	for (const [, y0, , , text] of getWords(page)) {
		if (text.toUpperCase().startsWith('MALE')) labelTop = labelTop === null ? y0 : Math.min(labelTop, y0);
	}
	if (labelTop === null) {
		m.method = 'manual';
		m.warnings.push('The MALE label was not found. Type the artwork extent by hand.');
		return withCm(m);
	}

	const minW = MIN_EMBOSS_DRAWING_MM * PT_PER_MM;
	let box = null;
	for (const d of getDrawings(page)) {
		const r = d.rect;
		if (r[2] - r[0] < minW || r[3] > labelTop) continue;
		box = box ? union(box, r) : [...r];
	}
	if (!box) {
		m.method = 'manual';
		m.warnings.push('No artwork found above the MALE label. Type the extent by hand.');
		return withCm(m);
	}
	m.width_mm = round1(ptToMm(box[2] - box[0]));
	m.height_mm = round1(ptToMm(box[3] - box[1]));
	return withCm(m);
}

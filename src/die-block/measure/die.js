/**
 * Measure rule length on an ArtiosCAD die keyline PDF.
 *
 * Rules (build spec, "Die keylines"):
 * - read every vector drawing on page 1 with its layer, stroke colour and width
 * - keep the Cuts and Creases layers only
 * - sum each segment: lines by distance, Bezier curves in 64 steps,
 *   rectangles and quads by perimeter; points / 72 = inches
 * - a straight segment of 3 mm or shorter is perforation (short Bezier curves
 *   are rounded corners, not perforation); perforation is counted once and
 *   taken out of the cut and crease figures
 * - fallback when the layers are missing: black strokes of width 1.0 are cuts,
 *   red strokes of width about 0.54 are creases
 */

import { getDrawings, pageSizeMm, PT_PER_IN, PT_PER_MM } from './pdf.js';
import { round1 } from './round.js';

const PERFORATION_MAX_MM = 3.0;
const BEZIER_STEPS = 64;
const WOOD_W_MM = 1040.0;
const WOOD_H_MM = 724.0;

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

function bezierLen(p0, p1, p2, p3, steps = BEZIER_STEPS) {
	let total = 0;
	let prev = p0;
	for (let i = 1; i <= steps; i++) {
		const t = i / steps;
		const mt = 1 - t;
		const x = mt ** 3 * p0[0] + 3 * mt ** 2 * t * p1[0] + 3 * mt * t ** 2 * p2[0] + t ** 3 * p3[0];
		const y = mt ** 3 * p0[1] + 3 * mt ** 2 * t * p1[1] + 3 * mt * t ** 2 * p2[1] + t ** 3 * p3[1];
		total += Math.hypot(x - prev[0], y - prev[1]);
		prev = [x, y];
	}
	return total;
}

/** [item kind, length in points] for every segment of one drawing. */
export function segmentsPt(drawing) {
	const out = [];
	for (const item of drawing.items || []) {
		const kind = item[0];
		if (kind === 'l') out.push([kind, dist(item[1], item[2])]);
		else if (kind === 'c') out.push([kind, bezierLen(item[1], item[2], item[3], item[4])]);
		else if (kind === 're') {
			const [x0, y0, x1, y1] = item[1];
			out.push([kind, 2 * (Math.abs(x1 - x0) + Math.abs(y1 - y0))]);
		} else if (kind === 'qu') {
			const [ul, ur, ll, lr] = item[1];
			out.push([kind, dist(ul, ur) + dist(ur, lr) + dist(lr, ll) + dist(ll, ul)]);
		}
	}
	return out;
}

function layerKind(layer) {
	if (!layer) return null;
	const name = layer.trim().toLowerCase();
	if (name.startsWith('cut')) return 'cut';
	if (name.startsWith('crease')) return 'crease';
	return 'other';
}

function colourKind(d) {
	const col = d.color;
	const width = d.width || 0;
	if (!col || !['s', 'fs'].includes(d.type)) return null;
	const [r, g, b] = [...col, 0, 0, 0];
	if (r < 0.15 && g < 0.15 && b < 0.15 && Math.abs(width - 1.0) < 0.05) return 'cut';
	if (r > 0.8 && g < 0.25 && b < 0.25 && Math.abs(width - 0.54) < 0.08) return 'crease';
	return null;
}

export function measureDie(doc) {
	const page = doc.loadPage(0);
	const [wMm, hMm] = pageSizeMm(page);
	const drawings = getDrawings(page);

	const hasLayers = drawings.some((d) => ['cut', 'crease'].includes(layerKind(d.layer)));
	const classify = hasLayers ? (d) => layerKind(d.layer) : colourKind;

	const perfMaxPt = PERFORATION_MAX_MM * PT_PER_MM;
	const totals = { cut: 0, crease: 0 };
	const perf = { cut: 0, crease: 0 };
	let n = 0;
	for (const d of drawings) {
		const kind = classify(d);
		if (!(kind in totals)) continue;
		for (const [segKind, seg] of segmentsPt(d)) {
			if (seg <= 0) continue;
			n += 1;
			totals[kind] += seg;
			// Only straight lines count as perforation: short curves are the rounded
			// corners of ordinary cuts (verified on the sample dies).
			if (segKind === 'l' && seg <= perfMaxPt) perf[kind] += seg;
		}
	}

	const m = {
		method: hasLayers ? 'layers' : 'colour',
		page_w_mm: round1(wMm), page_h_mm: round1(hMm),
		cuts_layer_in: 0, creases_layer_in: 0, perforation_in: 0, cut_in: 0, crease_in: 0, total_in: 0,
		segments: n, warnings: [],
	};
	if (n === 0) {
		m.method = 'manual';
		m.warnings.push('No cut or crease lines found. Type the rule length by hand.');
		return m;
	}
	const toIn = (pt) => round1(pt / PT_PER_IN);
	m.cuts_layer_in = toIn(totals.cut);
	m.creases_layer_in = toIn(totals.crease);
	m.perforation_in = toIn(perf.cut + perf.crease);
	m.cut_in = toIn(totals.cut - perf.cut);
	m.crease_in = toIn(totals.crease - perf.crease);
	m.total_in = toIn(totals.cut + totals.crease);

	const longMm = Math.max(wMm, hMm);
	const shortMm = Math.min(wMm, hMm);
	if (longMm > WOOD_W_MM * 1.05 || shortMm > WOOD_H_MM * 1.05) {
		m.warnings.push(`Page is ${Math.round(wMm)} x ${Math.round(hMm)} mm, larger than the 1040 x 724 mm wood size.`);
	}
	if (wMm < 200) m.warnings.push('Page is under 200 mm wide: this may be a single-up drawing, not the full die layout.');
	return m;
}

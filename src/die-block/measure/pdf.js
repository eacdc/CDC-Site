/**
 * PDF reading for measurement, on MuPDF (the `mupdf` package: the same engine,
 * version 1.28.6, that PyMuPDF used in the Python portal).
 *
 * getDrawings() returns the vector drawings of a page the way PyMuPDF's
 * page.get_drawings() did, so the measuring rules carry over unchanged:
 *
 *   { type: 's' | 'f' | 'fs', layer, color: [r,g,b] | null, fill: [r,g,b] | null,
 *     width, closePath, rect: [x0,y0,x1,y1], items }
 *
 * items, in page points (y down):
 *   ['l', p1, p2]           a straight line
 *   ['c', p1, c1, c2, p2]   a cubic Bezier curve
 *   ['re', [x0,y0,x1,y1]]   three lines + close that form an axis-aligned rectangle
 *   ['qu', [ul, ur, ll, lr]] four lines that close on themselves (stroked paths)
 */

import * as mupdf from 'mupdf';

export const PT_PER_IN = 72;
export const PT_PER_MM = 72 / 25.4;
export const ptToMm = (v) => v / PT_PER_MM;

export function openPdf(data) {
	return mupdf.Document.openDocument(data instanceof Uint8Array ? data : new Uint8Array(data), 'application/pdf');
}

export function pageSizeMm(page) {
	const [x0, y0, x1, y1] = page.getBounds();
	return [ptToMm(x1 - x0), ptToMm(y1 - y0)];
}

const tx = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

const rgbCache = new Map();

/**
 * A colour as RGB 0..1, the way MuPDF shows it on screen: one pixel is painted in
 * that colour, so CMYK (with its colour profile), spot colours (a die's
 * "Separation ... Cut") and the rest all convert as PyMuPDF converted them.
 */
function toRgb(cs, c) {
	if (!cs || !c) return null;
	if (cs.isRGB()) return [c[0], c[1], c[2]];
	if (cs.isGray()) return [c[0], c[0], c[0]];
	const key = `${cs.getName()}|${Array.from(c).join(',')}`;
	if (!rgbCache.has(key)) {
		const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false);
		pix.clear(255);
		const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
		const p = new mupdf.Path();
		p.moveTo(-1, -1);
		p.lineTo(2, -1);
		p.lineTo(2, 2);
		p.lineTo(-1, 2);
		p.closePath();
		dev.fillPath(p, false, mupdf.Matrix.identity, cs, c, 1);
		dev.close();
		const px = pix.getPixels();
		rgbCache.set(key, [px[0] / 255, px[1] / 255, px[2] / 255]);
		dev.destroy?.();
		p.destroy?.();
		pix.destroy?.();
	}
	return rgbCache.get(key);
}

/** Line-width factor PyMuPDF applied: the page scale when it is the same on both axes. */
function pathFactor(m) {
	if (m[0] !== 0 && Math.abs(m[0]) === Math.abs(m[3])) return Math.abs(m[0]);
	if (m[1] !== 0 && Math.abs(m[1]) === Math.abs(m[2])) return Math.abs(m[1]);
	return 1;
}

/** Walk one path into PyMuPDF-style items (its line -> quad / rect folding included). */
function walkPath(path, ctm, isFill) {
	const items = [];
	let rect = null;
	let last = null;
	let first = null;
	let haveMove = false;
	let lineCount = 0;
	// as PyMuPDF reported it: false on strokes, absent on fills, until a close says otherwise
	let closed = isFill ? null : false;
	const include = (p) => {
		rect = rect ? [Math.min(rect[0], p[0]), Math.min(rect[1], p[1]), Math.max(rect[2], p[0]), Math.max(rect[3], p[1])] : [p[0], p[1], p[0], p[1]];
	};

	const checkQuad = () => {
		const n = items.length;
		const lines = items.slice(n - 4);
		const end = lines[3][2];
		const s0 = lines[0][1];
		if (end[0] !== s0[0] || end[1] !== s0[1]) return;
		lineCount = 0;
		const f = lines.map((l) => l[1]); // the four start points
		// fz_make_quad(ul = f0, ur = f3, ll = f1, lr = f2)
		items.splice(n - 4, 4, ['qu', [f[0], f[3], f[1], f[2]]]);
	};

	const checkRect = () => {
		lineCount = 0;
		const n = items.length;
		const [ll, lr] = [items[n - 3][1], items[n - 3][2]];
		const [ur, ul] = [items[n - 1][1], items[n - 1][2]];
		if (ll[1] !== lr[1] || ll[0] !== ul[0] || ur[1] !== ul[1] || ur[0] !== lr[0]) return false;
		const r = ul[1] < lr[1] ? [ul[0], ul[1], lr[0], lr[1]] : [ll[0], ll[1], ur[0], ur[1]];
		items.splice(n - 3, 3, ['re', r]);
		return true;
	};

	path.walk({
		moveTo(x, y) {
			last = tx(ctm, x, y);
			if (!rect) rect = [last[0], last[1], last[0], last[1]];
			first = last;
			haveMove = true;
			lineCount = 0;
		},
		lineTo(x, y) {
			const p = tx(ctm, x, y);
			include(p);
			items.push(['l', last, p]);
			last = p;
			lineCount += 1;
			if (lineCount === 4 && !isFill) checkQuad();
		},
		curveTo(x1, y1, x2, y2, x3, y3) {
			lineCount = 0;
			const p1 = tx(ctm, x1, y1);
			const p2 = tx(ctm, x2, y2);
			const p3 = tx(ctm, x3, y3);
			include(p1);
			include(p2);
			include(p3);
			items.push(['c', last, p1, p2, p3]);
			last = p3;
		},
		closePath() {
			// three lines that box an axis-aligned rectangle become one 're'
			if (lineCount === 3 && checkRect()) return;
			lineCount = 0;
			if (haveMove) {
				// the closing side is listed as a line of its own
				if (last[0] !== first[0] || last[1] !== first[1]) {
					items.push(['l', last, first]);
					last = first;
				}
				haveMove = false;
				closed = false;
			} else {
				closed = true;
			}
		},
	});
	return { items, rect: rect || [0, 0, 0, 0], closePath: closed };
}

const sameItems = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The drawings of a page, as PyMuPDF's page.get_drawings() listed them. */
export function getDrawings(page) {
	const out = [];
	const layers = [];
	const layer = () => (layers.length ? layers[layers.length - 1] : null);

	const add = (d) => {
		const prev = out[out.length - 1];
		// a fill and a stroke of the same path, one after the other, are one 'fs' drawing
		if (prev && ((prev.type === 'f' && d.type === 's') || (prev.type === 's' && d.type === 'f')) && sameItems(prev.items, d.items)) {
			if (d.type === 's') Object.assign(prev, { color: d.color, width: d.width });
			else prev.fill = d.fill;
			prev.type = 'fs';
			return;
		}
		out.push(d);
	};

	const device = new mupdf.Device({
		fillPath(path, evenOdd, ctm, cs, color) {
			const p = walkPath(path, ctm, true);
			add({ type: 'f', layer: layer(), color: null, fill: toRgb(cs, color), width: null, ...p });
		},
		strokePath(path, stroke, ctm, cs, color) {
			const p = walkPath(path, ctm, false);
			add({ type: 's', layer: layer(), color: toRgb(cs, color), fill: null, width: pathFactor(ctm) * stroke.getLineWidth(), ...p });
		},
		beginLayer(name) {
			layers.push(name);
		},
		endLayer() {
			layers.pop();
		},
	});
	try {
		page.run(device, mupdf.Matrix.identity);
		device.close();
	} finally {
		device.destroy?.();
	}
	return out;
}

/** Words on the page with their boxes: [x0, y0, x1, y1, text]. */
export function getWords(page) {
	const words = [];
	let cur = null;
	const flush = () => {
		if (cur && cur.text) words.push([cur.x0, cur.y0, cur.x1, cur.y1, cur.text]);
		cur = null;
	};
	const st = page.toStructuredText('preserve-whitespace');
	st.walk({
		onChar(c, origin, font, size, quad) {
			if (/\s/.test(c)) return flush();
			const xs = [quad[0], quad[2], quad[4], quad[6]];
			const ys = [quad[1], quad[3], quad[5], quad[7]];
			if (!cur) cur = { text: '', x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
			cur.text += c;
			cur.x0 = Math.min(cur.x0, ...xs);
			cur.y0 = Math.min(cur.y0, ...ys);
			cur.x1 = Math.max(cur.x1, ...xs);
			cur.y1 = Math.max(cur.y1, ...ys);
		},
		endLine: flush,
		endTextBlock: flush,
	});
	flush();
	st.destroy?.();
	return words;
}

export function getText(page) {
	const st = page.toStructuredText('preserve-whitespace');
	const text = st.asText();
	st.destroy?.();
	return text;
}

/** PNG of page 1, longest side about maxPx pixels. */
export function renderPreview(doc, maxPx = 1400) {
	const page = doc.loadPage(0);
	const [x0, y0, x1, y1] = page.getBounds();
	const longest = Math.max(x1 - x0, y1 - y0) || 1;
	const zoom = Math.max(0.1, Math.min(4.0, maxPx / longest));
	const pix = page.toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceRGB, false, true);
	const png = Buffer.from(pix.asPNG());
	pix.destroy?.();
	return png;
}

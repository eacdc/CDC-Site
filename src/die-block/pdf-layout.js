/**
 * A small flowing layout on pdf-lib: headings, paragraphs and grid tables
 * whose rows wrap their text and continue on a new page (header row repeated),
 * in the manner of the reportlab sheets the Python portal printed.
 */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { wrap } from './po.js';

export const MM = 72 / 25.4;
export const A4 = [595.28, 841.89];
export const hex = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.5, 0.5, 0.5);
const PAD = { l: 6, r: 6, t: 3, b: 3 };

export class Layout {
	static async create({ size = A4, margin = 12 * MM, title = '', author = '' } = {}) {
		const doc = await PDFDocument.create();
		if (title) doc.setTitle(title);
		if (author) doc.setAuthor(author);
		doc.setCreator('Die and Block Purchase Portal');
		doc.setProducer('Die and Block Purchase Portal');
		const fonts = {
			r: await doc.embedFont(StandardFonts.Helvetica),
			b: await doc.embedFont(StandardFonts.HelveticaBold),
		};
		return new Layout(doc, fonts, size, margin);
	}

	constructor(doc, fonts, size, margin) {
		Object.assign(this, { doc, fonts, size, margin });
		this.styles = {
			h1: { font: fonts.b, size: 14, leading: 17 },
			h2: { font: fonts.b, size: 11, leading: 14, before: 6, after: 3 },
			cell: { font: fonts.r, size: 8.5, leading: 10.5 },
			bold: { font: fonts.b, size: 8.5, leading: 10.5 },
			big: { font: fonts.b, size: 12, leading: 15 },
		};
		this.newPage();
	}

	get width() {
		return this.size[0] - 2 * this.margin;
	}

	newPage() {
		this.page = this.doc.addPage(this.size);
		this.y = this.size[1] - this.margin;
	}

	ensure(h) {
		if (this.y - h < this.margin) this.newPage();
	}

	/** A paragraph: { text, style } wrapped to the full width. */
	para(text, styleName = 'cell', color = BLACK) {
		const st = this.styles[styleName];
		if (st.before) this.y -= st.before;
		const lines = wrap(text, st.font, st.size, this.width);
		for (const line of lines) {
			this.ensure(st.leading);
			if (line) this.page.drawText(line, { x: this.margin, y: this.y - st.size * 0.93, size: st.size, font: st.font, color });
			this.y -= st.leading;
		}
		if (st.after) this.y -= st.after;
	}

	spacer(h) {
		this.y -= h;
	}

	/**
	 * A grid table. rows: arrays of cells; a cell is text, or { text, style }.
	 * opts: { widths (points), header: true to repeat row 0 on a new page,
	 *         grid: line width, gridColor, bg: (rowIndex, colIndex) -> colour | null }
	 */
	table(rows, { widths, header = false, grid = 0.4, gridColor = GREY, bg = () => null } = {}) {
		const laid = rows.map((row) => row.map((c, j) => {
			const cell = typeof c === 'object' && c !== null ? c : { text: c ?? '' };
			const st = this.styles[cell.style || 'cell'];
			return { st, lines: wrap(cell.text ?? '', st.font, st.size, widths[j] - PAD.l - PAD.r) };
		}));
		const heights = laid.map((row) => Math.max(...row.map((c) => c.lines.length * c.st.leading)) + PAD.t + PAD.b);
		const draw = (i) => {
			const hgt = heights[i];
			let x = this.margin;
			laid[i].forEach((c, j) => {
				const w = widths[j];
				const fill = bg(i, j);
				if (fill) this.page.drawRectangle({ x, y: this.y - hgt, width: w, height: hgt, color: fill });
				c.lines.forEach((line, k) => {
					if (line) this.page.drawText(line, { x: x + PAD.l, y: this.y - PAD.t - k * c.st.leading - c.st.size * 0.93, size: c.st.size, font: c.st.font, color: BLACK });
				});
				this.page.drawRectangle({ x, y: this.y - hgt, width: w, height: hgt, borderColor: gridColor, borderWidth: grid });
				x += w;
			});
			this.y -= hgt;
		};
		for (let i = 0; i < laid.length; i++) {
			if (this.y - heights[i] < this.margin) {
				this.newPage();
				if (header && i > 0) draw(0);
			}
			draw(i);
		}
	}

	async save() {
		return Buffer.from(await this.doc.save());
	}
}

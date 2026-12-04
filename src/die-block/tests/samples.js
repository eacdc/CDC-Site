/**
 * Made-up sample PDFs with known sizes, for tests that need a keyline or artwork
 * (the real ones are business files and stay out of git).
 */

import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

export const MM = 72 / 25.4;
const IN = 72;

/**
 * A die keyline without layers (measured by colour): 200 in of cuts (20 lines of 10 in),
 * 100 in of creases (10 lines of 10 in) and 5 in of perforation (50 cuts of 0.1 in).
 * Total 305.0 in, perforation 5.0 in.
 */
export async function sampleDie() {
	const doc = await PDFDocument.create();
	const page = doc.addPage([400 * MM, 300 * MM]);
	const black = rgb(0, 0, 0);
	for (let i = 0; i < 20; i++) page.drawLine({ start: { x: 20, y: 40 + i * 12 }, end: { x: 20 + 10 * IN, y: 40 + i * 12 }, thickness: 1.0, color: black });
	for (let i = 0; i < 10; i++) page.drawLine({ start: { x: 20, y: 300 + i * 12 }, end: { x: 20 + 10 * IN, y: 300 + i * 12 }, thickness: 0.54, color: rgb(1, 0, 0) });
	for (let i = 0; i < 50; i++) page.drawLine({ start: { x: 20 + i * 14, y: 20 }, end: { x: 20 + i * 14 + 0.1 * IN, y: 20 }, thickness: 1.0, color: black });
	return Buffer.from(await doc.save());
}

/** A foil block: a 54 x 96 mm outline and "9 PCS". */
export async function sampleFoil() {
	const doc = await PDFDocument.create();
	const page = doc.addPage([200 * MM, 200 * MM]);
	page.drawRectangle({ x: 20, y: 20, width: 54 * MM, height: 96 * MM, borderWidth: 0.5, borderColor: rgb(0, 0, 0) });
	page.drawText('BRASS 7 MM - 9 PCS', { x: 20, y: 400, size: 10, font: await doc.embedFont(StandardFonts.Helvetica) });
	return Buffer.from(await doc.save());
}

/** An emboss block: artwork 186.2 x 166.0 mm above a "MALE" label. */
export async function sampleEmboss() {
	const doc = await PDFDocument.create();
	const page = doc.addPage([300 * MM, 300 * MM]);
	page.drawRectangle({ x: 30, y: 100, width: 186.2 * MM, height: 166 * MM, borderWidth: 0.5, borderColor: rgb(0, 0, 0) });
	page.drawText('MALE (plastic base)', { x: 30, y: 40, size: 10, font: await doc.embedFont(StandardFonts.Helvetica) });
	return Buffer.from(await doc.save());
}

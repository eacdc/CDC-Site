/** PDF measurement: pure functions, no database or web code. */

import { openPdf, renderPreview } from './pdf.js';
import { measureDie } from './die.js';
import { measureFoil, measureEmboss } from './blocks.js';

export { measureDie, measureFoil, measureEmboss, openPdf, renderPreview };

export function measureDoc(toolType, doc) {
	if (toolType === 'die') return measureDie(doc);
	if (toolType === 'foil_block') return measureFoil(doc);
	if (toolType === 'emboss_block') return measureEmboss(doc);
	throw new Error(`unknown tool type ${toolType}`);
}

/** -> { measurement, png } (PNG preview of page 1). Throws when the PDF cannot be read. */
export function measurePdfBytes(toolType, data) {
	const doc = openPdf(data);
	try {
		if (doc.countPages() < 1) throw new Error('the PDF has no pages');
		return { measurement: measureDoc(toolType, doc), png: renderPreview(doc) };
	} finally {
		doc.destroy?.();
	}
}

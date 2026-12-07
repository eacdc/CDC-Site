/** Upload a keyline / artwork PDF: store it, measure it, render a preview; and the estimate preview. */

import { Router } from 'express';
import { db, oid } from '../db.js';
import { h, ApiError } from '../errors.js';
import { requireRole } from '../auth.js';
import { saveFile } from '../files.js';
import { measureInWorker } from '../measure/worker.js';
import { estimate } from '../estimate.js';
import { PACKAGING_TYPES } from '../config.js';
import { upload, rateCardFor } from './core.js';
import { parse, z, isoDate } from '../validate.js';

const router = Router();

router.post('/measure', requireRole('prepress'), upload.single('file'), h(async (req, res) => {
	const toolType = String(req.body?.tool_type || '');
	if (!PACKAGING_TYPES.includes(toolType)) throw new ApiError(422, 'Only dies and packaging blocks are measured from the PDF');
	if (!req.file) throw new ApiError(422, 'file: required');
	let out;
	try {
		out = await measureInWorker(toolType, req.file.buffer);
	} catch (e) {
		throw new ApiError(422, `Could not read the PDF: ${e.message}`);
	}
	const name = req.file.originalname || 'upload.pdf';
	const kind = toolType === 'die' ? 'keyline' : 'artwork';
	const pdf = await saveFile(req.file.buffer, name, kind, 'application/pdf', req.user);
	const prev = await saveFile(out.png, `${name}.png`, 'preview', 'image/png', req.user);
	// kept on the file so the order stores what the PDF really measured, beside what the user confirmed
	await db().collection('files').updateOne({ _id: pdf._id }, { $set: { measurement: out.measurement, preview_id: prev._id, tool_type: toolType } });
	res.json({ file_id: String(pdf._id), preview_id: String(prev._id), measurement: out.measurement });
}));

router.post('/measure/estimate', h(async (req, res) => {
	// figures: die -> total_in, perforation_in, wood_size; blocks -> width_cm, height_cm, pieces
	const body = parse(z.object({ vendor_id: z.string(), tool_type: z.string(), on: isoDate, figures: z.record(z.string(), z.any()) }), req.body);
	const card = await rateCardFor(oid(body.vendor_id, 'Vendor not found'), body.tool_type, body.on);
	const est = estimate(card, body.tool_type, body.figures);
	est.rate_card_id = card ? String(card._id) : null;
	res.json(est);
}));

export default router;

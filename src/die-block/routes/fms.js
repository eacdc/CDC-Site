/**
 * The Prepress FMS's tool lists (see ../fms.js). Paths are relative to /api/die-block.
 *
 * Called by the FMS screens, which have no portal sign-in (like the FMS's own
 * /api/prepress routes), so these two only read tool lists and set a tool to
 * NA, Old or Required:
 *   POST /fms-tools/lookup   { rows: [{ source, fms_id, segment }] }  tool lists of a page of rows
 *   PUT  /fms-tools          { source, fms_id, tool_type, status, ledgerid, username, job: {...} }
 *
 * Signed in (the order form's pre-fill):
 *   GET  /fms-tools/:id
 */

import { Router } from 'express';
import { oid, jsonable, ready } from '../db.js';
import { h, ApiError } from '../errors.js';
import { parse, z } from '../validate.js';
import { TOOL_TYPES } from '../config.js';
import { lookup, setTool, toolById } from '../fms.js';

const text = z.union([z.string(), z.number()]).nullish().transform((v) => (v === null || v === undefined ? null : String(v).trim() || null));

export const publicRouter = Router();

publicRouter.post('/fms-tools/lookup', h(async (req, res) => {
	await ready(); // no sign-in here, which is what connects the database otherwise
	const body = parse(z.object({
		rows: z.array(z.object({ source: z.string(), fms_id: text, segment: text })).max(2000),
	}), req.body);
	res.json(await lookup(body.rows));
}));

publicRouter.put('/fms-tools', h(async (req, res) => {
	await ready();
	const body = parse(z.object({
		source: z.string(),
		fms_id: text,
		tool_type: z.enum(TOOL_TYPES),
		status: z.string(),
		ledgerid: z.union([z.number(), z.string()]).nullish(),
		username: text,
		job: z.object({
			site: text, job_no: text, so_no: text, client: text, mis: text, job_name: text, segment: text, executive: text,
			plan_date: text, remarks: text,
		}).default({}),
	}), req.body);
	if (body.job.plan_date) body.job.plan_date = body.job.plan_date.slice(0, 10);
	res.json(await setTool(body));
}));

const router = Router();

router.get('/fms-tools/:id', h(async (req, res) => {
	const t = await toolById(oid(req.params.id, 'FMS tool not found'));
	if (!t) throw new ApiError(404, 'FMS tool not found');
	// saved before so_no existed: a sales order (SL...) or unordered (UN-...) number sat in job_no
	if (!t.so_no && /^\s*(SL|UN-)/i.test(String(t.job_no || ''))) Object.assign(t, { so_no: String(t.job_no).trim().toUpperCase(), job_no: null });
	res.json(jsonable(t));
}));

export default router;

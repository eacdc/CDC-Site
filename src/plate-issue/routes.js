/**
 * CDC Plate Issue Tool API, mounted at /api/plate-issue.
 *
 * Plates are issued to a job card content, never without one. Sign-in, company
 * and error shape are the Stock Issue Tool's ({ error, code }).
 *
 *   POST /auth/login            { username, database } → token
 *   GET  /session               user, stores to issue from, extra-plate reasons, writes on/off
 *   GET  /jobs?code=            job contents for a scanned QR or a typed job number
 *   GET  /jobs/:id?store=       one content, its plate issues and the plates in stock
 *   POST /issues                issue plates (dry run until PLATE_ISSUE_ALLOW_WRITES=true)
 *   POST /issues/:id/cancel     cancel an issue made here
 *   GET  /issues?from=&to=      plates issued to jobs
 *   GET  /issues.xlsx?from=&to= the same as an Excel file
 */

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, login, requireErpUser } from '../issue-tool/auth.js';
import { ApiError, errorHandler } from '../issue-tool/errors.js';
import { addDays, daysBetween, todayInKolkata } from '../issue-tool/dates.js';
import { loginBody, parse } from '../issue-tool/schemas.js';
import { EXTRA_REASONS, HISTORY_MAX_DAYS, plateWritesEnabled } from './config.js';
import { parseJobCode } from './logic.js';
import { findContents, plateIssues, platesInStock, plateStores } from './queries.js';
import { cancelPlateIssue, issuePlates } from './service.js';
import { issuesWorkbook } from './excel.js';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const rangeQuery = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() });

export const issueBody = z
	.object({
		requestId: z.uuid(),
		contentId: z.number().int().positive(),
		itemId: z.number().int().positive(),
		quantity: z.number().int('Enter a whole number of plates.').positive('Enter how many plates to issue.').max(5000),
		storeName: z.string().trim().min(1).max(200),
		reasonCode: z.enum(EXTRA_REASONS.map((r) => r.code)).nullable().optional(),
		reasonRemark: z.string().trim().max(300).nullable().optional(),
	})
	.refine((b) => b.reasonCode !== 'OTHER' || b.reasonRemark, {
		path: ['reasonRemark'],
		message: 'Write the reason when you choose Other.',
	});

const router = Router();

router.use((req, res, next) => {
	res.set('Cache-Control', 'no-store');
	next();
});

router.post('/auth/login', async (req, res) => {
	res.json(await login(parse(loginBody, req.body)));
});

router.use(authenticate);

router.get('/session', async (req, res) => {
	res.json({
		user: req.issueTool.user,
		site: req.issueTool.site,
		today: todayInKolkata(),
		writesEnabled: plateWritesEnabled(),
		reasons: EXTRA_REASONS,
		stores: await plateStores(ctx(req)),
	});
});

router.get('/jobs', async (req, res) => {
	const code = parseJobCode(req.query.code);
	if (!code) throw new ApiError(400, 'NOT_A_JOB_CARD', 'This is not a job card number. Scan the job card QR or type a number like J12345.');
	const contents = await findContents({ ...ctx(req), code });
	if (!contents.length) throw new ApiError(404, 'JOB_NOT_FOUND', `No job card found for ${Object.values(code)[0]}.`);
	res.json({ contents });
});

router.get('/jobs/:id', async (req, res) => {
	const { id } = parse(idParam, req.params);
	const storeName = String(req.query.store ?? '').trim();
	const [content] = await findContents({ ...ctx(req), contentId: id });
	if (!content) throw new ApiError(404, 'JOB_NOT_FOUND', 'The job card does not exist or has been deleted.');
	const [issues, plates] = await Promise.all([
		plateIssues({ ...ctx(req), contentId: id }),
		storeName && !content.blockedReason ? platesInStock({ ...ctx(req), storeName, content }) : [],
	]);
	res.json({ content, issues, plates });
});

router.post('/issues', requireErpUser, async (req, res) => {
	const body = parse(issueBody, req.body);
	res.json(await issuePlates({ ...ctx(req), erpUserId: req.issueTool.erpUserId, body }));
});

router.post('/issues/:id/cancel', requireErpUser, async (req, res) => {
	const { id } = parse(idParam, req.params);
	res.json(await cancelPlateIssue({ ...ctx(req), erpUserId: req.issueTool.erpUserId, transactionId: id }));
});

router.get('/issues', async (req, res) => {
	const range = dateRange(req);
	res.json({ ...range, rows: await plateIssues({ ...ctx(req), ...range }) });
});

router.get('/issues.xlsx', async (req, res) => {
	const range = dateRange(req);
	const file = await issuesWorkbook(await plateIssues({ ...ctx(req), ...range }));
	res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
	res.setHeader('Content-Disposition', `attachment; filename="plate-issues-${range.from}-to-${range.to}.xlsx"`);
	res.send(file);
});

router.use(errorHandler);

function dateRange(req) {
	const q = parse(rangeQuery, req.query);
	const to = q.to ?? todayInKolkata();
	const from = q.from ?? addDays(to, -7);
	if (from > to) throw new ApiError(400, 'VALIDATION_FAILED', 'The from date must not be after the to date.');
	if (daysBetween(from, to) > HISTORY_MAX_DAYS) {
		throw new ApiError(400, 'VALIDATION_FAILED', `Choose at most ${HISTORY_MAX_DAYS} days.`);
	}
	return { from, to };
}

function ctx(req) {
	return { site: req.issueTool.site, companyId: req.issueTool.companyId };
}

export default router;

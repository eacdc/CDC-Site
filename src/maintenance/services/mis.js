/**
 * The weekly maintenance MIS (Manu, 7 Dec 2026): last week and this week,
 * Monday to Sunday India time, for the Google Sheet that reads it.
 *
 *   KPI 1  Every ticket is assigned (given a to-be-done time) within 3 hours
 *          of being raised. Planned = tickets raised that week; Actual = those
 *          given a time, or closed, within 3 hours.
 *   KPI 2  Every ticket is closed within its tentative time. Planned =
 *          tickets whose (final) to-be-done date fell in that week; Actual =
 *          those closed by it. Extended = how many of them had their date
 *          moved later.
 *   Backlog, at the end of the week (or now, for this week): open tickets
 *          with no time after 3 hours (KPI 1), and open tickets past their
 *          date (KPI 2).
 *
 * Planned maintenance tickets count like the rest; cancelled tickets do not.
 * A ticket still inside its 3 hours, or not yet due, is not counted until it is.
 *
 * The sheet pulls a CSV with =IMPORTDATA(link). The link carries a key made
 * from the server's JWT_SECRET, so it needs no sign-in and nothing stored.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { ready, Ticket } from '../db.js';
import { ApiError } from '../errors.js';
import { firstDateAt } from './tickets.js';

const IST_MS = (5 * 60 + 30) * 60000;
const DAY = 86400000;
export const ASSIGN_WITHIN_MS = 3 * 3600000;

export function misKey() {
	const s = process.env.JWT_SECRET;
	if (!s) throw new ApiError(500, 'AUTH_NOT_CONFIGURED', 'The server has no JWT_SECRET set.');
	return createHmac('sha256', s).update('maintenance-mis-v1').digest('hex').slice(0, 32);
}

export function misKeyOk(key) {
	const want = Buffer.from(misKey());
	const got = Buffer.from(String(key || ''));
	return got.length === want.length && timingSafeEqual(got, want);
}

/** Monday 00:00 India time of the week `d` is in. */
export function weekStart(d) {
	const ist = new Date(new Date(d).getTime() + IST_MS);
	const back = (ist.getUTCDay() + 6) % 7;
	return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - back) - IST_MS);
}

const ymd = (d) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

/** One week's numbers from the tickets in `rows`, as they stood at `now`. */
export function weekNumbers(rows, start, now = new Date()) {
	const end = new Date(start.getTime() + 7 * DAY - 1);
	const asOf = end < now ? end : now;
	const assign = { planned: 0, actual: 0, backlog: 0 };
	const close = { planned: 0, actual: 0, extended: 0, backlog: 0 };
	for (const t of rows) {
		const reported = new Date(t.reportedAt);
		const closed = t.closedAt ? new Date(t.closedAt) : null;
		const cancelled = t.status === 'Cancelled';
		const first = firstDateAt(t);
		const limit = new Date(reported.getTime() + ASSIGN_WITHIN_MS);
		const openAt = (d) => reported <= d && (!closed || closed > d);

		if (!cancelled && reported >= start && reported <= end) {
			const inTime = Boolean((first && first <= limit) || (closed && closed <= limit));
			if (inTime || limit <= now) {
				assign.planned++;
				if (inTime) assign.actual++;
			}
		}
		if (limit <= asOf && openAt(asOf) && (!first || first > asOf)) assign.backlog++;

		const due = t.target?.dueAt ? new Date(t.target.dueAt) : null;
		if (!cancelled && due && due >= start && due <= end && (closed || due <= now)) {
			close.planned++;
			if (t.status === 'Closed' && closed <= due) close.actual++;
			if ((t.extensions || []).length) close.extended++;
		}
		if (due && due < asOf && openAt(asOf)) close.backlog++;
	}
	return { from: ymd(start), to: ymd(end), assign, close };
}

/** Last week and this week. */
export async function misWeeks({ now = new Date(), plant = '' } = {}) {
	await ready();
	const cur = weekStart(now);
	const last = new Date(cur.getTime() - 7 * DAY);
	// Everything that can touch either week: raised, due or closed since last
	// Monday, or still open.
	const filter = { $or: [{ reportedAt: { $gte: last } }, { 'target.dueAt': { $gte: last } }, { closedAt: null }, { closedAt: { $gte: last } }] };
	if (plant) filter.plant = plant;
	const rows = await Ticket.find(filter, {
		status: 1, reportedAt: 1, closedAt: 1, target: 1, firstTargetAt: 1, extensions: 1, 'updates.kind': 1, 'updates.at': 1, 'updates.text': 1,
	}).lean();
	return { updatedAt: now, weeks: [weekNumbers(rows, last, now), weekNumbers(rows, cur, now)] };
}

export const deficit = (k) => (k.planned ? ((k.actual - k.planned) / k.planned) * 100 : 0);
const pct = (k) => `${deficit(k).toFixed(2)}%`;

/** The table laid out like the other MIS sheets: paste-free with IMPORTDATA. */
export function misCsv({ updatedAt, weeks: [a, b] }) {
	const score = (k) => [k.planned, k.actual, pct(k)];
	const one = (x, y) => [x, '', '', y, '', ''];
	const rows = [
		['', '', '', 'LAST WEEK', '', '', 'CURRENT WEEK', '', ''],
		['Report From:', '', '', a.from, '', '', b.from, '', ''],
		['Report To:', '', '', a.to, '', '', b.to, '', ''],
		['', 'KRA', 'KPI', 'Planned Score', 'Actual Score', 'Deficit %', 'Planned Score', 'Actual Score', 'Deficit %'],
		['Maintenance', 'Every ticket assigned within 3 hours of being raised', '% tickets not assigned within 3 hours', ...score(a.assign), ...score(b.assign)],
		['', 'Backlog: open, not assigned after 3 hours', '', ...one(a.assign.backlog, b.assign.backlog)],
		['', 'Every ticket closed within its tentative time', '% tickets not closed within time', ...score(a.close), ...score(b.close)],
		['', 'Tentative time extended (tickets)', '', ...one(a.close.extended, b.close.extended)],
		['', 'Backlog: open, past the tentative time', '', ...one(a.close.backlog, b.close.backlog)],
		[],
		['Updated (India time):', '', '', new Date(new Date(updatedAt).getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ')],
	];
	const cell = (v) => {
		const s = String(v ?? '');
		return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	};
	return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

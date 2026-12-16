/**
 * The weekly maintenance MIS (Manu, 7 Dec 2026): two finished weeks,
 * Monday to Sunday India time, for the Google Sheet that reads it. The
 * "current week" is the last finished week and "last week" the one before
 * it (Manu, 16 Dec 2026); the week still running is not shown.
 *
 *   KPI 1  Every ticket is assigned (given a to-be-done time) within 3 hours
 *          of being raised. Planned = tickets raised that week; Actual = those
 *          given a time, or closed, within 3 hours.
 *   KPI 2  Every ticket is closed within its tentative time. Planned =
 *          tickets whose (final) to-be-done date fell in that week; Actual =
 *          those closed by it. Extended = how many of them had their date
 *          moved later.
 *   Backlog, at the end of the week: open tickets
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

/** The MIS weeks' Mondays: [last week, current week], the two weeks before the one `now` is in. */
export function misStarts(now = new Date()) {
	const cur = new Date(weekStart(now).getTime() - 7 * DAY);
	return [new Date(cur.getTime() - 7 * DAY), cur];
}

/**
 * How one ticket counts in the week from `start`, as it stood at `now`:
 * assign / close are null (not counted that week), true (in time) or false;
 * the backlogs are as at the end of the week, or now for this week.
 */
export function classify(t, start, now = new Date()) {
	const end = new Date(start.getTime() + 7 * DAY - 1);
	const asOf = end < now ? end : now;
	const reported = new Date(t.reportedAt);
	const closed = t.closedAt ? new Date(t.closedAt) : null;
	const cancelled = t.status === 'Cancelled';
	const first = firstDateAt(t);
	const limit = new Date(reported.getTime() + ASSIGN_WITHIN_MS);
	const openAt = (d) => reported <= d && (!closed || closed > d);
	const out = { assign: null, assignBacklog: false, close: null, extended: false, closeBacklog: false };

	if (!cancelled && reported >= start && reported <= end) {
		const inTime = Boolean((first && first <= limit) || (closed && closed <= limit));
		if (inTime || limit <= now) out.assign = inTime;
	}
	out.assignBacklog = limit <= asOf && openAt(asOf) && (!first || first > asOf);

	const due = t.target?.dueAt ? new Date(t.target.dueAt) : null;
	if (!cancelled && due && due >= start && due <= end && (closed || due <= now)) {
		out.close = Boolean(t.status === 'Closed' && closed <= due);
		out.extended = (t.extensions || []).length > 0;
	}
	out.closeBacklog = Boolean(due && due < asOf && openAt(asOf));
	return out;
}

/** One week's numbers from the tickets in `rows`, as they stood at `now`. */
export function weekNumbers(rows, start, now = new Date()) {
	const end = new Date(start.getTime() + 7 * DAY - 1);
	const assign = { planned: 0, actual: 0, backlog: 0 };
	const close = { planned: 0, actual: 0, extended: 0, backlog: 0 };
	for (const t of rows) {
		const c = classify(t, start, now);
		if (c.assign !== null) { assign.planned++; if (c.assign) assign.actual++; }
		if (c.assignBacklog) assign.backlog++;
		if (c.close !== null) { close.planned++; if (c.close) close.actual++; if (c.extended) close.extended++; }
		if (c.closeBacklog) close.backlog++;
	}
	return { from: ymd(start), to: ymd(end), assign, close };
}

/** Every ticket that can touch the two MIS weeks: raised, due or closed since the first Monday, or still open. */
async function ticketsFor(now, plant) {
	await ready();
	const [last, cur] = misStarts(now);
	const filter = { $or: [{ reportedAt: { $gte: last } }, { 'target.dueAt': { $gte: last } }, { closedAt: null }, { closedAt: { $gte: last } }] };
	if (plant) filter.plant = plant;
	const rows = await Ticket.find(filter, {
		ticketNo: 1, plant: 1, assetId: 1, machineName: 1, type: 1,
		status: 1, reportedAt: 1, closedAt: 1, target: 1, firstTargetAt: 1, extensions: 1, 'updates.kind': 1, 'updates.at': 1, 'updates.text': 1,
	}).sort({ reportedAt: 1 }).lean();
	return { rows, starts: [last, cur] };
}

/** Last week and the current week (the last finished one). */
export async function misWeeks({ now = new Date(), plant = '' } = {}) {
	const { rows, starts } = await ticketsFor(now, plant);
	return { updatedAt: now, weeks: starts.map((s) => weekNumbers(rows, s, now)) };
}

/**
 * The tickets behind the numbers, one row each, saying how each counted in
 * each week, so the MIS can be checked by hand.
 */
export async function misData({ now = new Date(), plant = '' } = {}) {
	const { rows, starts } = await ticketsFor(now, plant);
	return dataRows(rows, starts, now);
}

export const istText = (d) => (d ? new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ') : '');
const hm = (ms) => (ms == null ? '' : `${Math.floor(ms / 3600000)}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}`);

export function dataRows(rows, starts, now) {
	const yn = (v) => (v === null ? '' : v ? 'Yes' : 'No');
	const out = [];
	for (const t of rows) {
		const [a, b] = starts.map((s) => classify(t, s, now));
		const counted = (c) => c.assign !== null || c.close !== null || c.assignBacklog || c.closeBacklog;
		if (!counted(a) && !counted(b)) continue;
		const first = firstDateAt(t);
		const backlog = (c) => [c.assignBacklog ? 'Not assigned' : '', c.closeBacklog ? 'Past date' : ''].filter(Boolean).join(', ');
		out.push({
			ticketNo: t.ticketNo, plant: t.plant, assetId: t.assetId, machineName: t.machineName || '', type: t.type, status: t.status,
			reportedAt: istText(t.reportedAt), firstDateAt: istText(first), hoursToDate: first ? hm(first - new Date(t.reportedAt)) : '',
			assignLast: yn(a.assign), assignThis: yn(b.assign),
			dueAt: istText(t.target?.dueAt), closedAt: istText(t.closedAt),
			closeLast: yn(a.close), closeThis: yn(b.close),
			extendedTimes: (t.extensions || []).length || '',
			reasons: (t.extensions || []).map((x) => `${istText(x.at)} ${x.fromText} → ${x.toText}: ${x.reason}`).join(' | '),
			backlogLast: backlog(a), backlogThis: backlog(b),
		});
	}
	return out;
}

const DATA_COLUMNS = [
	['ticketNo', 'Ticket'], ['plant', 'Plant'], ['assetId', 'Machine ID'], ['machineName', 'Machine'], ['type', 'Type'], ['status', 'Status'],
	['reportedAt', 'Reported at'], ['firstDateAt', 'Date first given at'], ['hoursToDate', 'Time to give date (h:mm)'],
	['assignLast', 'Assigned within 3 h: last week'], ['assignThis', 'Assigned within 3 h: current week'],
	['dueAt', 'To be done by (final)'], ['closedAt', 'Closed / cancelled at'],
	['closeLast', 'Closed within time: last week'], ['closeThis', 'Closed within time: current week'],
	['extendedTimes', 'Date extended (times)'], ['reasons', 'Extensions and reasons'],
	['backlogLast', 'Backlog at end of last week'], ['backlogThis', 'Backlog at end of current week'],
];

/** The raw rows as CSV. Blank in a KPI column: not counted in that week. */
export function misDataCsv(rows) {
	return toCsv([DATA_COLUMNS.map(([, h]) => h), ...rows.map((r) => DATA_COLUMNS.map(([k]) => r[k]))]);
}

export function toCsv(rows) {
	const cell = (v) => {
		const s = String(v ?? '');
		return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	};
	return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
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
		['Updated (India time):', '', '', istText(updatedAt)],
	];
	return toCsv(rows);
}

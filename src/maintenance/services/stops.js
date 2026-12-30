/**
 * Stops for work (Manu, 30 Dec 2026): a machine running with an issue, or due
 * for planned maintenance, is often stopped and opened to do the work. It is
 * not a breakdown, so the ticket keeps its type and carries its own stops:
 * from when the machine was stopped to when it ran again. A ticket can have
 * several, one after the other; the last may still be running (`to` null).
 *
 * All times are kept to the minute, which is what the screens pick.
 */

import { ApiError } from '../errors.js';
import { PM_TICKET } from '../config.js';

const MIN = 60000;
/** The screens' clocks may be a little ahead of the server's. */
const AHEAD = 5 * MIN;
/** The machine may have been stopped before anyone raised the ticket, but not days before. */
const BEFORE_REPORT = 24 * 60 * MIN;

export const minuteOf = (d) => new Date(Math.floor(new Date(d).getTime() / MIN) * MIN);

/** The stop still running on a ticket, or null. */
export function openStop(t) {
	return (t.stops || []).find((s) => !s.to) || null;
}

/** Minutes stopped in all on a ticket (a running stop till now); 0 without stops. */
export function stopMinutes(t, now = new Date()) {
	return (t.stops || []).reduce((n, s) => n + Math.max(0, Math.round((new Date(s.to || now) - new Date(s.from)) / MIN)), 0);
}

/**
 * Checks a ticket's whole list of stops and returns it in time order. Refuses
 * times in the future, a restart before its stop, stops that overlap, and a
 * stop more than a day before the ticket was reported. `fmt` writes a time in
 * the messages.
 */
export function checkStops(stops, { reportedAt, closedAt = null, now = new Date(), fmt = (d) => new Date(d).toISOString() }) {
	const bad = (msg) => new ApiError(400, 'VALIDATION_FAILED', msg);
	const latest = now.getTime() + AHEAD;
	const list = [...stops].sort((a, b) => new Date(a.from) - new Date(b.from));
	list.forEach((s, i) => {
		const from = new Date(s.from).getTime();
		const to = s.to ? new Date(s.to).getTime() : null;
		if (Number.isNaN(from) || Number.isNaN(to)) throw bad('A stop time is not a date.');
		if (from > latest) throw bad('The time the machine stopped is in the future.');
		if (to !== null && to > latest) throw bad('The time the machine ran again is in the future.');
		if (to !== null && to < from) throw bad(`Running again is before the machine stopped (${fmt(s.from)}).`);
		if (from < new Date(reportedAt).getTime() - BEFORE_REPORT) throw bad(`The machine cannot have stopped more than a day before the ticket was reported (${fmt(reportedAt)}).`);
		if (closedAt) {
			if (to === null) throw bad('The ticket is closed: say when the machine ran again.');
			if (minuteOf(to) > minuteOf(closedAt)) throw bad(`The machine cannot run again after the ticket was closed (${fmt(closedAt)}).`);
		}
		const next = list[i + 1];
		if (next && (to === null || to > new Date(next.from).getTime())) throw bad(`Two stops overlap: the one from ${fmt(s.from)} and the one from ${fmt(next.from)}.`);
	});
	return list;
}

/** What a ticket's stops count as in the reports. */
export const stopKind = (type) => (type === PM_TICKET ? 'maintenance' : 'repair');

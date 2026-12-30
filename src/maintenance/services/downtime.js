/**
 * Machine downtime by criticality (Manu, 7 Dec 2026): how long A, B and C
 * machines (and those not rated yet) were stopped, over six periods.
 *
 * Downtime comes from Breakdown tickets: from when the machine stopped
 * (downSince) to when it ran again (runningAt; closedAt if that is missing).
 * A breakdown still open counts up to now. Cancelled tickets do not count.
 * A breakdown that crosses the edge of a period counts only its hours inside
 * that period, and counts as one breakdown in each period it touches.
 * The criticality is the machine's current rating.
 *
 * Machines stopped for the work of an Issue ("repair") or of planned
 * maintenance ("maintenance") are counted apart from breakdowns (Manu, 30 Dec
 * 2026), from the stops on those tickets (stops.js). An hour is counted once
 * on a machine: while it is broken down it is breakdown only, and repair comes
 * before maintenance. So all downtime = breakdown + repair + maintenance.
 */

import { ready, Ticket, Machine } from '../db.js';
import { PLANTS, CRITICALITY, OPEN_TICKET_STATUSES } from '../config.js';
import { weekStart, istText, toCsv } from './mis.js';
import { stopKind } from './stops.js';

const IST_MS = (5 * 60 + 30) * 60000;
const DAY = 86400000;
const ymd = (d) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

/** 00:00 India time of the day `d` is in. */
function dayStart(d) {
	const ist = new Date(d.getTime() + IST_MS);
	return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_MS);
}

/**
 * The six periods; `to` is exclusive (now, for the ones still running).
 * The weeks are finished ones, as in the MIS: the current week is the last
 * finished week, last week the one before it.
 */
export function downtimePeriods(now = new Date()) {
	const week = new Date(weekStart(now).getTime() - 7 * DAY);
	const today = dayStart(now);
	const ist = new Date(now.getTime() + IST_MS);
	const month = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_MS);
	const days = (n) => new Date(today.getTime() - (n - 1) * DAY);
	return [
		{ key: 'lastWeek', label: 'Last week', from: new Date(week.getTime() - 7 * DAY), to: week },
		{ key: 'thisWeek', label: 'Current week', from: week, to: new Date(week.getTime() + 7 * DAY) },
		{ key: 'mtd', label: 'Month till date', from: month, to: now },
		{ key: 'd30', label: 'Last 30 days', from: days(30), to: now },
		{ key: 'd90', label: 'Last 90 days', from: days(90), to: now },
		{ key: 'd365', label: 'Last 365 days', from: days(365), to: now },
	];
}

/** When a breakdown ended (now, if the machine is still down). */
function endOf(t, now) {
	if (OPEN_TICKET_STATUSES.includes(t.status)) return now;
	return new Date(t.runningAt || t.closedAt || now);
}

/** Minutes of this breakdown inside the period; null when it does not touch it. */
export function minutesIn(t, p, now = new Date()) {
	const start = new Date(t.downSince);
	const end = endOf(t, now);
	if (start >= p.to || end < p.from || (end.getTime() === p.from.getTime() && start < p.from)) return null;
	const ms = Math.min(end, p.to) - Math.max(start, p.from);
	return Math.max(0, Math.round(ms / 60000));
}

/** The parts of [from, to] (ms) that none of the `taken` spans cover. */
export function spansLeft(from, to, taken) {
	let left = [[from, to]];
	for (const [a, b] of taken) {
		left = left.flatMap(([x, y]) => (b <= x || a >= y ? [[x, y]] : [[x, a], [b, y]].filter(([p, q]) => q > p)));
	}
	return left;
}

/** The two kinds of stop, and what they are called. */
export const STOP_KINDS = { repair: 'Stopped for repair', maintenance: 'Stopped for planned maintenance' };

/**
 * The stops on the tickets, with the minutes each adds in every period: hours
 * already counted on that machine by a breakdown or an earlier stop are left
 * out, so the rows add up to the totals. null: not in that period.
 */
export function stopRows(tickets, machines, periods, now = new Date()) {
	const taken = new Map();
	const spansOf = (assetId) => taken.get(assetId) || taken.set(assetId, []).get(assetId);
	for (const t of tickets) {
		if (t.downSince) spansOf(t.assetId).push([+new Date(t.downSince), +endOf(t, now)]);
	}
	const stops = tickets.flatMap((t) => (t.stops || []).map((s) => ({ t, kind: stopKind(t.type), from: +new Date(s.from), to: +new Date(s.to || now), running: !s.to })));
	stops.sort((a, b) => (a.kind === b.kind ? a.from - b.from : a.kind === 'repair' ? -1 : 1));
	const rows = [];
	for (const s of stops) {
		const mine = spansOf(s.t.assetId);
		const left = spansLeft(s.from, Math.max(s.from, s.to), mine);
		mine.push([s.from, s.to]);
		const per = {};
		for (const p of periods) {
			const ms = left.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, +p.to) - Math.max(a, +p.from)), 0);
			per[p.key] = ms > 0 ? Math.round(ms / 60000) : null;
		}
		if (periods.every((p) => per[p.key] === null)) continue;
		const m = machines.get(s.t.assetId);
		rows.push({
			ticketNo: s.t.ticketNo, plant: s.t.plant, plantName: PLANTS[s.t.plant]?.name || s.t.plant, assetId: s.t.assetId, machineName: m?.name || s.t.machineName || '',
			criticality: CRITICALITY.includes(m?.criticality) ? m.criticality : '', kind: s.kind, status: s.t.status,
			from: new Date(s.from), to: s.running ? null : new Date(s.to), stillStopped: s.running, minutes: Math.max(0, Math.round((s.to - s.from) / 60000)), per,
		});
	}
	return rows.sort((a, b) => b.from - a.from);
}

const GROUPS = [...CRITICALITY, ''];
export const groupLabel = (c) => (c ? c : 'Not rated');

/**
 * The numbers from tickets and their machines (assetId → machine). `per` holds
 * the breakdowns; `stopPer` the stops for repair and for maintenance, and all
 * downtime together.
 */
export function downtimeNumbers(tickets, machines, periods, now = new Date()) {
	const blank = () => Object.fromEntries(periods.map((p) => [p.key, { breakdowns: 0, minutes: 0 }]));
	const groups = Object.fromEntries([...GROUPS, 'total'].map((g) => [g, blank()]));
	const blankStops = () => Object.fromEntries(periods.map((p) => [p.key, { repair: { stops: 0, minutes: 0 }, maintenance: { stops: 0, minutes: 0 }, all: { stops: 0, minutes: 0 } }]));
	const stopGroups = Object.fromEntries([...GROUPS, 'total'].map((g) => [g, blankStops()]));
	const byMachine = new Map();
	const rows = [];
	const machineOf = (t, name, crit) => {
		if (!byMachine.has(t.assetId)) {
			byMachine.set(t.assetId, { assetId: t.assetId, name, plant: t.plant, plantName: PLANTS[t.plant]?.name || t.plant, criticality: crit, down: false, stopped: '', per: blank(), stopPer: blankStops() });
		}
		return byMachine.get(t.assetId);
	};
	for (const t of tickets) {
		if (!t.downSince) continue;
		const m = machines.get(t.assetId);
		const crit = CRITICALITY.includes(m?.criticality) ? m.criticality : '';
		const open = OPEN_TICKET_STATUSES.includes(t.status);
		const per = {};
		for (const p of periods) {
			const min = minutesIn(t, p, now);
			per[p.key] = min;
			if (min === null) continue;
			for (const g of [crit, 'total']) {
				groups[g][p.key].breakdowns++;
				groups[g][p.key].minutes += min;
			}
		}
		if (periods.every((p) => per[p.key] === null)) continue;
		const mc = machineOf(t, m?.name || t.machineName || '', crit);
		if (open) mc.down = true;
		for (const p of periods) {
			if (per[p.key] === null) continue;
			mc.per[p.key].breakdowns++;
			mc.per[p.key].minutes += per[p.key];
		}
		rows.push({
			ticketNo: t.ticketNo, plant: t.plant, plantName: PLANTS[t.plant]?.name || t.plant, assetId: t.assetId, machineName: mc.name, criticality: crit,
			status: t.status, downSince: t.downSince, runningAt: open ? null : endOf(t, now), stillDown: open,
			minutes: Math.max(0, Math.round((endOf(t, now) - new Date(t.downSince)) / 60000)), per,
		});
	}
	const stops = stopRows(tickets, machines, periods, now);
	for (const s of stops) {
		const mc = machineOf(s, s.machineName, s.criticality);
		if (s.stillStopped && mc.stopped !== 'repair') mc.stopped = s.kind;
		for (const p of periods) {
			if (s.per[p.key] === null) continue;
			for (const x of [stopGroups[s.criticality], stopGroups.total, mc.stopPer]) {
				x[p.key][s.kind].stops++;
				x[p.key][s.kind].minutes += s.per[p.key];
			}
		}
	}
	// All downtime: the breakdowns and both kinds of stop.
	const pairs = [...Object.keys(groups).map((g) => [groups[g], stopGroups[g]]), ...[...byMachine.values()].map((m) => [m.per, m.stopPer])];
	for (const [per, stopPer] of pairs) {
		for (const p of periods) {
			const x = stopPer[p.key];
			x.all = { stops: per[p.key].breakdowns + x.repair.stops + x.maintenance.stops, minutes: per[p.key].minutes + x.repair.minutes + x.maintenance.minutes };
		}
	}
	return {
		updatedAt: now,
		periods: periods.map((p) => ({ key: p.key, label: p.label, from: ymd(p.from), to: ymd(new Date(p.to.getTime() - 1)) })),
		groups: [...GROUPS, 'total'].map((g) => ({ criticality: g === 'total' ? 'total' : g, label: g === 'total' ? 'Total' : groupLabel(g), per: groups[g], stopPer: stopGroups[g] })),
		machines: [...byMachine.values()],
		breakdowns: rows.sort((a, b) => new Date(b.downSince) - new Date(a.downSince)),
		stops,
	};
}

/** Breakdowns and stops that touch the last 365 days, in the given plants. */
export async function downtimeReport({ now = new Date(), plants = null } = {}) {
	await ready();
	const periods = downtimePeriods(now);
	const from = periods.reduce((m, p) => (p.from < m ? p.from : m), now);
	const filter = {
		status: { $ne: 'Cancelled' },
		$or: [
			{
				type: 'Breakdown',
				downSince: { $ne: null, $lt: now },
				$or: [{ status: { $in: OPEN_TICKET_STATUSES } }, { runningAt: { $gte: from } }, { runningAt: null, closedAt: { $gte: from } }],
			},
			{ stops: { $elemMatch: { from: { $lt: now }, $or: [{ to: null }, { to: { $gte: from } }] } } },
		],
	};
	if (plants) filter.plant = { $in: plants };
	const tickets = await Ticket.find(filter, { ticketNo: 1, plant: 1, assetId: 1, machineName: 1, type: 1, status: 1, downSince: 1, runningAt: 1, closedAt: 1, stops: 1 }).lean();
	const ids = [...new Set(tickets.map((t) => t.assetId))];
	const machines = new Map((await Machine.find({ assetId: { $in: ids } }, { assetId: 1, name: 1, criticality: 1 }).lean()).map((m) => [m.assetId, m]));
	return downtimeNumbers(tickets, machines, periods, now);
}

const hours = (min) => (Math.round((min / 60) * 10) / 10).toFixed(1);
export const hhmm = (min) => (min == null ? '' : `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`);

/**
 * The summary for the Google Sheet: A, B, C, Not rated and Total for each
 * period. Breakdowns first, as before; the stops and all downtime come below,
 * in the same columns, so nothing already on the sheet moves.
 */
export function downtimeCsv(r) {
	const ps = r.periods;
	const pair = (x) => [x, ''];
	const below = (title, count, pick) => [
		[],
		[title],
		['Period', ...ps.flatMap((p) => pair(p.label))],
		['Criticality', ...ps.flatMap(() => [count, 'Downtime (hours)'])],
		...r.groups.map((g) => [g.label, ...ps.flatMap((p) => { const x = pick(g.stopPer[p.key]); return [x.stops, hours(x.minutes)]; })]),
	];
	return toCsv([
		['Machine downtime by criticality'],
		['Period', ...ps.flatMap((p) => pair(p.label))],
		['From', ...ps.flatMap((p) => pair(p.from))],
		['To', ...ps.flatMap((p) => pair(p.to))],
		['Criticality', ...ps.flatMap(() => ['Breakdowns', 'Downtime (hours)'])],
		...r.groups.map((g) => [g.label, ...ps.flatMap((p) => [g.per[p.key].breakdowns, hours(g.per[p.key].minutes)])]),
		[],
		['Updated (India time):', istText(r.updatedAt)],
		...below('Machine stopped for repair (issue tickets)', 'Stops', (x) => x.repair),
		...below('Machine stopped for planned maintenance', 'Stops', (x) => x.maintenance),
		...below('All downtime (breakdown + repair + planned maintenance)', 'Times stopped', (x) => x.all),
	]);
}

/**
 * Every breakdown behind the numbers, then every stop, with its hours inside
 * each period (blank: not in it). A stop's hours leave out those already
 * counted by a breakdown or another stop of the machine.
 */
export function downtimeDataCsv(r) {
	return toCsv([
		['Ticket', 'Plant', 'Machine ID', 'Machine', 'Criticality', 'Status', 'Stopped at', 'Running again at', 'Downtime (h:mm)',
			...r.periods.map((p) => `Hours in: ${p.label}`), 'Kind'],
		...r.breakdowns.map((b) => [
			b.ticketNo, b.plantName, b.assetId, b.machineName, groupLabel(b.criticality), b.status, istText(b.downSince),
			b.stillDown ? 'Still down' : istText(b.runningAt), hhmm(b.minutes),
			...r.periods.map((p) => (b.per[p.key] === null ? '' : hours(b.per[p.key]))), 'Breakdown',
		]),
		...r.stops.map((s) => [
			s.ticketNo, s.plantName, s.assetId, s.machineName, groupLabel(s.criticality), s.status, istText(s.from),
			s.stillStopped ? 'Still stopped' : istText(s.to), hhmm(s.minutes),
			...r.periods.map((p) => (s.per[p.key] === null ? '' : hours(s.per[p.key]))), STOP_KINDS[s.kind],
		]),
	]);
}

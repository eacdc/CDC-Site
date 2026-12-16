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
 */

import { ready, Ticket, Machine } from '../db.js';
import { PLANTS, CRITICALITY, OPEN_TICKET_STATUSES } from '../config.js';
import { weekStart, istText, toCsv } from './mis.js';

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

const GROUPS = [...CRITICALITY, ''];
export const groupLabel = (c) => (c ? c : 'Not rated');

/** The numbers from breakdown tickets and their machines (assetId → machine). */
export function downtimeNumbers(tickets, machines, periods, now = new Date()) {
	const blank = () => Object.fromEntries(periods.map((p) => [p.key, { breakdowns: 0, minutes: 0 }]));
	const groups = Object.fromEntries([...GROUPS, 'total'].map((g) => [g, blank()]));
	const byMachine = new Map();
	const rows = [];
	for (const t of tickets) {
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
		let mc = byMachine.get(t.assetId);
		if (!mc) {
			mc = { assetId: t.assetId, name: m?.name || t.machineName || '', plant: t.plant, plantName: PLANTS[t.plant]?.name || t.plant, criticality: crit, down: false, per: blank() };
			byMachine.set(t.assetId, mc);
		}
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
	return {
		updatedAt: now,
		periods: periods.map((p) => ({ key: p.key, label: p.label, from: ymd(p.from), to: ymd(new Date(p.to.getTime() - 1)) })),
		groups: [...GROUPS, 'total'].map((g) => ({ criticality: g === 'total' ? 'total' : g, label: g === 'total' ? 'Total' : groupLabel(g), per: groups[g] })),
		machines: [...byMachine.values()],
		breakdowns: rows.sort((a, b) => new Date(b.downSince) - new Date(a.downSince)),
	};
}

/** Breakdowns that touch the last 365 days, in the given plants. */
export async function downtimeReport({ now = new Date(), plants = null } = {}) {
	await ready();
	const periods = downtimePeriods(now);
	const from = periods.reduce((m, p) => (p.from < m ? p.from : m), now);
	const filter = {
		type: 'Breakdown',
		status: { $ne: 'Cancelled' },
		downSince: { $ne: null, $lt: now },
		$or: [{ status: { $in: OPEN_TICKET_STATUSES } }, { runningAt: { $gte: from } }, { runningAt: null, closedAt: { $gte: from } }],
	};
	if (plants) filter.plant = { $in: plants };
	const tickets = await Ticket.find(filter, { ticketNo: 1, plant: 1, assetId: 1, machineName: 1, status: 1, downSince: 1, runningAt: 1, closedAt: 1 }).lean();
	const ids = [...new Set(tickets.map((t) => t.assetId))];
	const machines = new Map((await Machine.find({ assetId: { $in: ids } }, { assetId: 1, name: 1, criticality: 1 }).lean()).map((m) => [m.assetId, m]));
	return downtimeNumbers(tickets, machines, periods, now);
}

const hours = (min) => (Math.round((min / 60) * 10) / 10).toFixed(1);
export const hhmm = (min) => (min == null ? '' : `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`);

/** The summary for the Google Sheet: A, B, C, Not rated and Total for each period. */
export function downtimeCsv(r) {
	const ps = r.periods;
	const pair = (x) => [x, ''];
	return toCsv([
		['Machine downtime by criticality'],
		['Period', ...ps.flatMap((p) => pair(p.label))],
		['From', ...ps.flatMap((p) => pair(p.from))],
		['To', ...ps.flatMap((p) => pair(p.to))],
		['Criticality', ...ps.flatMap(() => ['Breakdowns', 'Downtime (hours)'])],
		...r.groups.map((g) => [g.label, ...ps.flatMap((p) => [g.per[p.key].breakdowns, hours(g.per[p.key].minutes)])]),
		[],
		['Updated (India time):', istText(r.updatedAt)],
	]);
}

/** Every breakdown behind the numbers, with its hours inside each period (blank: not in it). */
export function downtimeDataCsv(r) {
	return toCsv([
		['Ticket', 'Plant', 'Machine ID', 'Machine', 'Criticality', 'Status', 'Stopped at', 'Running again at', 'Downtime (h:mm)',
			...r.periods.map((p) => `Hours in: ${p.label}`)],
		...r.breakdowns.map((b) => [
			b.ticketNo, b.plantName, b.assetId, b.machineName, groupLabel(b.criticality), b.status, istText(b.downSince),
			b.stillDown ? 'Still down' : istText(b.runningAt), hhmm(b.minutes),
			...r.periods.map((p) => (b.per[p.key] === null ? '' : hours(b.per[p.key]))),
		]),
	]);
}

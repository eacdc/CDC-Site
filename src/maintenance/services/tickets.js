/**
 * Tickets: a problem reported on one machine, from the report to "running
 * again".
 *
 * Most tickets start at the machine: scanning its QR opens the report form
 * (no sign-in). The coordinator can also open one from the screens. Each
 * report is its own ticket, so a machine can have several open at once, and
 * each is closed separately.
 *
 *   Open → Assigned (admin / coordinator / plant head assigns it to an
 *          engineer and chooses when it should be done: same day, within 3
 *          days, within 7 days, more than 7 days)
 *        → Closed (by the engineer or a manager, from the app or the QR scan),
 *   or Cancelled.
 *
 * WhatsApp (wa-post.js), sending only: a new ticket and a closed ticket are
 * posted into the plant's maintenance group; an assigned ticket is sent to the
 * engineer one to one, with when it should be done. Nothing is read back
 * from WhatsApp.
 *
 * Open tickets decide the machine's status: a Breakdown makes it Down, an
 * Issue makes it Running with issue, and closing the last one puts it back to
 * Running. While the machine is stopped for an Issue or planned maintenance
 * (stops.js) it is Stopped for repair / Stopped for maintenance.
 */

import { ready, Machine, Ticket, User, Department, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import {
	reportPost, closedPost, machineStoppedPost, assignedMessage, stoppedMessage, storeTicketPhoto, photoUrl, send, postsFor, groupFor, dmTo, targetText, fmtWhen, fmtDay, fmtMinutes,
} from './wa-post.js';
import { openStop, stopMinutes, stopKind, checkStops, minuteOf } from './stops.js';
import { can, PLANTS, CAN, ROLES, OPEN_TICKET_STATUSES, TICKET_TARGETS, PM_TICKET } from '../config.js';
import { pendingDueDates, todayIst } from './pm-dates.js';
import { assertPlant } from '../auth.js';

export { groupFor };

// ── machine status, downtime, targets ─────────────────────────────────

/**
 * The machine status its open tickets call for. A Breakdown means Down; a
 * stop still running means Stopped for repair (or for maintenance); a
 * Planned maintenance ticket means Under planned maintenance; an Issue means
 * Running with issue (an idle machine stays Idle). No open ticket puts a
 * ticket status back to Running and leaves Idle alone.
 */
export function deriveMachineStatus(current, openTickets) {
	if (openTickets.some((t) => t.type === 'Breakdown')) return 'Down';
	const stopped = openTickets.filter((t) => openStop(t));
	if (stopped.length) return stopped.some((t) => stopKind(t.type) === 'repair') ? 'Stopped for repair' : 'Stopped for maintenance';
	if (openTickets.some((t) => t.type === PM_TICKET)) return 'Under planned maintenance';
	if (openTickets.length) return current === 'Idle' ? 'Idle' : 'Running with issue';
	return current === 'Idle' ? 'Idle' : 'Running';
}

/**
 * The plan date a Planned maintenance ticket is for: the one chosen (it must
 * be one still to do), else the earliest still to do; '' for another type or
 * a machine with no plan.
 */
export function pmDateFor(machine, type, wanted = '') {
	if (type !== PM_TICKET || !machine.pmPlan) return '';
	const pending = pendingDueDates(machine.pmPlan, machine.pmDone || []).map((x) => x.date);
	if (wanted) {
		if (!pending.includes(wanted)) throw new ApiError(400, 'NOT_A_PLAN_DATE', `${wanted} is not one of ${machine.assetId}'s planned dates still to do.`);
		return wanted;
	}
	return pending[0] || '';
}

/** The India date of a moment, YYYY-MM-DD. */
const istDay = (at) => todayIst(new Date(at));

/**
 * A closed Planned maintenance ticket fills its plan date's Actual date with
 * the day it closed (a date already marked done is left as it is).
 */
async function fillPmActual(t, user, closedAt) {
	if (t.type !== PM_TICKET || !t.pmDueDate) return;
	const m = await Machine.findOne({ assetId: t.assetId });
	if (!m || !m.pmPlan || (m.pmDone || []).some((d) => d.dueDate === t.pmDueDate)) return;
	const doneOn = istDay(closedAt);
	m.pmDone = [...(m.pmDone || []), { dueDate: t.pmDueDate, doneOn, note: `Ticket ${t.ticketNo}`, by: actorOf(user), at: new Date() }];
	await m.save();
	await audit({ user, entity: 'machine', entityId: t.assetId, action: 'pm-done', changes: [{ field: 'pmDone', from: t.pmDueDate, to: doneOn }], note: `Ticket ${t.ticketNo}` });
}

export function minutesBetween(from, to) {
	if (!from || !to) return null;
	return Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));
}

export function formatTicketNo(plant, seq) {
	return `TK-${plant}-${String(seq).padStart(4, '0')}`;
}

const IST_MS = (5 * 60 + 30) * 60000;

/**
 * The due time for a target chosen at `from`: the end of the day (India
 * time) `days` days later; null for a target without a due date.
 */
export function dueAtFor(code, from = new Date(), date = '') {
	if (code === 'date') {
		// The end of the picked day, India time.
		const [y, m, d] = String(date).split('-').map(Number);
		return y && m && d ? new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - IST_MS) : null;
	}
	const target = TICKET_TARGETS.find((x) => x.code === code);
	if (!target || target.days == null) return null;
	const ist = new Date(new Date(from).getTime() + IST_MS);
	const endOfDayIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + target.days, 23, 59, 59, 999);
	return new Date(endOfDayIst - IST_MS);
}

export function targetLabel(code, dueAt = null) {
	if (code === 'date' && dueAt) return `By ${fmtDay(dueAt)}`;
	return TICKET_TARGETS.find((x) => x.code === code)?.label || '';
}

/** "Within 3 days (by 05 Dec)", "Same day (today, 02 Dec)", "By 10 Dec". */
function whenText(code, dueAt) {
	if (code === 'date') return targetLabel(code, dueAt);
	return targetText(targetLabel(code), dueAt, { sameDay: code === 'same-day' });
}

/**
 * When the ticket first got a to-be-done time: stored since 7 Dec 2026, and
 * read from the timeline for older tickets.
 */
export function firstDateAt(t) {
	if (t.firstTargetAt) return new Date(t.firstTargetAt);
	let first = null;
	for (const u of t.updates || []) {
		if (u.kind === 'assigned' || (u.kind === 'note' && /^To be done:/.test(u.text || ''))) {
			if (!first || new Date(u.at) < first) first = new Date(u.at);
		}
	}
	return first || (t.target?.setAt ? new Date(t.target.setAt) : null);
}

/**
 * Sets the to-be-done time. Keeping the same choice (say, assigning someone
 * else) keeps the date already given; moving the date later is an extension
 * and needs a reason, kept on the ticket for the MIS.
 */
export function setTarget(t, user, { target, targetDate = '', reason = '' }, now = new Date()) {
	const old = t.target?.code ? t.target : null;
	const same = old && old.code === target && target !== 'date';
	const dueAt = same ? old.dueAt || null : dueFor(target, targetDate, now);
	const when = whenText(target, dueAt);
	let extension = null;
	if (old?.dueAt && (!dueAt || new Date(dueAt) > new Date(old.dueAt))) {
		const was = whenText(old.code, old.dueAt);
		const why = String(reason || '').trim();
		if (!why) {
			throw new ApiError(400, 'EXTENSION_REASON', `This moves the date later: ${was} → ${when}. Say why it is being extended.`, { from: was, to: when });
		}
		extension = { at: now, by: actorOf(user), from: old.dueAt, to: dueAt, fromText: was, toText: when, reason: why.slice(0, 300) };
		t.extensions = [...(t.extensions || []), extension];
	}
	if (!t.firstTargetAt) t.firstTargetAt = firstDateAt(t) || now;
	if (!same) t.target = { code: target, dueAt, setBy: actorOf(user), setAt: now };
	const said = extension ? ` (extended from ${extension.fromText}. Reason: ${extension.reason})` : '';
	return { dueAt, when, said };
}

/** The due time for an assignment; a picked date must be from today to a year ahead. */
function dueFor(target, targetDate, now) {
	const dueAt = dueAtFor(target, now, targetDate);
	if (target === 'date') {
		if (!dueAt) throw new ApiError(400, 'VALIDATION_FAILED', 'Pick the date it should be done by.');
		if (dueAt < now) throw new ApiError(400, 'VALIDATION_FAILED', 'The date is in the past. Pick today or a later day.');
		if (dueAt - now > 366 * 86400000) throw new ApiError(400, 'VALIDATION_FAILED', 'Pick a date within a year.');
	}
	return dueAt;
}

const SYSTEM = { id: 'system', name: 'System' };

function actorOf(user) {
	return user ? { id: String(user.id), name: user.name } : SYSTEM;
}

function personOf(user) {
	return { id: String(user.id), name: user.name, phone: user.mobile || '' };
}

/** Puts the machine's status in line with its open tickets; returns the machine. */
export async function refreshMachineStatus(assetId, { by = SYSTEM, at = new Date(), note = '' } = {}) {
	const m = await Machine.findOne({ assetId });
	if (!m) return null;
	const open = await Ticket.find({ assetId, status: { $in: OPEN_TICKET_STATUSES } }, { type: 1, stops: 1 }).lean();
	const next = deriveMachineStatus(m.status, open);
	if (next === m.status) return m;
	const from = m.status;
	m.status = next;
	m.statusSince = at;
	m.updatedBy = by;
	await m.save();
	await audit({ user: by, entity: 'machine', entityId: assetId, action: 'status', changes: [{ field: 'status', from, to: next }], note });
	return m;
}

// ── presenting ──────────────────────────────────────────────────────────

function presentTarget(x) {
	if (!x?.code) return null;
	return { code: x.code, label: targetLabel(x.code, x.dueAt), dueAt: x.dueAt || null, setBy: x.setBy?.name || '', setAt: x.setAt || null };
}

function present(t, { full = false } = {}) {
	const open = OPEN_TICKET_STATUSES.includes(t.status);
	const target = presentTarget(t.target);
	const out = {
		ticketNo: t.ticketNo,
		plant: t.plant,
		plantName: PLANTS[t.plant]?.name || t.plant,
		assetId: t.assetId,
		machineName: t.machineName,
		departmentCode: t.departmentCode,
		type: t.type,
		pmDueDate: t.pmDueDate || '',
		status: t.status,
		open,
		/** How many times the to-be-done date was moved later. */
		extendedTimes: (t.extensions || []).length,
		problem: t.problem,
		source: t.source,
		reportedBy: t.reportedBy || {},
		reportedAt: t.reportedAt,
		downSince: t.downSince,
		assignedTo: t.assignedTo?.name ? t.assignedTo : null,
		assignedAt: t.assignedAt,
		startedAt: t.startedAt,
		target,
		dueAt: target?.dueAt || null,
		overdue: Boolean(open && target?.dueAt && new Date(target.dueAt) < new Date()),
		closedAt: t.closedAt,
		closedBy: t.closedBy?.name || '',
		closeNote: t.closeNote,
		runningAt: t.runningAt,
		downtimeMinutes: open && t.downSince ? minutesBetween(t.downSince, new Date()) : t.downtimeMinutes,
		/** Stops for the work of an Issue or planned maintenance, with their total; stoppedSince while one runs. */
		stops: (t.stops || []).map((s) => ({ from: s.from, to: s.to || null, by: s.by?.name || '', endedBy: s.endedBy?.name || '' })),
		stopMinutes: stopMinutes(t),
		stoppedSince: open ? openStop(t)?.from || null : null,
		cancelReason: t.cancelReason,
		lastUpdateAt: (t.updates || []).reduce((m, u) => (u.at > m ? u.at : m), t.reportedAt),
	};
	if (full) {
		out.updates = (t.updates || []).map((u) => ({
			at: u.at, kind: u.kind, by: u.by?.name || '', phone: u.by?.phone || '', text: u.text, mediaUrl: u.mediaUrl, mediaType: u.mediaType, mediaKey: u.mediaKey || '',
		})).sort((a, b) => new Date(a.at) - new Date(b.at));
	}
	return out;
}

// ── WhatsApp ────────────────────────────────────────────────────────────

async function placeOf(m) {
	const dept = await Department.findOne({ code: m.departmentCode }, { name: 1 }).lean();
	return { departmentName: dept?.name || m.departmentCode, plantName: PLANTS[m.plant]?.name || m.plant };
}

/** Posts a new ticket to the plant group; 'sent' | 'pending' | 'skipped' | 'no-group'. */
async function postNewTicket(machine, ticket, reporter, mediaKey = '') {
	const to = groupFor(machine.plant);
	if (!to) return 'no-group';
	const text = reportPost({ machine, ...(await placeOf(machine)), type: ticket.type, problem: ticket.problem, reporter, ticketNo: ticket.ticketNo, pmDueDate: ticket.pmDueDate });
	return send({ ticketNo: ticket.ticketNo, kind: 'report', to, toName: 'maintenance group', text, mediaKey });
}

// ── opening ─────────────────────────────────────────────────────────────

/** Opens a ticket. `reporter` is { id?, name, phone }; `by` the actor written to the audit. */
export async function openTicket({ machine, type, problem, source, reporter, reportedAt = new Date(), mediaKey = '', by = SYSTEM, pmDueDate = '' }) {
	await ready();
	const ticketNo = formatTicketNo(machine.plant, await nextSeq(`ticket:${machine.plant}`));
	const doc = await Ticket.create({
		ticketNo,
		plant: machine.plant,
		assetId: machine.assetId,
		machineName: machine.name,
		departmentCode: machine.departmentCode,
		type,
		pmDueDate,
		status: 'Open',
		problem,
		source,
		reportedBy: reporter,
		reportedAt,
		downSince: type === 'Breakdown' ? reportedAt : null,
		updates: [{ at: reportedAt, kind: 'report', by: reporter, text: problem, mediaKey, mediaType: mediaKey ? 'image' : '' }],
		createdBy: by,
		updatedBy: by,
	});
	await audit({ user: by, entity: 'ticket', entityId: ticketNo, action: 'opened', note: `${machine.assetId} ${type}: ${problem}`.slice(0, 300) });
	await refreshMachineStatus(machine.assetId, { by, at: reportedAt, note: ticketNo });
	return present(doc.toObject());
}

/**
 * The QR report form, sent without signing in. Saves the ticket and posts it
 * into the plant's WhatsApp group. The person is whoever they say they are; a
 * mobile that belongs to a module user is shown under that user's name.
 */
export async function reportFromForm({ assetId, type, problem, name, mobile, photo = null, pmDueDate = '' }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m || m.retired) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	const user = await User.findOne({ mobile, active: true }, { name: 1 }).lean();
	const reporter = { id: user ? String(user._id) : '', name: user?.name || name, phone: mobile };
	const mediaKey = photo?.length ? await storeTicketPhoto(photo, m.plant) : '';
	const pmDate = pmDateFor(m, type, pmDueDate);
	const ticket = await openTicket({
		machine: m, type, problem, source: 'form', reporter, mediaKey, pmDueDate: pmDate,
		by: { id: reporter.id || `form:${mobile}`, name: `${reporter.name} (QR form)` },
	});
	const posted = await postNewTicket(m, ticket, reporter, mediaKey);
	return { ticketNo: ticket.ticketNo, type: ticket.type, posted };
}

/** A ticket opened from the screens (a phone call, a message). Posted to the group too. */
export async function raiseTicket(user, { assetId, type, problem, pmDueDate = '' }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	assertPlant(user, m.plant);
	if (m.retired) throw new ApiError(409, 'RETIRED', `${assetId} is retired.`);
	const reporter = personOf(user);
	const ticket = await openTicket({ machine: m, type, problem, source: 'app', reporter, by: actorOf(user), pmDueDate: pmDateFor(m, type, pmDueDate) });
	const posted = await postNewTicket(m, ticket, reporter);
	return { ticket, posted };
}

// ── reading ─────────────────────────────────────────────────────────────

function escapeRegex(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Lists need each update's kind and time (last activity), not its text. */
const LIST_FIELDS = { 'updates.text': 0, 'updates.mediaUrl': 0, 'updates.mediaType': 0, 'updates.mediaKey': 0, 'updates.by': 0 };

/** Open tickets first: breakdowns, then the longest waiting. Others newest first. */
function sortTickets(a, b) {
	if (a.open !== b.open) return a.open ? -1 : 1;
	if (a.open) {
		if (a.type !== b.type) return a.type === 'Breakdown' ? -1 : 1;
		return new Date(a.reportedAt) - new Date(b.reportedAt);
	}
	return new Date(b.closedAt || b.reportedAt) - new Date(a.closedAt || a.reportedAt);
}

export async function listTickets(user, q = {}) {
	await ready();
	if (q.plant) assertPlant(user, q.plant);
	const filter = { plant: { $in: q.plant ? [q.plant] : user.visiblePlants } };
	const view = q.view || 'open';
	if (view === 'open') filter.status = { $in: OPEN_TICKET_STATUSES };
	else if (view === 'closed') filter.status = { $in: ['Closed', 'Cancelled'] };
	if (q.type) filter.type = q.type;
	if (q.assetId) filter.assetId = q.assetId;
	if (q.mine) filter['assignedTo.id'] = String(user.id);
	if (q.overdue) {
		filter.status = { $in: OPEN_TICKET_STATUSES };
		filter['target.dueAt'] = { $lt: new Date() };
	}
	if (q.from || q.to) {
		// Whole days, India time: from 00:00 on `from` to 23:59 on `to`.
		filter.reportedAt = {
			...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}),
			...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999+05:30`) } : {}),
		};
	}
	if (q.search) {
		const re = new RegExp(escapeRegex(q.search), 'i');
		filter.$or = [{ ticketNo: re }, { assetId: re }, { machineName: re }, { problem: re }, { 'reportedBy.name': re }, { 'assignedTo.name': re }];
	}
	// Closed and All show the latest 300, or up to 3000 within a date range.
	const rows = await Ticket.find(filter, LIST_FIELDS).sort({ reportedAt: -1 }).limit(view === 'open' ? 1000 : q.from || q.to ? 3000 : 300).lean();
	const tickets = rows.map((t) => present(t)).sort(sortTickets);

	const openRows = await Ticket.find({ plant: filter.plant, status: { $in: OPEN_TICKET_STATUSES } }, { type: 1, status: 1, assignedTo: 1, target: 1, stops: 1 }).lean();
	const now = new Date();
	const summary = {
		open: openRows.length,
		breakdowns: openRows.filter((t) => t.type === 'Breakdown').length,
		issues: openRows.filter((t) => t.type === 'Issue').length,
		planned: openRows.filter((t) => t.type === PM_TICKET).length,
		/** Machine stopped for an Issue or planned maintenance, and not marked running again. */
		stopped: openRows.filter((t) => t.type !== 'Breakdown' && openStop(t)).length,
		unassigned: openRows.filter((t) => t.status === 'Open').length,
		inProgress: openRows.filter((t) => t.status === 'In progress').length,
		mine: openRows.filter((t) => t.assignedTo?.id === String(user.id)).length,
		overdue: openRows.filter((t) => t.target?.dueAt && t.target.dueAt < now).length,
	};
	return { tickets, summary };
}

/**
 * The tickets on the Tickets screen as Excel (Manu, 7 Dec 2026): the ones
 * shown, in the order shown.
 */
export async function ticketsWorkbook(user, ticketNos) {
	await ready();
	const rows = await Ticket.find({ ticketNo: { $in: ticketNos }, plant: { $in: user.visiblePlants } }, LIST_FIELDS).lean();
	const byNo = new Map(rows.map((t) => [t.ticketNo, present(t)]));
	const { default: ExcelJS } = await import('exceljs');
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet('Tickets', { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
	const cols = [
		['Ticket', 15], ['Plant', 11], ['Machine ID', 14], ['Machine', 26], ['Type', 13], ['Plan date', 11], ['Problem', 44], ['Status', 16],
		['Reported by', 18], ['Reported at', 16], ['Assigned to', 18], ['To be done', 16], ['Date extended (times)', 10], ['Started at', 16],
		['Closed / cancelled at', 18], ['Closed by', 18], ['Running again at', 16], ['Down for (h:mm)', 10], ['Stopped for the work (h:mm)', 12], ['Work done / reason', 44],
	];
	ws.columns = cols.map(([header, width]) => ({ header, width }));
	const head = ws.getRow(1);
	head.font = { bold: true };
	head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
	head.alignment = { vertical: 'middle', wrapText: true };
	// Excel has no time zones: write the India time as it reads.
	const ist = (d) => (d ? new Date(new Date(d).getTime() + 330 * 60000) : null);
	const hm = (min) => (min == null ? '' : `${Math.floor(min / 60)}:${String(Math.round(min % 60)).padStart(2, '0')}`);
	for (const no of ticketNos) {
		const t = byNo.get(no);
		if (!t) continue;
		ws.addRow([
			t.ticketNo, t.plantName, t.assetId, t.machineName, t.type, t.pmDueDate || '', t.problem || '', t.status,
			t.reportedBy?.name || '', ist(t.reportedAt), t.assignedTo?.name || '', t.target ? (t.dueAt ? ist(t.dueAt) : t.target.label) : '', t.extendedTimes || '', ist(t.startedAt),
			ist(t.closedAt), t.closedBy || '', ist(t.runningAt), t.type === 'Breakdown' ? hm(t.downtimeMinutes) : '', t.stopMinutes ? hm(t.stopMinutes) : '',
			t.status === 'Cancelled' ? t.cancelReason || '' : t.closeNote || '',
		]);
	}
	const thin = { style: 'thin', color: { argb: 'FFB0B7C3' } };
	ws.eachRow((row, i) => {
		row.eachCell({ includeEmpty: true }, (c) => {
			c.border = { top: thin, left: thin, bottom: thin, right: thin };
			if (i > 1) c.alignment = { vertical: 'top', wrapText: true };
			if (c.value instanceof Date) c.numFmt = 'dd-mmm-yy hh:mm';
		});
	});
	ws.views = [{ state: 'frozen', ySplit: 1 }];
	ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
	return Buffer.from(await wb.xlsx.writeBuffer());
}

async function findTicket(user, ticketNo) {
	await ready();
	const t = await Ticket.findOne({ ticketNo });
	if (!t) throw new ApiError(404, 'UNKNOWN_TICKET', `No ticket ${ticketNo}.`);
	assertPlant(user, t.plant);
	return t;
}

export async function getTicket(user, ticketNo) {
	const t = await findTicket(user, ticketNo);
	const machine = await Machine.findOne({ assetId: t.assetId }, { status: 1, criticality: 1, name: 1 }).lean();
	const ticket = present(t.toObject(), { full: true });
	// Form photos sit in the private bucket: hand out a link that expires.
	await Promise.all(ticket.updates.map(async (u) => {
		if (u.mediaKey && !u.mediaUrl) {
			u.mediaUrl = await photoUrl(u.mediaKey).catch(() => '');
			u.mediaType = u.mediaType || 'image';
		}
		delete u.mediaKey;
	}));
	return {
		ticket,
		waPosts: await postsFor(t.ticketNo),
		machine: machine ? { status: machine.status, criticality: machine.criticality ?? null, name: machine.name } : null,
		canManage: can(user.role, 'manageTickets'),
		canWork: can(user.role, 'workTickets'),
		canEditTimes: can(user.role, 'editTicketTimes'),
	};
}

/** The machine page's ticket list. */
export async function machineTickets(user, assetId, limit = 20) {
	await ready();
	const rows = await Ticket.find({ assetId, plant: { $in: user.visiblePlants } }, LIST_FIELDS).sort({ reportedAt: -1 }).limit(limit).lean();
	return rows.map((t) => present(t)).sort(sortTickets);
}

/** People a ticket can be assigned to: anyone who works tickets at that plant. */
export async function assignees(user, plant) {
	await ready();
	assertPlant(user, plant);
	const rows = await User.find({ active: true, role: { $in: CAN.workTickets } }).sort({ name: 1 }).lean();
	return rows
		.filter((u) => ROLES[u.role]?.allPlants || (u.plants || []).includes(plant))
		.map((u) => ({ id: String(u._id), name: u.name, role: u.role, roleLabel: ROLES[u.role]?.label || u.role }));
}

// ── what a QR scan shows, without signing in ────────────────────────────

/**
 * The scan card: enough to recognise the machine, see its open tickets and
 * report on it, nothing more, because it needs no sign-in. Retired machines
 * are not reportable.
 */
export async function publicMachine(assetId) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m || m.retired) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	const dept = await Department.findOne({ code: m.departmentCode }).lean();
	const machine = {
		assetId: m.assetId,
		name: m.name,
		plant: m.plant,
		plantName: PLANTS[m.plant]?.name || m.plant,
		departmentName: dept?.name || m.departmentCode,
		status: m.status,
		statusSince: m.statusSince,
	};
	const open = await Ticket.find({ assetId, status: { $in: OPEN_TICKET_STATUSES } }, { updates: 0 }).sort({ reportedAt: 1 }).lean();
	return {
		machine,
		openTickets: open.map((t) => ({
			ticketNo: t.ticketNo,
			type: t.type,
			status: t.status,
			reportedAt: t.reportedAt,
			problem: t.problem,
			reportedBy: t.reportedBy?.name || '',
			assignedTo: t.assignedTo?.name || '',
			stoppedSince: openStop(t)?.from || null,
			stopMinutes: stopMinutes(t),
		})),
		// Where the plant has a WhatsApp group, a new ticket is also posted there.
		whatsappGroup: Boolean(groupFor(m.plant)),
		// For a Planned maintenance ticket: the plan's dates still to do (missed, then coming).
		hasPlan: Boolean(m.pmPlan),
		pmDates: pendingDueDates(m.pmPlan, m.pmDone || []),
	};
}

// ── working a ticket ────────────────────────────────────────────────────

function assertOpen(t) {
	if (!OPEN_TICKET_STATUSES.includes(t.status)) throw new ApiError(409, 'TICKET_CLOSED', `${t.ticketNo} is ${t.status.toLowerCase()}.`);
}

async function saveWith(user, t, action, note = '') {
	t.updatedBy = actorOf(user);
	await t.save();
	await audit({ user, entity: 'ticket', entityId: t.ticketNo, action, note: String(note).slice(0, 300) });
}

/**
 * Assigns the ticket to an engineer, with when it should be done (a
 * TICKET_TARGETS code), and sends them the ticket on WhatsApp. Assigning again
 * changes the engineer and/or the target and messages the engineer again.
 */
export async function assignTicket(user, ticketNo, { userId = '', target, targetDate = '', reason = '' }) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	if (!userId) {
		// Planned maintenance: assigning is optional, so the to-be-done time can be set on its own.
		if (t.type !== PM_TICKET) throw new ApiError(400, 'VALIDATION_FAILED', 'Choose who to assign it to.');
		const now = new Date();
		const { when, said } = setTarget(t, user, { target, targetDate, reason }, now);
		t.updates.push({ at: now, kind: 'note', by: personOf(user), text: `To be done: ${when}${said}` });
		await saveWith(user, t, 'target', `${when}${said}`);
		return { ticket: present(t.toObject(), { full: true }), messaged: 'not-needed' };
	}
	const person = await User.findById(userId).lean();
	if (!person || !person.active) throw new ApiError(400, 'UNKNOWN_USER', 'That person is not an active user.');
	if (!CAN.workTickets.includes(person.role)) throw new ApiError(400, 'CANNOT_WORK_TICKETS', `A ${ROLES[person.role]?.label || person.role} cannot be assigned tickets.`);
	if (!ROLES[person.role]?.allPlants && !(person.plants || []).includes(t.plant)) {
		throw new ApiError(400, 'NOT_THEIR_PLANT', `${person.name} does not work at ${PLANTS[t.plant].name}.`);
	}
	const now = new Date();
	const { when, said } = setTarget(t, user, { target, targetDate, reason }, now);
	t.assignedTo = { id: String(person._id), name: person.name };
	t.assignedAt = now;
	if (t.status === 'Open') t.status = 'Assigned';
	t.updates.push({ at: now, kind: 'assigned', by: personOf(user), text: `Assigned to ${person.name}, to be done: ${when}${said}` });
	await saveWith(user, t, 'assigned', `${person.name}; ${when}${said}`);

	let messaged = 'no-mobile';
	const to = dmTo(person.mobile);
	if (to) {
		const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
		const text = assignedMessage({ ticket: t.toObject(), ...(await placeOf(m || t)), assignedBy: user.name, target: when });
		messaged = await send({ ticketNo: t.ticketNo, kind: 'assigned', to, toName: person.name, text });
	}
	return { ticket: present(t.toObject(), { full: true }), messaged };
}

/**
 * Tells the assigned engineer, one to one, that someone else closed or
 * cancelled their ticket. 'sent' | 'pending' | 'skipped' | 'no-mobile' |
 * 'not-needed' (nobody assigned, or they did it themselves).
 */
async function tellAssignee(t, user, kind, note) {
	const assignee = t.assignedTo?.id;
	if (!assignee || assignee === String(user.id) || !/^[a-f0-9]{24}$/i.test(assignee)) return 'not-needed';
	const person = await User.findById(assignee, { name: 1, mobile: 1 }).lean();
	const to = dmTo(person?.mobile);
	if (!to) return 'no-mobile';
	const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
	const text = stoppedMessage({ ticket: t.toObject(), ...(await placeOf(m || t)), kind, by: user.name, note });
	return send({ ticketNo: t.ticketNo, kind: `${kind}-dm`, to, toName: person.name, text });
}

// ── the machine stopped for the work, and ran again ─────────────────────

/** "29 Dec, 2:00 pm to 29 Dec, 5:00 pm (3 h)". */
function stopText(s) {
	return `${fmtWhen(s.from)} to ${s.to ? `${fmtWhen(s.to)} (${fmtMinutes(minutesBetween(s.from, s.to))})` : 'now (still stopped)'}`;
}

/** Checks the ticket's stops as they would be, and puts them on it. */
function putStops(t, stops, closedAt = null) {
	t.stops = checkStops(stops, { reportedAt: t.reportedAt, closedAt, fmt: fmtWhen });
}

const plainStops = (t) => (t.toObject().stops || []);

/** Ends the stop still running, if any, at `at` (default now); returns it. */
function endStop(t, user, at) {
	const cur = openStop(t);
	if (!cur) return null;
	const to = at ? minuteOf(at) : new Date(Math.max(minuteOf(new Date()), new Date(cur.from)));
	const ended = { ...plainStops(t).find((s) => !s.to), to, endedBy: actorOf(user) };
	putStops(t, [...plainStops(t).filter((s) => s.to), ended]);
	return ended;
}

/**
 * The machine is stopped to do the work of an Issue or a planned maintenance
 * (default now). The ticket keeps its type; the stop counts as downtime of its
 * own kind. Posted into the plant's WhatsApp group.
 */
export async function stopMachine(user, ticketNo, { at } = {}) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	if (t.type === 'Breakdown') throw new ApiError(409, 'ALREADY_DOWN', 'A breakdown already counts the machine as stopped.');
	const already = () => new ApiError(409, 'ALREADY_STOPPED', `${t.machineName || t.assetId} is already marked stopped on ${t.ticketNo}.`);
	if (openStop(t)) throw already();
	const from = minuteOf(at || new Date());
	const stop = { from, to: null, by: actorOf(user) };
	checkStops([...plainStops(t), stop], { reportedAt: t.reportedAt, fmt: fmtWhen });
	const text = `Machine stopped for ${stopKind(t.type)} at ${fmtWhen(from)}`;
	// In one step, so two people tapping together make one stop and one message.
	const saved = await Ticket.findOneAndUpdate(
		{ _id: t._id, type: t.type, status: { $in: OPEN_TICKET_STATUSES }, stops: { $not: { $elemMatch: { to: null } } } },
		{ $push: { stops: stop, updates: { at: new Date(), kind: 'stop', by: personOf(user), text } }, $set: { updatedBy: actorOf(user) } },
		{ new: true },
	);
	if (!saved) throw already();
	await audit({ user, entity: 'ticket', entityId: t.ticketNo, action: 'stopped', note: text });
	await refreshMachineStatus(t.assetId, { by: actorOf(user), at: from, note: t.ticketNo });

	let posted = 'no-group';
	const to = groupFor(t.plant);
	if (to) {
		const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
		posted = await send({ ticketNo: t.ticketNo, kind: 'stopped', to, toName: 'maintenance group', text: machineStoppedPost({ ticket: saved.toObject(), ...(await placeOf(m || t)), by: user.name, at: from }) });
	}
	return { ticket: present(saved.toObject(), { full: true }), posted };
}

/** The machine stopped for the work runs again (default now). */
export async function machineRunning(user, ticketNo, { at } = {}) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	const ended = endStop(t, user, at);
	if (!ended) throw new ApiError(409, 'NOT_STOPPED', `${t.machineName || t.assetId} is not marked stopped on ${t.ticketNo}.`);
	const text = `Machine running again: stopped ${stopText(ended)}`;
	t.updates.push({ kind: 'running', by: personOf(user), text });
	await saveWith(user, t, 'running', text);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), at: ended.to, note: t.ticketNo });
	return { ticket: present(t.toObject(), { full: true }) };
}

/**
 * An admin correcting a ticket's stops, open or closed: the whole list as it
 * should be. Shown in the timeline and the audit; nothing goes on WhatsApp.
 */
export async function setStops(user, ticketNo, { stops }) {
	const t = await findTicket(user, ticketNo);
	if (t.status === 'Cancelled') throw new ApiError(409, 'TICKET_CLOSED', `${t.ticketNo} is cancelled.`);
	const isOpen = OPEN_TICKET_STATUSES.includes(t.status);
	const old = plainStops(t);
	if (t.type === 'Breakdown' && stops.some((s) => !s.to)) throw new ApiError(400, 'VALIDATION_FAILED', 'A breakdown already counts the machine as stopped: say when each stop ended.');
	const next = stops.map((s) => {
		const from = minuteOf(s.from);
		const to = s.to ? minuteOf(s.to) : null;
		if (to && +to === +from) throw new ApiError(400, 'VALIDATION_FAILED', `The stop from ${fmtWhen(from)} ends in the minute it began. Remove it instead.`);
		const was = old.find((o) => +o.from === +from);
		return { from, to, by: was?.by || actorOf(user), endedBy: to ? (was?.to ? was.endedBy : actorOf(user)) : undefined };
	});
	putStops(t, next, isOpen ? null : t.closedAt);
	const say = (list) => list.map(stopText).join('; ') || 'none';
	const from = say(old);
	const to = say(plainStops(t));
	if (from === to) return present(t.toObject(), { full: true });
	const text = `Stops: ${from} → ${to}`;
	t.updates.push({ kind: 'times', by: personOf(user), text });
	t.updatedBy = actorOf(user);
	await t.save();
	await audit({ user, entity: 'ticket', entityId: t.ticketNo, action: 'stops', changes: [{ field: 'stops', from, to }], note: text.slice(0, 300) });
	if (isOpen) await refreshMachineStatus(t.assetId, { by: actorOf(user), note: t.ticketNo });
	return present(t.toObject(), { full: true });
}

/**
 * Closes with what was done (optional). For a Breakdown, `runningAt` is when
 * the machine ran again (default now); downtime is counted from downSince to
 * then. For the others `runningAt` ends a stop still running, and `stopped`
 * adds one nobody marked at the time. The closing is posted into the plant's WhatsApp group, and when
 * someone else closes an engineer's ticket, the engineer is told.
 */
export async function closeTicket(user, ticketNo, { note = '', runningAt, stopped } = {}) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	const now = new Date();
	if (t.type === 'Breakdown') {
		const ran = runningAt ? new Date(runningAt) : now;
		if (Number.isNaN(ran.getTime())) throw new ApiError(400, 'VALIDATION_FAILED', 'Running-again time is not a date.');
		if (ran > new Date(now.getTime() + 5 * 60000)) throw new ApiError(400, 'VALIDATION_FAILED', 'Running-again time is in the future.');
		if (t.downSince && ran < t.downSince) throw new ApiError(400, 'VALIDATION_FAILED', 'Running-again time is before the machine stopped.');
		t.runningAt = ran;
		t.downtimeMinutes = minutesBetween(t.downSince, ran);
	} else {
		const ended = endStop(t, user, runningAt);
		if (ended) t.updates.push({ kind: 'running', by: personOf(user), text: `Machine running again: stopped ${stopText(ended)}` });
		if (stopped) {
			const s = { from: minuteOf(stopped.from), to: minuteOf(stopped.to), by: actorOf(user), endedBy: actorOf(user) };
			if (+s.to <= +s.from) throw new ApiError(400, 'VALIDATION_FAILED', 'Running again must be after the machine stopped.');
			putStops(t, [...plainStops(t), s]);
			t.updates.push({ kind: 'stop', by: personOf(user), text: `Machine was stopped for ${stopKind(t.type)}: ${stopText(s)}` });
		}
	}
	t.status = 'Closed';
	t.closedAt = now;
	t.closedBy = actorOf(user);
	t.closeNote = note || '';
	// Whose ticket it was, before a close by someone unassigned makes it theirs.
	const wasAssigned = Boolean(t.assignedTo?.id);
	if (!wasAssigned) t.assignedTo = actorOf(user);
	t.updates.push({ kind: 'status', by: personOf(user), text: note ? `Closed: ${note}` : 'Closed' });
	await saveWith(user, t, 'closed', note);
	await fillPmActual(t, user, now);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), at: t.runningAt || now, note: t.ticketNo });

	let posted = 'no-group';
	const to = groupFor(t.plant);
	if (to) {
		const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
		const text = closedPost({ ticket: t.toObject(), ...(await placeOf(m || t)), closedBy: user.name, note });
		posted = await send({ ticketNo: t.ticketNo, kind: 'closed', to, toName: 'maintenance group', text });
	}
	const messaged = wasAssigned ? await tellAssignee(t, user, 'closed', note) : 'not-needed';
	return { ticket: present(t.toObject(), { full: true }), posted, messaged };
}

/**
 * An admin correcting a closed ticket's times: when it was closed, and for a
 * Breakdown when the machine ran again (the downtime is worked out again).
 * Shown in the timeline and the audit; nothing is sent on WhatsApp.
 */
export async function setCloseTime(user, ticketNo, { closedAt, runningAt }) {
	const t = await findTicket(user, ticketNo);
	if (t.status !== 'Closed') throw new ApiError(409, 'NOT_CLOSED', `${t.ticketNo} is not closed.`);
	const bad = (msg) => new ApiError(400, 'VALIDATION_FAILED', msg);
	const latest = new Date(Date.now() + 5 * 60000);
	// The screens pick times to the minute: the minute something happened in counts as on time.
	const closed = new Date(closedAt);
	if (closed > latest) throw bad('The closing time is in the future.');
	if (+closed < minuteOf(t.reportedAt)) throw bad(`The closing time is before the ticket was reported (${fmtWhen(t.reportedAt)}).`);
	const lastStop = (t.stops || []).reduce((m, s) => (s.to && (!m || s.to > m) ? s.to : m), null);
	if (lastStop && minuteOf(closed) < minuteOf(lastStop)) throw bad(`The closing time is before the machine ran again (${fmtWhen(lastStop)}). Correct the stop times first.`);

	const changes = [];
	const said = [];
	if (+closed !== +t.closedAt) {
		changes.push({ field: 'closedAt', from: t.closedAt, to: closed });
		said.push(`Closed ${fmtWhen(t.closedAt)} → ${fmtWhen(closed)}`);
	}
	if (t.type === 'Breakdown') {
		const ran = runningAt ? new Date(runningAt) : t.runningAt || closed;
		if (minuteOf(ran) > minuteOf(closed)) throw bad('The machine cannot run again after the ticket was closed. Change the running-again time too.');
		if (t.downSince && +ran < minuteOf(t.downSince)) throw bad(`Running again is before the machine stopped (${fmtWhen(t.downSince)}).`);
		if (+ran !== +t.runningAt) {
			const minutes = minutesBetween(t.downSince, ran);
			changes.push({ field: 'runningAt', from: t.runningAt, to: ran }, { field: 'downtimeMinutes', from: t.downtimeMinutes, to: minutes });
			said.push(`Running again ${t.runningAt ? fmtWhen(t.runningAt) : '–'} → ${fmtWhen(ran)}`);
			t.runningAt = ran;
			t.downtimeMinutes = minutes;
		}
	}
	if (!changes.length) return present(t.toObject(), { full: true });
	t.closedAt = closed;
	const text = said.join('; ');
	t.updates.push({ kind: 'times', by: personOf(user), text });
	t.updatedBy = actorOf(user);
	await t.save();
	await audit({ user, entity: 'ticket', entityId: t.ticketNo, action: 'times', changes, note: text });
	if (t.type === PM_TICKET && t.pmDueDate) {
		const m = await Machine.findOne({ assetId: t.assetId });
		const entry = (m?.pmDone || []).find((d) => d.dueDate === t.pmDueDate && d.note === `Ticket ${t.ticketNo}`);
		if (entry && entry.doneOn !== istDay(closed)) {
			entry.doneOn = istDay(closed);
			m.markModified('pmDone');
			await m.save();
		}
	}
	return present(t.toObject(), { full: true });
}

export async function cancelTicket(user, ticketNo, reason) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	t.status = 'Cancelled';
	t.closedAt = new Date();
	t.closedBy = actorOf(user);
	t.cancelReason = reason;
	t.downtimeMinutes = null;
	endStop(t, user);
	t.updates.push({ kind: 'status', by: personOf(user), text: `Cancelled: ${reason}` });
	await saveWith(user, t, 'cancelled', reason);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), note: t.ticketNo });
	const messaged = await tellAssignee(t, user, 'cancelled', reason);
	return { ticket: present(t.toObject(), { full: true }), messaged };
}

export async function noteTicket(user, ticketNo, text) {
	const t = await findTicket(user, ticketNo);
	t.updates.push({ kind: 'note', by: personOf(user), text });
	await saveWith(user, t, 'note', text);
	return present(t.toObject(), { full: true });
}

/** Breakdown ↔ Issue, for a report that picked the wrong button. */
export async function setTicketType(user, ticketNo, type) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	if (t.type === PM_TICKET || type === PM_TICKET) throw new ApiError(409, 'TYPE_FIXED', 'A planned maintenance ticket stays planned maintenance: cancel it and raise another instead.');
	if (t.type === type) return present(t.toObject(), { full: true });
	const from = t.type;
	// Found broken while stopped for the work: the breakdown takes over from now.
	if (type === 'Breakdown') endStop(t, user);
	t.type = type;
	t.downSince = type === 'Breakdown' ? new Date() : null;
	t.updates.push({ kind: 'type', by: personOf(user), text: `${from} → ${type}` });
	await saveWith(user, t, 'type', `${from} → ${type}`);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), note: t.ticketNo });
	return present(t.toObject(), { full: true });
}

export { present as presentTicket };

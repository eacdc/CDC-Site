/**
 * Tickets: a problem reported on one machine, from the report to "running
 * again".
 *
 * Most tickets start at the machine: scanning its QR opens the report form
 * (no sign-in). The coordinator can also open one from the screens. Each
 * report is its own ticket, so a machine can have several open at once, and
 * each is closed separately.
 *
 *   Open → Assigned (admin / coordinator / plant head gives it to an engineer)
 *        → In progress (the engineer enters an estimated time and starts;
 *          a manager approves the estimate or changes it)
 *        → Closed (by the engineer or a manager, from the app or the QR scan),
 *   or Cancelled.
 *
 * WhatsApp (wa-post.js), sending only: a new ticket and a closed ticket are
 * posted into the plant's maintenance group; an assigned ticket is sent to the
 * engineer one to one. Nothing is read back from WhatsApp.
 *
 * Open tickets decide the machine's status: a Breakdown makes it Down, an
 * Issue makes it Running with issue, and closing the last one puts it back to
 * Running.
 */

import { ready, Machine, Ticket, User, Department, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import {
	reportPost, closedPost, assignedMessage, storeTicketPhoto, photoUrl, send, postsFor, groupFor, dmTo, fmtMinutes,
} from './wa-post.js';
import { can, PLANTS, CAN, ROLES, OPEN_TICKET_STATUSES } from '../config.js';
import { assertPlant } from '../auth.js';

export { groupFor };

// ── machine status, downtime, estimates ─────────────────────────────────

/**
 * The machine status its open tickets call for. A Breakdown means Down; an
 * Issue means Running with issue (an idle machine stays Idle); no open
 * ticket puts a ticket status back to Running and leaves Idle and planned
 * maintenance alone.
 */
export function deriveMachineStatus(current, openTickets) {
	if (openTickets.some((t) => t.type === 'Breakdown')) return 'Down';
	if (openTickets.length) return current === 'Idle' ? 'Idle' : 'Running with issue';
	if (current === 'Down' || current === 'Running with issue') return 'Running';
	return current;
}

export function minutesBetween(from, to) {
	if (!from || !to) return null;
	return Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));
}

export function formatTicketNo(plant, seq) {
	return `TK-${plant}-${String(seq).padStart(4, '0')}`;
}

/** When the work should be done: the start plus the estimate. */
export function expectedReadyAt(startedAt, minutes) {
	if (!startedAt || minutes == null) return null;
	return new Date(new Date(startedAt).getTime() + minutes * 60000);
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
	const open = await Ticket.find({ assetId, status: { $in: OPEN_TICKET_STATUSES } }, { type: 1 }).lean();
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

function presentEstimate(e) {
	if (!e || e.minutes == null) return null;
	return {
		minutes: e.minutes,
		state: e.state,
		proposedMinutes: e.proposedMinutes ?? null,
		proposedBy: e.proposedBy?.name || '',
		proposedAt: e.proposedAt,
		approvedBy: e.approvedBy?.name || '',
		approvedAt: e.approvedAt,
	};
}

function present(t, { full = false } = {}) {
	const open = OPEN_TICKET_STATUSES.includes(t.status);
	const estimate = presentEstimate(t.estimate);
	const readyAt = estimate ? expectedReadyAt(t.startedAt, estimate.minutes) : null;
	const out = {
		ticketNo: t.ticketNo,
		plant: t.plant,
		plantName: PLANTS[t.plant]?.name || t.plant,
		assetId: t.assetId,
		machineName: t.machineName,
		departmentCode: t.departmentCode,
		type: t.type,
		status: t.status,
		open,
		problem: t.problem,
		source: t.source,
		reportedBy: t.reportedBy || {},
		reportedAt: t.reportedAt,
		downSince: t.downSince,
		assignedTo: t.assignedTo?.name ? t.assignedTo : null,
		assignedAt: t.assignedAt,
		startedAt: t.startedAt,
		estimate,
		expectedReadyAt: readyAt,
		overdue: Boolean(open && readyAt && readyAt < new Date()),
		closedAt: t.closedAt,
		closedBy: t.closedBy?.name || '',
		closeNote: t.closeNote,
		runningAt: t.runningAt,
		downtimeMinutes: open && t.downSince ? minutesBetween(t.downSince, new Date()) : t.downtimeMinutes,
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
	const text = reportPost({ machine, ...(await placeOf(machine)), type: ticket.type, problem: ticket.problem, reporter, ticketNo: ticket.ticketNo });
	return send({ ticketNo: ticket.ticketNo, kind: 'report', to, toName: 'maintenance group', text, mediaKey });
}

// ── opening ─────────────────────────────────────────────────────────────

/** Opens a ticket. `reporter` is { id?, name, phone }; `by` the actor written to the audit. */
export async function openTicket({ machine, type, problem, source, reporter, reportedAt = new Date(), mediaKey = '', by = SYSTEM }) {
	await ready();
	const ticketNo = formatTicketNo(machine.plant, await nextSeq(`ticket:${machine.plant}`));
	const doc = await Ticket.create({
		ticketNo,
		plant: machine.plant,
		assetId: machine.assetId,
		machineName: machine.name,
		departmentCode: machine.departmentCode,
		type,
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
export async function reportFromForm({ assetId, type, problem, name, mobile, photo = null }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m || m.retired) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	const user = await User.findOne({ mobile, active: true }, { name: 1 }).lean();
	const reporter = { id: user ? String(user._id) : '', name: user?.name || name, phone: mobile };
	const mediaKey = photo?.length ? await storeTicketPhoto(photo, m.plant) : '';
	const ticket = await openTicket({
		machine: m, type, problem, source: 'form', reporter, mediaKey,
		by: { id: reporter.id || `form:${mobile}`, name: `${reporter.name} (QR form)` },
	});
	const posted = await postNewTicket(m, ticket, reporter, mediaKey);
	return { ticketNo: ticket.ticketNo, type: ticket.type, posted };
}

/** A ticket opened from the screens (a phone call, a message). Posted to the group too. */
export async function raiseTicket(user, { assetId, type, problem }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	assertPlant(user, m.plant);
	if (m.retired) throw new ApiError(409, 'RETIRED', `${assetId} is retired.`);
	const reporter = personOf(user);
	const ticket = await openTicket({ machine: m, type, problem, source: 'app', reporter, by: actorOf(user) });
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
	if (q.toApprove) {
		filter.status = { $in: OPEN_TICKET_STATUSES };
		filter['estimate.state'] = 'proposed';
	}
	if (q.search) {
		const re = new RegExp(escapeRegex(q.search), 'i');
		filter.$or = [{ ticketNo: re }, { assetId: re }, { machineName: re }, { problem: re }, { 'reportedBy.name': re }, { 'assignedTo.name': re }];
	}
	const rows = await Ticket.find(filter, LIST_FIELDS).sort({ reportedAt: -1 }).limit(view === 'open' ? 1000 : 300).lean();
	const tickets = rows.map((t) => present(t)).sort(sortTickets);

	const openRows = await Ticket.find({ plant: filter.plant, status: { $in: OPEN_TICKET_STATUSES } }, { type: 1, status: 1, assignedTo: 1, estimate: 1 }).lean();
	const summary = {
		open: openRows.length,
		breakdowns: openRows.filter((t) => t.type === 'Breakdown').length,
		issues: openRows.filter((t) => t.type === 'Issue').length,
		unassigned: openRows.filter((t) => t.status === 'Open').length,
		inProgress: openRows.filter((t) => t.status === 'In progress').length,
		mine: openRows.filter((t) => t.assignedTo?.id === String(user.id)).length,
		toApprove: openRows.filter((t) => t.estimate?.state === 'proposed').length,
	};
	return { tickets, summary };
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
		})),
		// Where the plant has a WhatsApp group, a new ticket is also posted there.
		whatsappGroup: Boolean(groupFor(m.plant)),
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

/** Assigns the ticket to an engineer and sends them the ticket on WhatsApp. */
export async function assignTicket(user, ticketNo, userId) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	const target = await User.findById(userId).lean();
	if (!target || !target.active) throw new ApiError(400, 'UNKNOWN_USER', 'That person is not an active user.');
	if (!CAN.workTickets.includes(target.role)) throw new ApiError(400, 'CANNOT_WORK_TICKETS', `A ${ROLES[target.role]?.label || target.role} cannot be assigned tickets.`);
	if (!ROLES[target.role]?.allPlants && !(target.plants || []).includes(t.plant)) {
		throw new ApiError(400, 'NOT_THEIR_PLANT', `${target.name} does not work at ${PLANTS[t.plant].name}.`);
	}
	t.assignedTo = { id: String(target._id), name: target.name };
	t.assignedAt = new Date();
	if (t.status === 'Open') t.status = 'Assigned';
	t.updates.push({ kind: 'assigned', by: personOf(user), text: `Assigned to ${target.name}` });
	await saveWith(user, t, 'assigned', target.name);

	let messaged = 'no-mobile';
	const to = dmTo(target.mobile);
	if (to) {
		const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
		const text = assignedMessage({ ticket: t.toObject(), ...(await placeOf(m || t)), assignedBy: user.name });
		messaged = await send({ ticketNo: t.ticketNo, kind: 'assigned', to, toName: target.name, text });
	}
	return { ticket: present(t.toObject(), { full: true }), messaged };
}

/**
 * The engineer's estimate of how long the work takes. The first one starts the
 * work (In progress). From an engineer it waits for approval; from admin,
 * coordinator or plant head it is approved at once. Entering it again replaces
 * it (and needs approving again).
 */
export async function estimateTicket(user, ticketNo, minutes) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	const now = new Date();
	const manager = can(user.role, 'manageTickets');
	const first = !t.estimate || t.estimate.minutes == null;
	const startsNow = t.status !== 'In progress';
	if (!t.assignedTo?.id) {
		t.assignedTo = actorOf(user);
		t.assignedAt = now;
	}
	if (startsNow) {
		t.status = 'In progress';
		t.startedAt = t.startedAt || now;
	}
	t.estimate = {
		minutes,
		state: manager ? 'approved' : 'proposed',
		proposedMinutes: minutes,
		proposedBy: actorOf(user),
		proposedAt: now,
		approvedBy: manager ? actorOf(user) : null,
		approvedAt: manager ? now : null,
	};
	const what = `${first ? 'Estimated' : 'Estimate changed to'} ${fmtMinutes(minutes)}${manager ? '' : ' (waiting for approval)'}`;
	t.updates.push({ at: now, kind: 'estimate', by: personOf(user), text: startsNow ? `Work started. ${what}` : what });
	await saveWith(user, t, startsNow ? 'started' : 'estimate', fmtMinutes(minutes));
	return present(t.toObject(), { full: true });
}

/** Admin, coordinator or plant head: approve the estimate, or change it and approve. */
export async function approveEstimate(user, ticketNo, minutes) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	if (!t.estimate || t.estimate.minutes == null) throw new ApiError(409, 'NO_ESTIMATE', 'There is no estimate to approve yet.');
	const now = new Date();
	const from = t.estimate.minutes;
	const changed = minutes != null && minutes !== from;
	t.estimate = {
		...t.estimate.toObject(),
		minutes: changed ? minutes : from,
		state: 'approved',
		approvedBy: actorOf(user),
		approvedAt: now,
	};
	const text = changed ? `Estimate changed from ${fmtMinutes(from)} to ${fmtMinutes(minutes)} and approved` : `Estimate of ${fmtMinutes(from)} approved`;
	t.updates.push({ at: now, kind: 'estimate', by: personOf(user), text });
	await saveWith(user, t, 'estimate approved', text);
	return present(t.toObject(), { full: true });
}

/**
 * Closes with what was done (optional). For a Breakdown, `runningAt` is when
 * the machine ran again (default now); downtime is counted from downSince to
 * then. The closing is posted into the plant's WhatsApp group.
 */
export async function closeTicket(user, ticketNo, { note = '', runningAt } = {}) {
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
	}
	t.status = 'Closed';
	t.closedAt = now;
	t.closedBy = actorOf(user);
	t.closeNote = note || '';
	if (!t.assignedTo?.id) t.assignedTo = actorOf(user);
	t.updates.push({ kind: 'status', by: personOf(user), text: note ? `Closed: ${note}` : 'Closed' });
	await saveWith(user, t, 'closed', note);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), at: t.runningAt || now, note: t.ticketNo });

	let posted = 'no-group';
	const to = groupFor(t.plant);
	if (to) {
		const m = await Machine.findOne({ assetId: t.assetId }, { departmentCode: 1, plant: 1 }).lean();
		const text = closedPost({ ticket: t.toObject(), ...(await placeOf(m || t)), closedBy: user.name, note });
		posted = await send({ ticketNo: t.ticketNo, kind: 'closed', to, toName: 'maintenance group', text });
	}
	return { ticket: present(t.toObject(), { full: true }), posted };
}

export async function cancelTicket(user, ticketNo, reason) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	t.status = 'Cancelled';
	t.closedAt = new Date();
	t.closedBy = actorOf(user);
	t.cancelReason = reason;
	t.downtimeMinutes = null;
	t.updates.push({ kind: 'status', by: personOf(user), text: `Cancelled: ${reason}` });
	await saveWith(user, t, 'cancelled', reason);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), note: t.ticketNo });
	return present(t.toObject(), { full: true });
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
	if (t.type === type) return present(t.toObject(), { full: true });
	const from = t.type;
	t.type = type;
	t.downSince = type === 'Breakdown' ? new Date() : null;
	t.updates.push({ kind: 'type', by: personOf(user), text: `${from} → ${type}` });
	await saveWith(user, t, 'type', `${from} → ${type}`);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), note: t.ticketNo });
	return present(t.toObject(), { full: true });
}

export { present as presentTicket };

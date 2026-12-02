/**
 * Tickets: a problem reported on one machine, from the report to "running
 * again".
 *
 * Most tickets start at the machine. Scanning its QR opens a short report
 * form (no sign-in); sending it saves the ticket here and posts the report
 * into the plant's WhatsApp maintenance group (wa-post.js), where replies to
 * it are read back onto the ticket (wa-ingest.js). A report typed straight
 * into the group in the same shape (reportTemplate) is turned into a ticket
 * too, and the coordinator can open one from the screens.
 *
 * A machine has at most one open ticket: a second report of the same machine
 * is added to the open one rather than opening another. Open tickets decide
 * the machine's status: a Breakdown makes it Down, an Issue makes it Running
 * with issue, and closing the last one puts it back to Running.
 */

import { ready, Machine, Ticket, User, Department, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { msgIdForms, reportPost, storeTicketPhoto, photoUrl, post, postsFor } from './wa-post.js';
import { can, PLANTS, CAN, ROLES, OPEN_TICKET_STATUSES, TICKET_TYPES, waGroups } from '../config.js';
import { assertPlant, normaliseMobile } from '../auth.js';

// ── the WhatsApp report: what a scan types, and how it is read back ─────

const HEADS = { Breakdown: '🔴 BREAKDOWN', Issue: '🟡 ISSUE (machine running)' };
export const PROBLEM_LABELS = { en: 'Problem', hi: 'समस्या', bn: 'সমস্যা', gu: 'સમસ્યા' };

/**
 * The message a QR scan opens WhatsApp with. The first line carries what the
 * server needs (type and machine ID); the person only writes after "Problem:".
 */
export function reportTemplate(machine, type, lang = 'en') {
	const label = lang !== 'en' && PROBLEM_LABELS[lang] ? `Problem / ${PROBLEM_LABELS[lang]}` : 'Problem';
	const where = [machine.departmentName, machine.plantName].filter(Boolean).join(', ');
	return `${HEADS[type]} · ${machine.assetId}\n${machine.name}${where ? ` (${where})` : ''}\n${label}: `;
}

const ID_IN_TEXT = /\b(PAN|AHM)-[A-Z]{2,4}-\d{3,4}\b/i;
const TYPE_WORD = /BREAKDOWN|ISSUE|🔴|🟡/i;
const LABEL_WORDS = Object.values(PROBLEM_LABELS).join('|');
const LABEL_LINE = new RegExp(`^\\s*\\*?\\s*(?:${LABEL_WORDS})(?:\\s*/\\s*(?:${LABEL_WORDS}))?\\s*\\*?\\s*[:：\\-]?\\s*`, 'i');

/**
 * Reads a WhatsApp message as a report, or returns null when it is not one.
 *
 * A report is a message with a line holding both a machine ID and the word
 * BREAKDOWN or ISSUE (or their dots), which is the first line of the
 * template. A message that only mentions an ID ("PAN-PRT-001 is fine now") is
 * not a report. The problem is what follows "Problem:", plus anything typed
 * above the template; without a "Problem:" line, everything after the machine
 * name line.
 */
export function parseReport(text) {
	const lines = String(text || '').split(/\r?\n/);
	const head = lines.findIndex((l) => ID_IN_TEXT.test(l) && TYPE_WORD.test(l));
	if (head < 0) return null;
	const assetId = ID_IN_TEXT.exec(lines[head])[0].toUpperCase();
	const type = /BREAKDOWN|🔴/i.test(lines[head]) ? 'Breakdown' : 'Issue';
	const rest = lines.slice(head + 1);
	const at = rest.findIndex((l) => LABEL_LINE.test(l));
	const body = at >= 0 ? [rest[at].replace(LABEL_LINE, ''), ...rest.slice(at + 1)] : rest.slice(1);
	const problem = [...lines.slice(0, head), ...body].join('\n').replace(/\n{3,}/g, '\n\n').trim();
	return { assetId, type, problem };
}

/** "919830012345@c.us" → "9830012345"; null when it is not an Indian mobile. */
export function jidToMobile(jid) {
	const digits = String(jid || '').split('@')[0].replace(/\D/g, '');
	const m = normaliseMobile(digits);
	return /^[6-9]\d{9}$/.test(m) ? m : null;
}

// ── machine status and downtime ─────────────────────────────────────────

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

const WHATSAPP = { id: 'whatsapp', name: 'WhatsApp' };

function actorOf(user) {
	return user ? { id: String(user.id), name: user.name } : WHATSAPP;
}

function personOf(user) {
	return { id: String(user.id), name: user.name, phone: user.mobile || '' };
}

/** Puts the machine's status in line with its open tickets; returns the machine. */
export async function refreshMachineStatus(assetId, { by = WHATSAPP, at = new Date(), note = '' } = {}) {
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

function present(t, { full = false } = {}) {
	const open = OPEN_TICKET_STATUSES.includes(t.status);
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
		closedAt: t.closedAt,
		closedBy: t.closedBy?.name || '',
		closeNote: t.closeNote,
		runningAt: t.runningAt,
		downtimeMinutes: open && t.downSince ? minutesBetween(t.downSince, new Date()) : t.downtimeMinutes,
		cancelReason: t.cancelReason,
		reports: (t.updates || []).filter((u) => u.kind === 'report').length,
		lastUpdateAt: (t.updates || []).reduce((m, u) => (u.at > m ? u.at : m), t.reportedAt),
	};
	if (full) {
		out.updates = (t.updates || []).map((u) => ({
			at: u.at, kind: u.kind, by: u.by?.name || '', phone: u.by?.phone || '', text: u.text, mediaUrl: u.mediaUrl, mediaType: u.mediaType, mediaKey: u.mediaKey || '',
		})).sort((a, b) => new Date(a.at) - new Date(b.at));
	}
	return out;
}

// ── opening ─────────────────────────────────────────────────────────────

/**
 * Opens a ticket, or adds the report to the machine's open ticket.
 * `reporter` is { id?, name, phone }; `by` the actor written to the audit.
 */
export async function openOrMerge({ machine, type, problem, source, reporter, reportedAt = new Date(), msgId = '', groupId = '', mediaUrl = '', mediaType = '', mediaKey = '', by = WHATSAPP }) {
	await ready();
	const update = { at: reportedAt, kind: 'report', by: reporter, text: problem, mediaUrl, mediaType, mediaKey, msgId };
	const existing = await Ticket.findOne({ assetId: machine.assetId, status: { $in: OPEN_TICKET_STATUSES } }).sort({ reportedAt: 1 });
	if (existing) {
		existing.updates.push(update);
		if (msgId) existing.waMsgIds.addToSet(...msgIdForms([msgId]));
		if (!existing.waGroupId && groupId) existing.waGroupId = groupId;
		if (!existing.problem && problem) existing.problem = problem;
		if (type === 'Breakdown' && existing.type === 'Issue') {
			existing.type = 'Breakdown';
			existing.downSince = reportedAt;
			existing.updates.push({ at: reportedAt, kind: 'type', by: reporter, text: 'Issue → Breakdown: reported again as stopped' });
		}
		existing.updatedBy = by;
		await existing.save();
		await audit({ user: by, entity: 'ticket', entityId: existing.ticketNo, action: 'reported again', note: `${reporter.name}: ${problem}`.slice(0, 300) });
		await refreshMachineStatus(machine.assetId, { by, at: reportedAt, note: existing.ticketNo });
		return { ticket: present(existing.toObject()), merged: true };
	}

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
		waGroupId: groupId,
		waMsgIds: msgIdForms([msgId]),
		updates: [update],
		createdBy: by,
		updatedBy: by,
	});
	await audit({ user: by, entity: 'ticket', entityId: ticketNo, action: 'opened', note: `${machine.assetId} ${type}: ${problem}`.slice(0, 300) });
	await refreshMachineStatus(machine.assetId, { by, at: reportedAt, note: ticketNo });
	return { ticket: present(doc.toObject()), merged: false };
}

/** A reply to a ticket's WhatsApp message (a photo, a voice note, "fixed"). */
export async function addReply(ticket, { reporter, at, text, mediaUrl = '', mediaType = '', msgId }) {
	ticket.updates.push({ at, kind: 'reply', by: reporter, text, mediaUrl, mediaType, msgId });
	if (msgId) ticket.waMsgIds.addToSet(...msgIdForms([msgId]));
	await ticket.save();
}

// ── reading ─────────────────────────────────────────────────────────────

function escapeRegex(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Lists need each update's kind and time (report count, last activity), not its text. */
const LIST_FIELDS = { 'updates.text': 0, 'updates.mediaUrl': 0, 'updates.mediaType': 0, 'updates.mediaKey': 0, 'updates.msgId': 0, 'updates.by': 0, waMsgIds: 0 };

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
	if (q.search) {
		const re = new RegExp(escapeRegex(q.search), 'i');
		filter.$or = [{ ticketNo: re }, { assetId: re }, { machineName: re }, { problem: re }, { 'reportedBy.name': re }, { 'assignedTo.name': re }];
	}
	const rows = await Ticket.find(filter, LIST_FIELDS).sort({ reportedAt: -1 }).limit(view === 'open' ? 1000 : 300).lean();
	const tickets = rows.map((t) => present(t)).sort(sortTickets);

	const openRows = await Ticket.find({ plant: filter.plant, status: { $in: OPEN_TICKET_STATUSES } }, { type: 1, status: 1, assignedTo: 1 }).lean();
	const summary = {
		open: openRows.length,
		breakdowns: openRows.filter((t) => t.type === 'Breakdown').length,
		issues: openRows.filter((t) => t.type === 'Issue').length,
		unassigned: openRows.filter((t) => t.status === 'Open').length,
		inProgress: openRows.filter((t) => t.status === 'In progress').length,
		mine: openRows.filter((t) => t.assignedTo?.id === String(user.id)).length,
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

/** People a ticket can be given to: anyone who works tickets at that plant. */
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
 * The scan card: enough to recognise the machine and report on it, nothing
 * more, because it needs no sign-in. Retired machines are not reportable.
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
	const open = await Ticket.findOne({ assetId, status: { $in: OPEN_TICKET_STATUSES } }, { updates: 0 }).sort({ reportedAt: 1 }).lean();
	return {
		machine,
		openTicket: open ? { ticketNo: open.ticketNo, type: open.type, status: open.status, reportedAt: open.reportedAt, problem: open.problem } : null,
		// Where the plant has a WhatsApp group, a sent report is also posted there.
		whatsappGroup: Boolean(groupFor(m.plant)),
	};
}

/** The plant's maintenance WhatsApp group id, or ''. */
export function groupFor(plant) {
	for (const [id, p] of waGroups()) if (p === plant) return id;
	return '';
}

/**
 * The QR report form, sent without signing in. Saves the ticket (or adds to
 * the machine's open one) and posts the report into the plant's WhatsApp
 * group. The person is whoever they say they are; a mobile that belongs to a
 * module user is shown under that user's name.
 */
export async function reportFromForm({ assetId, type, problem, name, mobile, photo = null }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m || m.retired) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	const user = await User.findOne({ mobile, active: true }, { name: 1 }).lean();
	const reporter = { id: user ? String(user._id) : '', name: user?.name || name, phone: mobile };
	const mediaKey = photo?.length ? await storeTicketPhoto(photo, m.plant) : '';
	const groupId = groupFor(m.plant);
	const { ticket, merged } = await openOrMerge({
		machine: m, type, problem, source: 'form', reporter, groupId,
		mediaKey, mediaType: mediaKey ? 'image' : '',
		by: { id: reporter.id || `form:${mobile}`, name: `${reporter.name} (QR form)` },
	});
	let posted = 'no-group';
	if (groupId) {
		const dept = await Department.findOne({ code: m.departmentCode }, { name: 1 }).lean();
		const text = reportPost({
			machine: m, departmentName: dept?.name || m.departmentCode, plantName: PLANTS[m.plant]?.name || m.plant,
			type, problem, reporter, ticketNo: ticket.ticketNo, merged,
		});
		posted = await post({ ticketNo: ticket.ticketNo, groupId, text, mediaKey });
	}
	return { ticketNo: ticket.ticketNo, type: ticket.type, merged, posted };
}

// ── opening and working tickets from the screens ────────────────────────

export async function raiseTicket(user, { assetId, type, problem }) {
	await ready();
	const m = await Machine.findOne({ assetId }).lean();
	if (!m) throw new ApiError(404, 'UNKNOWN_MACHINE', `No machine ${assetId} in the register.`);
	assertPlant(user, m.plant);
	if (m.retired) throw new ApiError(409, 'RETIRED', `${assetId} is retired.`);
	return openOrMerge({ machine: m, type, problem, source: 'app', reporter: personOf(user), by: actorOf(user) });
}

function assertOpen(t) {
	if (!OPEN_TICKET_STATUSES.includes(t.status)) throw new ApiError(409, 'TICKET_CLOSED', `${t.ticketNo} is ${t.status.toLowerCase()}.`);
}

async function saveWith(user, t, action, note = '') {
	t.updatedBy = actorOf(user);
	await t.save();
	await audit({ user, entity: 'ticket', entityId: t.ticketNo, action, note: String(note).slice(0, 300) });
}

export async function assignTicket(user, ticketNo, userId) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	const target = await User.findById(userId).lean();
	if (!target || !target.active) throw new ApiError(400, 'UNKNOWN_USER', 'That person is not an active user.');
	if (!CAN.workTickets.includes(target.role)) throw new ApiError(400, 'CANNOT_WORK_TICKETS', `A ${ROLES[target.role]?.label || target.role} cannot be given tickets.`);
	if (!ROLES[target.role]?.allPlants && !(target.plants || []).includes(t.plant)) {
		throw new ApiError(400, 'NOT_THEIR_PLANT', `${target.name} does not work at ${PLANTS[t.plant].name}.`);
	}
	t.assignedTo = { id: String(target._id), name: target.name };
	t.assignedAt = new Date();
	if (t.status === 'Open') t.status = 'Assigned';
	t.updates.push({ kind: 'assigned', by: personOf(user), text: `Given to ${target.name}` });
	await saveWith(user, t, 'assigned', target.name);
	return present(t.toObject(), { full: true });
}

export async function startTicket(user, ticketNo) {
	const t = await findTicket(user, ticketNo);
	assertOpen(t);
	if (t.status === 'In progress') return present(t.toObject(), { full: true });
	if (!t.assignedTo?.id) {
		t.assignedTo = actorOf(user);
		t.assignedAt = new Date();
	}
	t.status = 'In progress';
	t.startedAt = new Date();
	t.updates.push({ kind: 'status', by: personOf(user), text: 'Work started' });
	await saveWith(user, t, 'started');
	return present(t.toObject(), { full: true });
}

/**
 * Closes with what was done. For a Breakdown, `runningAt` is when the machine
 * ran again (default now); downtime is counted from downSince to then.
 */
export async function closeTicket(user, ticketNo, { note, runningAt }) {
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
	t.closeNote = note;
	if (!t.assignedTo?.id) t.assignedTo = actorOf(user);
	t.updates.push({ kind: 'status', by: personOf(user), text: `Closed: ${note}` });
	await saveWith(user, t, 'closed', note);
	await refreshMachineStatus(t.assetId, { by: actorOf(user), at: t.runningAt || now, note: t.ticketNo });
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

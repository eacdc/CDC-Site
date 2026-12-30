/**
 * The module's WhatsApp messages. Sending only: the module does not read the
 * groups or act on replies (the WhatsApp monitor reads groups for its own
 * purposes; that is separate).
 *
 *   - A new ticket (QR form or the screens) is posted into the plant's
 *     maintenance group, with the photo when there is one.
 *   - A machine stopped for the work of an Issue or planned maintenance is
 *     posted into the same group (Manu, 30 Dec 2026), and so is a closed ticket.
 *   - When someone other than the assigned engineer closes or cancels a
 *     ticket, the engineer is told one to one.
 *   - An assigned ticket is sent to the engineer, one to one, with when it
 *     should be done.
 *
 * Messages go out through Maytapi from the module's own number
 * (MAINT_MAYTAPI_PHONE_ID), or the WhatsApp monitor's when that is not set. Each is
 * written to mt_wa_outbox before the send, so when Maytapi fails nothing is
 * lost: the minute job tries again (MAX_TRIES times, for up to RETRY_FOR_MS).
 *
 * MAINT_WA_SEND=off keeps everything in the outbox unsent (marked "skipped"),
 * so a laptop testing against a copy of the data cannot message real people.
 */

import { ready, WaOutbox } from '../db.js';
import { appUrl, waGroups, waSendEnabled, waPhoneId, WA_GROUP_FROM } from '../config.js';
import { stopMinutes, stopKind } from './stops.js';

const MAX_TRIES = 5;
const RETRY_FOR_MS = 6 * 60 * 60 * 1000;
/** A send still "sending" after this long was cut off (a restart); it may be tried again. */
const STUCK_MS = 5 * 60 * 1000;
const PHOTO_MAX_BYTES = 6 * 1024 * 1024;
const PHOTO_FOLDER = 'maintenance-tickets';

// ── where messages go ───────────────────────────────────────────────────

/** The plant's maintenance WhatsApp group id (or the group it shares), or ''. */
export function groupFor(plant) {
	for (const [id, p] of waGroups()) if (p === plant) return id;
	const via = WA_GROUP_FROM[plant];
	return via && via !== plant ? groupFor(via) : '';
}

/** A one-to-one chat: Maytapi takes the number with the country code. */
export function dmTo(mobile) {
	return /^[6-9]\d{9}$/.test(mobile || '') ? `91${mobile}` : '';
}

// ── the messages ────────────────────────────────────────────────────────

const HEADS = { Breakdown: '🔴 *BREAKDOWN*', Issue: '🟡 *ISSUE* (machine running)', 'Planned maintenance': '🛠️ *PLANNED MAINTENANCE*' };
const TYPE_LINE = { Breakdown: '🔴 Breakdown', Issue: '🟡 Issue', 'Planned maintenance': '🛠️ Planned maintenance' };
const typeLine = (type) => TYPE_LINE[type] || TYPE_LINE.Issue;

function spacedMobile(m) {
	return /^\d{10}$/.test(m || '') ? `${m.slice(0, 5)} ${m.slice(5)}` : (m || '');
}

/** "2 h 30 min", "45 min", "1 day 2 h". */
export function fmtMinutes(min) {
	if (min == null) return '';
	const d = Math.floor(min / 1440);
	const h = Math.floor((min % 1440) / 60);
	const m = min % 60;
	const parts = [];
	if (d) parts.push(`${d} day${d > 1 ? 's' : ''}`);
	if (h) parts.push(`${h} h`);
	if (m || !parts.length) parts.push(`${m} min`);
	return parts.join(' ');
}

/** "02 Dec, 1:11 pm" in India time. */
export function fmtWhen(at) {
	if (!at) return '';
	return new Date(at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?(am|pm)$/i, (x) => x.toLowerCase());
}

const whereOf = ({ departmentName = '', plantName = '' }) => [departmentName, plantName].filter(Boolean).join(', ');
const ticketLink = (ticketNo) => `${appUrl()}/#/ticket/${ticketNo}`;

/** The group message for a new ticket. */
export function reportPost({ machine, departmentName, plantName, type, problem, reporter, ticketNo, pmDueDate = '' }) {
	const where = whereOf({ departmentName, plantName });
	const who = [reporter?.name, spacedMobile(reporter?.phone)].filter(Boolean).join(' · ');
	return [
		`${HEADS[type] || HEADS.Issue} · ${machine.assetId}`,
		`${machine.name}${where ? ` (${where})` : ''}`,
		pmDueDate ? `*Planned date:* ${fmtDay(`${pmDueDate}T12:00:00+05:30`)}` : '',
		`*${type === 'Planned maintenance' ? 'Work' : 'Problem'}:* ${problem}`,
		`*Reported by:* ${who}`,
		`*Ticket:* ${ticketNo}`,
	].filter(Boolean).join('\n');
}

/** The group message when a machine is stopped for an Issue's repair or for planned maintenance. */
export function machineStoppedPost({ ticket, departmentName, plantName, by, at }) {
	const where = whereOf({ departmentName, plantName });
	const pm = ticket.type === 'Planned maintenance';
	return [
		`${pm ? '🛠️ *MACHINE STOPPED FOR PLANNED MAINTENANCE*' : '🔧 *MACHINE STOPPED FOR REPAIR*'} · ${ticket.assetId}`,
		`${ticket.machineName}${where ? ` (${where})` : ''}`,
		`*${pm ? 'Work' : 'Problem'}:* ${ticket.problem}`,
		`*Stopped at:* ${fmtWhen(at)}`,
		`*Marked by:* ${by}`,
		`*Ticket:* ${ticket.ticketNo}`,
	].join('\n');
}

/** The group message for a closed ticket. */
export function closedPost({ ticket, departmentName, plantName, closedBy, note }) {
	const where = whereOf({ departmentName, plantName });
	const stopped = stopMinutes(ticket);
	return [
		`✅ *CLOSED* · ${ticket.assetId}`,
		`${ticket.machineName}${where ? ` (${where})` : ''}`,
		`*Ticket:* ${ticket.ticketNo} (${ticket.type}: ${ticket.problem})`,
		`*Closed by:* ${closedBy}`,
		note ? `*Work done:* ${note}` : '',
		ticket.type === 'Breakdown' && ticket.downtimeMinutes != null ? `*Downtime:* ${fmtMinutes(ticket.downtimeMinutes)}` : '',
		stopped ? `*Machine stopped for ${stopKind(ticket.type)}:* ${fmtMinutes(stopped)}` : '',
	].filter(Boolean).join('\n');
}

/** "05 Dec" in India time. */
export function fmtDay(at) {
	return at ? new Date(at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' }) : '';
}

/** "Within 3 days (by 05 Dec)", "Same day (today, 02 Dec)", "More than 7 days". */
export function targetText(label, dueAt, { sameDay = false } = {}) {
	if (!label) return '';
	if (!dueAt) return label;
	return `${label} (${sameDay ? 'today, ' : 'by '}${fmtDay(dueAt)})`;
}

/** The one-to-one message to the engineer a ticket is assigned to. */
export function assignedMessage({ ticket, departmentName, plantName, assignedBy, target = '' }) {
	const where = whereOf({ departmentName, plantName });
	const reported = [ticket.reportedBy?.name, spacedMobile(ticket.reportedBy?.phone)].filter(Boolean).join(' · ');
	return [
		`🔧 *Ticket assigned to you* · ${ticket.ticketNo}`,
		`${ticket.machineName} (${ticket.assetId}${where ? `, ${where}` : ''})`,
		`${typeLine(ticket.type)}: ${ticket.problem}`,
		`*Reported:* ${[reported, fmtWhen(ticket.reportedAt)].filter(Boolean).join(', ')}`,
		target ? `*To be done:* ${target}` : '',
		`*Assigned by:* ${assignedBy}`,
		`Open it: ${ticketLink(ticket.ticketNo)}`,
	].filter(Boolean).join('\n');
}

/**
 * The one-to-one message to the engineer whose ticket someone else closed or
 * cancelled, so they do not go on working on it. kind: 'closed' | 'cancelled'.
 */
export function stoppedMessage({ ticket, departmentName, plantName, kind, by, note = '' }) {
	const where = whereOf({ departmentName, plantName });
	const closed = kind === 'closed';
	return [
		`${closed ? '✅ *Your ticket was closed*' : '❌ *Your ticket was cancelled*'} · ${ticket.ticketNo}`,
		`${ticket.machineName} (${ticket.assetId}${where ? `, ${where}` : ''})`,
		`${typeLine(ticket.type)}: ${ticket.problem}`,
		`*${closed ? 'Closed' : 'Cancelled'} by:* ${by}`,
		note ? `*${closed ? 'Work done' : 'Reason'}:* ${note}` : '',
		'No more work is needed on it.',
	].filter(Boolean).join('\n');
}

// ── photos ──────────────────────────────────────────────────────────────

/** The phone always sends a JPEG; check the bytes, not the declared type. */
export function isJpeg(buffer) {
	return Boolean(buffer) && buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

/** Stores a report photo in the private bucket; returns its key. */
export async function storeTicketPhoto(buffer, plant) {
	const { ApiError } = await import('../errors.js');
	if (!isJpeg(buffer)) throw new ApiError(400, 'BAD_PHOTO', 'The photo must be a JPEG picture.');
	if (buffer.length > PHOTO_MAX_BYTES) throw new ApiError(413, 'PHOTO_TOO_LARGE', 'The photo is too large (6 MB at most).');
	const { uploadBuffer } = await import('../../lib/r2-storage.js');
	const { key } = await uploadBuffer({ folder: `${PHOTO_FOLDER}/${plant}`, buffer, contentType: 'image/jpeg' });
	return key;
}

/** A short-lived link to a stored photo. */
export async function photoUrl(key, expiresIn = 3600) {
	const { viewUrl } = await import('../../lib/r2-storage.js');
	return viewUrl(key, expiresIn);
}

// ── sending ─────────────────────────────────────────────────────────────

async function maytapiSettings() {
	const { config } = await import('../../whatsapp-monitor/config.js');
	const m = config.maytapi || {};
	return Boolean(m.token && m.productId && (waPhoneId() || m.phoneId));
}

/** Whether this server can send at all (Maytapi set up, sending not switched off). */
export async function canSend() {
	return waSendEnabled() && await maytapiSettings();
}

async function maytapiClient() {
	if (!waSendEnabled()) throw Object.assign(new Error('WhatsApp sending is switched off on this server (MAINT_WA_SEND=off).'), { skip: true });
	if (!await maytapiSettings()) throw new Error('WhatsApp sending is not set up on this server (Maytapi settings missing).');
	const { senderFor } = await import('../../whatsapp-monitor/maytapi/client.js');
	return senderFor(waPhoneId());
}

function refused(res) {
	return res && res.success === false ? new Error(String(res.message || 'Maytapi did not send the message.')) : null;
}

/** Sends one outbox row. Never throws; returns { sent, error }. */
export async function deliver(id) {
	await ready();
	const now = new Date();
	const row = await WaOutbox.findOneAndUpdate(
		{ _id: id, $or: [{ state: 'pending' }, { state: 'sending', lastTryAt: { $lt: new Date(now - STUCK_MS) } }] },
		{ $set: { state: 'sending', lastTryAt: now }, $inc: { tries: 1 } },
		{ new: true },
	);
	if (!row) return { sent: false, error: 'already being sent' };
	try {
		const maytapi = await maytapiClient();
		let res = null;
		let note = '';
		if (row.mediaKey) {
			try {
				res = await maytapi.sendMedia(row.to, await photoUrl(row.mediaKey), row.text);
				const err = refused(res);
				if (err) throw err;
			} catch (err) {
				// The words matter more than the picture: send them on their own.
				note = `photo not sent: ${err?.message || err}`;
				res = await maytapi.sendMessage(row.to, `${row.text}\n_(The photo is on the ticket in the maintenance app.)_`);
			}
		} else {
			res = await maytapi.sendMessage(row.to, row.text);
		}
		const err = refused(res);
		if (err) throw err;
		await WaOutbox.updateOne({ _id: row._id }, { $set: { state: 'sent', sentAt: new Date(), lastError: note } });
		return { sent: true };
	} catch (err) {
		const message = String(err?.message || err).replace(/ on \S+$/, '').slice(0, 300);
		const giveUp = err?.skip || row.tries >= MAX_TRIES || now - row.createdAt > RETRY_FOR_MS;
		const state = err?.skip ? 'skipped' : giveUp ? 'failed' : 'pending';
		await WaOutbox.updateOne({ _id: row._id }, { $set: { state, lastError: message } });
		if (!err?.skip) console.error(`[maintenance] WhatsApp ${row.kind} for ${row.ticketNo} not sent (try ${row.tries}${giveUp ? ', giving up' : ''}):`, message);
		return { sent: false, error: message, state };
	}
}

/**
 * Queues a message and tries it straight away, waiting at most `waitMs` so the
 * person on the screen is not kept waiting on a slow Maytapi. Returns 'sent',
 * 'pending' (the background job carries on with it) or 'skipped' (sending is
 * off here). `kind` is report | stopped | assigned | closed |
 * closed-dm | cancelled-dm.
 */
export async function send({ ticketNo, kind, to, toName = '', text, mediaKey = '' }, { waitMs = 15000 } = {}) {
	await ready();
	const row = await WaOutbox.create({ ticketNo, kind, to, toName, text, mediaKey });
	const attempt = deliver(row._id);
	const timeout = new Promise((resolve) => { setTimeout(() => resolve({ sent: false }), waitMs).unref?.(); });
	const r = await Promise.race([attempt, timeout]);
	return r.sent ? 'sent' : r.state === 'skipped' ? 'skipped' : 'pending';
}

/** The background job's part: try again what has not gone out yet. */
export async function retryOutbox() {
	await ready();
	const now = Date.now();
	await WaOutbox.updateMany(
		{ state: { $in: ['pending', 'sending'] }, createdAt: { $lt: new Date(now - RETRY_FOR_MS) } },
		{ $set: { state: 'failed', lastError: 'Not sent within 6 hours.' } },
	);
	const due = await WaOutbox.find({
		$or: [
			{ state: 'pending', $or: [{ lastTryAt: null }, { lastTryAt: { $lt: new Date(now - 60 * 1000) } }] },
			{ state: 'sending', lastTryAt: { $lt: new Date(now - STUCK_MS) } },
		],
	}, { _id: 1 }).sort({ createdAt: 1 }).limit(10).lean();
	let sent = 0;
	for (const { _id } of due) {
		if ((await deliver(_id)).sent) sent += 1;
	}
	return { tried: due.length, sent };
}

/** What happened to a ticket's WhatsApp messages, for the ticket screen. */
export async function postsFor(ticketNo) {
	await ready();
	const rows = await WaOutbox.find({ ticketNo }).sort({ createdAt: 1 }).lean();
	return rows.map((r) => ({ at: r.createdAt, kind: r.kind || 'report', toName: r.toName || '', state: r.state, sentAt: r.sentAt, error: r.lastError, tries: r.tries }));
}

/** For the tickets screen: is WhatsApp sending working? */
export async function whatsappStatus() {
	await ready();
	const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
	const [waiting, failed, last] = await Promise.all([
		WaOutbox.countDocuments({ state: { $in: ['pending', 'sending'] }, createdAt: { $lt: new Date(Date.now() - 3 * 60 * 1000) } }),
		WaOutbox.countDocuments({ state: 'failed', updatedAt: { $gte: since } }),
		WaOutbox.findOne({ state: 'sent' }, { sentAt: 1 }).sort({ sentAt: -1 }).lean(),
	]);
	return {
		enabled: await canSend(),
		phoneId: waPhoneId() || 'monitor',
		groups: [...waGroups()].map(([id, plant]) => ({ plant, id })),
		waiting,
		failed24h: failed,
		lastSentAt: last?.sentAt || null,
	};
}

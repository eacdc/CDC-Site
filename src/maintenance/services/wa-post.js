/**
 * Posting a report into the plant's WhatsApp maintenance group.
 *
 * When someone sends the QR report form, the ticket is saved first and the
 * message is then sent from the WhatsApp monitor's number through Maytapi.
 * Every message goes through mt_wa_outbox: it is written before the send, so
 * when Maytapi is down the ticket still stands and the background job tries
 * again (MAX_TRIES times, for up to RETRY_FOR_MS).
 *
 * Replies to the posted message (a photo, "done") come back through the
 * normal WhatsApp reading in wa-ingest.js, matched by the sent message's id.
 */

import { ready, Ticket, WaOutbox } from '../db.js';

const MAX_TRIES = 5;
const RETRY_FOR_MS = 6 * 60 * 60 * 1000;
/** A send still "sending" after this long was cut off (a restart); it may be tried again. */
const STUCK_MS = 5 * 60 * 1000;
const PHOTO_MAX_BYTES = 6 * 1024 * 1024;
const PHOTO_FOLDER = 'maintenance-tickets';

// ── message ids ─────────────────────────────────────────────────────────

/**
 * The part of a WhatsApp message id that stays the same however it is
 * written. A stored id reads "true_<chat>_<KEY>_<participant>", a quoted one
 * may start "false_", and Maytapi's send answer gives the bare KEY.
 */
export function msgKey(id) {
	const s = String(id || '');
	const parts = s.split('_');
	if (parts.length >= 3 && (parts[0] === 'true' || parts[0] === 'false')) return parts[2];
	return s;
}

/** Every form of the ids worth matching a reply against. */
export function msgIdForms(ids) {
	return [...new Set(ids.filter(Boolean).flatMap((id) => [String(id), msgKey(id)]).filter(Boolean))];
}

/** The sent message's id, wherever this Maytapi version puts it. */
export function sentMsgId(res) {
	const d = res?.data;
	const id = d?.msgId ?? d?.msg_id ?? d?.id ?? d?.[0]?.msgId ?? d?.[0]?.msg_id ?? res?.msgId ?? res?.message_id ?? '';
	return typeof id === 'string' ? id : '';
}

// ── the message ─────────────────────────────────────────────────────────

const HEADS = { Breakdown: '🔴 *BREAKDOWN*', Issue: '🟡 *ISSUE* (machine running)' };

function spacedMobile(m) {
	return /^\d{10}$/.test(m || '') ? `${m.slice(0, 5)} ${m.slice(5)}` : (m || '');
}

/** The group message for a report sent from the QR form. */
export function reportPost({ machine, departmentName = '', plantName = '', type, problem, reporter, ticketNo, merged }) {
	const where = [departmentName, plantName].filter(Boolean).join(', ');
	const who = [reporter?.name, spacedMobile(reporter?.phone)].filter(Boolean).join(' · ');
	return [
		`${HEADS[type] || HEADS.Issue} · ${machine.assetId}`,
		`${machine.name}${where ? ` (${where})` : ''}`,
		`*Problem:* ${problem}`,
		`*Reported by:* ${who}`,
		`*Ticket:* ${ticketNo}${merged ? ' (already open; this report is added to it)' : ''}`,
		'_Reply to this message to add a photo or an update._',
	].join('\n');
}

/** Pulls the ticket number back out of a message this module posted. */
export function ticketNoInPost(text) {
	return /\*Ticket:\*\s*(TK-(?:PAN|AHM)-\d{4,6})\b/.exec(text || '')?.[1] || '';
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

async function maytapiClient() {
	const [{ maytapi }, { config }] = await Promise.all([
		import('../../whatsapp-monitor/maytapi/client.js'),
		import('../../whatsapp-monitor/config.js'),
	]);
	const m = config.maytapi || {};
	if (!m.token || !m.productId || !m.phoneId) throw new Error('WhatsApp sending is not set up on this server (Maytapi settings missing).');
	return maytapi;
}

function failed(res) {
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
				res = await maytapi.sendMedia(row.groupId, await photoUrl(row.mediaKey), row.text);
				const err = failed(res);
				if (err) throw err;
			} catch (err) {
				// The words matter more than the picture: send them on their own.
				note = `photo not sent: ${err?.message || err}`;
				res = await maytapi.sendMessage(row.groupId, `${row.text}\n_(The photo is on the ticket in the maintenance app.)_`);
			}
		} else {
			res = await maytapi.sendMessage(row.groupId, row.text);
		}
		const err = failed(res);
		if (err) throw err;
		const msgId = sentMsgId(res);
		await WaOutbox.updateOne({ _id: row._id }, { $set: { state: 'sent', sentAt: new Date(), msgId, lastError: note } });
		if (msgId) await Ticket.updateOne({ ticketNo: row.ticketNo }, { $addToSet: { waMsgIds: { $each: msgIdForms([msgId]) } } });
		return { sent: true };
	} catch (err) {
		const message = String(err?.message || err).replace(/ on \S+$/, '').slice(0, 300);
		const giveUp = row.tries >= MAX_TRIES || now - row.createdAt > RETRY_FOR_MS;
		await WaOutbox.updateOne({ _id: row._id }, { $set: { state: giveUp ? 'failed' : 'pending', lastError: message } });
		console.error(`[maintenance] WhatsApp post for ${row.ticketNo} not sent (try ${row.tries}${giveUp ? ', giving up' : ''}):`, message);
		return { sent: false, error: message };
	}
}

/**
 * Queues a post and tries it straight away, waiting at most `waitMs` so the
 * phone that sent the form is not kept waiting on a slow Maytapi. Returns
 * 'sent' or 'pending' (the background job carries on with it).
 */
export async function post({ ticketNo, groupId, text, mediaKey = '' }, { waitMs = 15000 } = {}) {
	await ready();
	const row = await WaOutbox.create({ ticketNo, groupId, text, mediaKey });
	const attempt = deliver(row._id);
	const timeout = new Promise((resolve) => { setTimeout(() => resolve({ sent: false }), waitMs).unref?.(); });
	const r = await Promise.race([attempt, timeout]);
	return r.sent ? 'sent' : 'pending';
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

/** What happened to a ticket's group posts, for the ticket screen. */
export async function postsFor(ticketNo) {
	await ready();
	const rows = await WaOutbox.find({ ticketNo }).sort({ createdAt: 1 }).lean();
	return rows.map((r) => ({ at: r.createdAt, state: r.state, sentAt: r.sentAt, error: r.lastError, tries: r.tries }));
}

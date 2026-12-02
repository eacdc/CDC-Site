/**
 * Turns messages in the maintenance WhatsApp group(s) into tickets.
 *
 * The WhatsApp monitor (src/whatsapp-monitor) already reads the groups
 * through Maytapi and stores every message in its own database. This reads
 * those stored messages; it never calls WhatsApp to send anything, and it
 * never writes to the monitor's database.
 *
 *   - A message carrying the QR report's first line ("🔴 BREAKDOWN ·
 *     PAN-PRT-001") opens a ticket, or is added to the machine's open one.
 *   - A reply to a ticket's message (a photo, a voice note, "done") is added
 *     to that ticket.
 *   - A report this module posted itself (from the QR form) is linked to its
 *     ticket, so replies to it land there even if Maytapi did not say which
 *     message id it sent.
 *   - Everything else is left alone; the monitor's own alerts still cover it.
 *
 * Each message is looked at once (mt_wa_seen), so reading the same window
 * again, or two servers reading at once, cannot open a ticket twice.
 *
 * pollMaintenanceGroups() additionally fetches just these groups every minute
 * (the monitor fetches every group every five), using the monitor's own
 * pollGroup so the messages land in the same place either way.
 */

import { ready, Machine, Ticket, User, WaSeen, Counter } from '../db.js';
import { waGroups } from '../config.js';
import { parseReport, jidToMobile, openOrMerge, addReply } from './tickets.js';
import { msgIdForms, ticketNoInPost } from './wa-post.js';

const CURSOR_ID = 'wa-ingest-cursor';
/** Re-read this far behind the cursor: messages from two servers can land out of order. */
const OVERLAP_MS = 15 * 60 * 1000;
const BATCH = 2000;

/**
 * What a stored message is to the module, without touching a database:
 * a report, a possible reply (with the message ids it points at), or nothing.
 */
export function planMessage(msg) {
	if (!msg) return { kind: 'ignore' };
	if (msg.fromMe) {
		const ticketNo = ticketNoInPost(msg.text);
		return ticketNo ? { kind: 'own-post', ticketNo } : { kind: 'ignore' };
	}
	const report = parseReport(msg.text || '');
	if (report) return { kind: 'report', report };
	const refs = [msg.quotedMsgId, msg.threadRootId].filter((id) => id && id !== msg.msgId);
	if (refs.length) return { kind: 'reply', refs: [...new Set(refs)] };
	return { kind: 'ignore' };
}

/** The text worth keeping: a voice note's transcript once the monitor has one. */
function messageText(msg) {
	return (msg.transcript || msg.text || '').trim();
}

async function reporterFor(msg) {
	const mobile = jidToMobile(msg.senderId);
	const user = mobile ? await User.findOne({ mobile }, { name: 1 }).lean() : null;
	return {
		id: user ? String(user._id) : '',
		name: user?.name || msg.senderName || (mobile ? `+91 ${mobile}` : 'Someone in WhatsApp'),
		phone: mobile || '',
	};
}

async function handle(msg) {
	const plan = planMessage(msg);
	if (plan.kind === 'ignore') return 'ignored';
	if (plan.kind === 'own-post') {
		const r = await Ticket.updateOne({ ticketNo: plan.ticketNo }, { $addToSet: { waMsgIds: { $each: msgIdForms([msg.msgId]) } } });
		return r.matchedCount ? 'linked' : 'ignored';
	}
	const at = msg.ts ? new Date(msg.ts) : new Date();

	if (plan.kind === 'report') {
		const { assetId, type, problem } = plan.report;
		const machine = await Machine.findOne({ assetId }).lean();
		if (!machine || machine.retired) return 'unknown machine';
		const reporter = await reporterFor(msg);
		const { merged } = await openOrMerge({
			machine, type, problem, source: 'whatsapp', reporter, reportedAt: at,
			msgId: msg.msgId, groupId: msg.groupId,
			mediaUrl: msg.mediaUrl || '', mediaType: msg.type && msg.type !== 'text' ? msg.type : '',
			by: { id: reporter.id || 'whatsapp', name: `${reporter.name} (WhatsApp)` },
		});
		return merged ? 'merged' : 'opened';
	}

	const ticket = await Ticket.findOne({ waMsgIds: { $in: msgIdForms(plan.refs) } }).sort({ reportedAt: -1 });
	if (!ticket) return 'ignored';
	await addReply(ticket, {
		reporter: await reporterFor(msg), at, text: messageText(msg), msgId: msg.msgId,
		mediaUrl: msg.mediaUrl || '', mediaType: msg.type && msg.type !== 'text' ? msg.type : '',
	});
	return 'reply';
}

/**
 * Runs stored messages through the rules, oldest first, skipping any already
 * seen. `groupPlant` limits it to the maintenance groups.
 */
export async function ingestMessages(msgs, { groupPlant = waGroups() } = {}) {
	await ready();
	const out = { looked: 0, opened: 0, merged: 0, reply: 0, linked: 0, ignored: 0, 'unknown machine': 0, errors: 0 };
	const mine = msgs.filter((m) => m?.msgId && groupPlant.has(m.groupId));
	if (!mine.length) return out;
	const seen = new Set((await WaSeen.find({ _id: { $in: mine.map((m) => m.msgId) } }, { _id: 1 }).lean()).map((s) => s._id));
	const fresh = mine.filter((m) => !seen.has(m.msgId)).sort((a, b) => new Date(a.ts) - new Date(b.ts));

	for (const msg of fresh) {
		// Claim it first: a second server reading the same window skips it.
		try {
			await WaSeen.create({ _id: msg.msgId });
		} catch (err) {
			if (err?.code === 11000) continue;
			throw err;
		}
		out.looked += 1;
		let result;
		try {
			result = await handle(msg);
		} catch (err) {
			result = 'errors';
			console.error('[maintenance] WhatsApp message not turned into a ticket:', msg.msgId, err?.message || err);
		}
		out[result] = (out[result] || 0) + 1;
		await WaSeen.updateOne({ _id: msg.msgId }, { $set: { result } });
	}
	return out;
}

/** Reads what the monitor has stored since last time and ingests it. */
export async function ingestFromWhatsappDb() {
	const groupPlant = waGroups();
	if (!groupPlant.size) return null;
	await ready();
	const wa = await import('../../whatsapp-monitor/db.js');
	await wa.connect();
	const cursor = await Counter.findById(CURSOR_ID).lean();
	const since = new Date(cursor ? cursor.seq - OVERLAP_MS : Date.now() - 60 * 60 * 1000);
	const msgs = await wa.messages()
		.find({ groupId: { $in: [...groupPlant.keys()] }, receivedAt: { $gte: since } })
		.sort({ receivedAt: 1 })
		.limit(BATCH)
		.toArray();
	const result = await ingestMessages(msgs, { groupPlant });
	const newest = msgs.reduce((m, x) => Math.max(m, new Date(x.receivedAt).getTime() || 0), cursor?.seq || 0);
	if (newest > (cursor?.seq || 0)) await Counter.updateOne({ _id: CURSOR_ID }, { $set: { seq: newest } }, { upsert: true });
	else if (!cursor) await Counter.updateOne({ _id: CURSOR_ID }, { $set: { seq: Date.now() } }, { upsert: true });
	return result;
}

let pausedUntil = 0;
const warned = new Set();

/**
 * Fetches only the maintenance groups from WhatsApp, between the monitor's
 * five-minute rounds. When Maytapi fails it backs off for five minutes rather
 * than adding a failing call every minute.
 */
export async function pollMaintenanceGroups() {
	if (Date.now() < pausedUntil) return { paused: true };
	const [{ groups }, { pollGroup }] = await Promise.all([
		import('../../whatsapp-monitor/db.js'),
		import('../../whatsapp-monitor/poller/poll.js'),
	]);
	let ingested = 0;
	for (const id of waGroups().keys()) {
		const group = await groups().findOne({ _id: id });
		if (!group) {
			if (!warned.has(id)) console.warn(`[maintenance] WhatsApp group ${id} is not known to the WhatsApp monitor; add it there first.`);
			warned.add(id);
			continue;
		}
		const r = await pollGroup(group);
		ingested += r.ingested || 0;
		if (r.error) pausedUntil = Date.now() + 5 * 60 * 1000;
	}
	return { ingested };
}

/**
 * How the WhatsApp link is doing, for the tickets screen: when each group was
 * last read, whether it worked, and the newest message seen.
 */
export async function whatsappHealth() {
	const groupPlant = waGroups();
	const { config } = await import('../../whatsapp-monitor/config.js');
	const out = { enabled: config.enabled, groups: [], lastIngestAt: null };
	await ready();
	const cursor = await Counter.findById(CURSOR_ID).lean();
	out.lastIngestAt = cursor ? new Date(cursor.seq) : null;
	if (!groupPlant.size) return out;
	try {
		const wa = await import('../../whatsapp-monitor/db.js');
		await wa.connect();
		const docs = await wa.groups().find({ _id: { $in: [...groupPlant.keys()] } }).toArray();
		const byId = new Map(docs.map((d) => [d._id, d]));
		for (const [id, plant] of groupPlant) {
			const g = byId.get(id);
			out.groups.push({
				plant,
				name: g?.name || id,
				known: Boolean(g),
				lastReadAt: g?.lastRunAt || null,
				ok: g ? g.lastRunStatus === 'ok' : false,
				// The monitor's error names Maytapi's internal path; the status is what matters here.
				error: g?.lastRunError ? String(g.lastRunError).replace(/ on .*$/, '') : '',
				lastMessageAt: g?.lastTs || null,
			});
		}
	} catch (err) {
		out.error = 'The WhatsApp monitor database is not reachable.';
	}
	return out;
}

/**
 * Chats: each person's own conversations, and asking a question in one.
 * Nobody else can open a chat; the super admin sees the questions, not the
 * answers, in the activity log.
 */

import { ready, Chat, Message, Activity, Daily } from './db.js';
import { ApiError } from './errors.js';
import { MAX_QUESTION_CHARS, MAX_CONTEXT_TOKENS, dailyLimit } from './config.js';
import { answer, contextFor, AnswerError } from './agent.js';

/** A chat is held this long at a time while its answer is written, renewed every BUSY_RENEW_MS. */
const BUSY_MS = 90 * 1000;
const BUSY_RENEW_MS = 30 * 1000;

const isId = (id) => /^[a-f\d]{24}$/i.test(String(id));
const isBusy = (c) => Boolean(c.busyUntil && c.busyUntil > new Date());
const notFound = () => new ApiError(404, 'UNKNOWN_CHAT', 'That chat was not found.');

const publicChat = (c) => ({ id: String(c._id), title: c.title, lastAt: c.lastAt });
const publicMessage = (m) => ({ id: String(m._id), from: m.from, text: m.text, steps: m.steps, status: m.status, note: m.note, at: m.at });

export async function listChats(user) {
	await ready();
	const rows = await Chat.find({ userId: user._id, deleted: false }).sort({ lastAt: -1 }).limit(100).lean();
	return { chats: rows.map(publicChat) };
}

export async function getChat(user, id) {
	await ready();
	const chat = isId(id) ? await Chat.findOne({ _id: id, userId: user._id, deleted: false }).lean() : null;
	if (!chat) throw notFound();
	const messages = await Message.find({ chatId: chat._id }, { turns: 0 }).sort({ seq: 1 }).lean();
	return { chat: { ...publicChat(chat), answering: isBusy(chat) }, messages: messages.map(publicMessage) };
}

/** Out of the person's list. The questions stay in the activity log. */
export async function deleteChat(user, id) {
	await ready();
	const r = isId(id) ? await Chat.updateOne({ _id: id, userId: user._id, deleted: false }, { $set: { deleted: true } }) : null;
	if (!r?.matchedCount) throw notFound();
	return { deleted: true };
}

const indiaDay = (at = new Date()) => at.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** Count this question against today's limit, or refuse it. Returns a function that gives it back. */
async function countQuestion(user) {
	const _id = `${user._id}:${indiaDay()}`;
	const limit = dailyLimit();
	const day = await Daily.findOneAndUpdate({ _id }, { $inc: { count: 1 }, $setOnInsert: { at: new Date() } }, { upsert: true, new: true });
	const giveBack = () => Daily.updateOne({ _id }, { $inc: { count: -1 } });
	if (day.count > limit) {
		await giveBack();
		throw new ApiError(429, 'DAILY_LIMIT', `You have asked ${limit} questions today, which is the daily limit. It starts again tomorrow.`);
	}
	return giveBack;
}

/** Take a chat for one question, making it first when there is no id. */
async function takeChat(user, chatId, text) {
	const busyUntil = new Date(Date.now() + BUSY_MS);
	if (!chatId) {
		const line = text.replace(/\s+/g, ' ');
		return Chat.create({ userId: user._id, title: line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line, busyUntil });
	}
	if (!isId(chatId)) throw notFound();
	const mine = { _id: chatId, userId: user._id, deleted: false };
	const chat = await Chat.findOneAndUpdate({ ...mine, $or: [{ busyUntil: null }, { busyUntil: { $lte: new Date() } }] }, { $set: { busyUntil } }, { new: true });
	if (chat) return chat;
	if (await Chat.exists(mine)) throw new ApiError(409, 'BUSY', 'Still answering your last question. Wait for it to finish.');
	throw notFound();
}

/** Earlier turns as Claude must get them back; reasoning from before `thinkingFrom` left out. */
export function historyFrom(messages, thinkingFrom) {
	return messages.flatMap((m) => {
		const turns = JSON.parse(m.turns);
		if (m.seq >= thinkingFrom) return turns;
		return turns.map((t) => (t.role === 'assistant'
			? { ...t, content: t.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking') }
			: t));
	});
}

/**
 * Check a question and take its chat. Everything that can be refused is
 * refused here, before the reply starts to stream; `run` then answers it.
 */
export async function prepareQuestion({ user, tokenVersion, chatId, text: raw }) {
	await ready();
	const text = String(raw ?? '').trim();
	if (!text) throw new ApiError(400, 'VALIDATION_FAILED', 'Type a question first.');
	if (text.length > MAX_QUESTION_CHARS) throw new ApiError(400, 'VALIDATION_FAILED', `That is too long: keep it under ${MAX_QUESTION_CHARS} characters.`);

	const chat = await takeChat(user, chatId, text);
	const release = () => Chat.updateOne({ _id: chat._id }, { $set: { busyUntil: null } });
	try {
		if (chat.contextTokens > MAX_CONTEXT_TOKENS) throw new ApiError(409, 'CHAT_TOO_LONG', 'This chat has become very long. Start a new one.');
		const giveBack = await countQuestion(user);
		const question = await addMessage(chat, { from: 'user', text });
		return {
			chat: publicChat(chat),
			question: publicMessage(question),
			run: (onEvent) => run({ user, tokenVersion, chat, text, giveBack, onEvent }).finally(release),
		};
	} catch (err) {
		// A chat made for a question that was refused would be left empty.
		if (chatId) await release();
		else await Chat.deleteOne({ _id: chat._id });
		throw err;
	}
}

async function addMessage(chat, fields) {
	const c = await Chat.findByIdAndUpdate(chat._id, { $inc: { seq: 1 }, $set: { lastAt: new Date() } }, { new: true });
	return Message.create({ chatId: chat._id, userId: chat.userId, seq: c.seq, ...fields });
}

/** Answer, keep it and log it. Returns the agent's message; an answer that failed is one too. */
async function run({ user, tokenVersion, chat, text, giveBack, onEvent }) {
	const started = Date.now();
	const hold = setInterval(() => {
		Chat.updateOne({ _id: chat._id }, { $set: { busyUntil: new Date(Date.now() + BUSY_MS) } }).catch(() => {});
	}, BUSY_RENEW_MS);
	const log = { kind: 'question', user: { id: String(user._id), name: user.name }, chatId: String(chat._id), text };
	try {
		const context = contextFor(user);
		const state = contextState(chat, context);
		const earlier = await Message.find({ chatId: chat._id, seq: { $gte: state.contextFrom }, from: 'agent', status: 'done' }).sort({ seq: 1 }).lean();
		const r = await answer({
			user, tokenVersion, context, history: historyFrom(earlier, state.thinkingFrom), question: text, onEvent,
		});
		const message = await addMessage(chat, {
			from: 'agent', text: r.text, steps: labels(r.actions), turns: JSON.stringify(r.turns),
			note: [state.restarted ? 'Your access has changed, so I started afresh and no longer use the earlier messages.' : '', r.note].filter(Boolean).join(' '),
		});
		await Chat.updateOne({ _id: chat._id }, {
			$set: {
				accessKey: context.accessKey, contextKey: context.contextKey,
				contextFrom: state.contextFrom, thinkingFrom: state.thinkingFrom, contextTokens: r.usage.contextTokens,
			},
		});
		await record({ ...log, ...usageFields(r.usage), actions: r.actions, ms: Date.now() - started });
		return publicMessage(message);
	} catch (err) {
		const known = err instanceof AnswerError;
		console.error('[agent] no answer:', known ? err.cause || err.message : err);
		const message = await addMessage(chat, { from: 'agent', status: 'failed', text: known ? err.message : 'Something went wrong. Try again.', steps: labels(err.actions) });
		await giveBack();
		const why = known && err.cause ? `${err.message} (${err.cause.message})` : err.message;
		await record({ ...log, ...usageFields(err.usage), actions: err.actions || [], ok: false, error: String(why).slice(0, 500), ms: Date.now() - started });
		return publicMessage(message);
	} finally {
		clearInterval(hold);
	}
}

/**
 * Which earlier messages go to Claude. After a change of access none do:
 * they may hold figures the person can no longer see. After a change of only
 * the prompt or actions (a new version of this code) they all do, without the
 * reasoning that was tied to the old one.
 */
export function contextState(chat, context) {
	const next = (chat.seq || 0) + 1;
	const keep = { contextFrom: chat.contextFrom || 0, thinkingFrom: chat.thinkingFrom || 0, restarted: false };
	if (!chat.contextKey || chat.contextKey === context.contextKey) return keep;
	if (chat.accessKey !== context.accessKey) return { contextFrom: next, thinkingFrom: next, restarted: true };
	return { ...keep, thinkingFrom: next };
}

const labels = (actions) => [...new Set((actions || []).map((a) => a.label))];
const usageFields = (u) => (u ? { model: u.model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: u.costUsd } : {});

/** The answer is already given by now: a log that cannot be written must not take it back. */
async function record(row) {
	try {
		await Activity.create(row);
	} catch (err) {
		console.error('[agent] could not write the activity log:', err);
	}
}

/**
 * CDC AI Agent API. Mounted at `/api/agent` by src/server.js; paths below are
 * relative to that.
 *
 *   POST   /auth/login            { mobile, pin } → { token, expiresAt, user, access }
 *   GET    /session               who is signed in and what they may use
 *   POST   /me/pin                { currentPin, newPin } → a fresh token (other devices are signed out)
 *
 * Until a person has changed the PIN they were given, only the three above work.
 *
 *   GET    /chats                 own chats, newest first
 *   GET    /chats/:id             one chat with its messages
 *   DELETE /chats/:id             take it off the list
 *   POST   /ask                   { chatId?, text } → the answer as server-sent events:
 *                                   start { chat, question }   the chat is new when chatId was left out
 *                                   step { label }             an action was used
 *                                   text { text }              more of the answer
 *                                   retry {}                   forget the text since the last step; it is coming again
 *                                   done { message }           the whole answer, or why there is none (status "failed")
 *                                 A question that cannot be asked gets an ordinary JSON error instead.
 *
 * Super admin only:
 *   GET    /setup                 roles, plants and tools to choose from
 *   GET    /users · POST /users · PUT /users/:id     (a `pin` in PUT resets it)
 *   GET    /activity?userId&kind&days&before         the log, 50 at a time, with totals
 */

import express from 'express';
import { errorHandler } from './errors.js';
import { login, authenticate, requireOwnPin, requireSuper, sessionOf } from './auth.js';
import { listUsers, createUser, updateUser, changeOwnPin } from './users.js';
import { listChats, getChat, deleteChat, prepareQuestion } from './chats.js';
import { listActivity, KINDS } from './activity.js';
import { changeActionsOf, isConnected } from './actions.js';
import { ROLES, PLANTS, TOOLS, PIN_LENGTH, dailyLimit } from './config.js';

const router = express.Router();

/** Render closes a connection that stays silent; a comment line keeps it open. */
const KEEP_ALIVE_MS = 15000;

router.use((req, res, next) => {
	res.setHeader('Cache-Control', 'no-store');
	next();
});

router.post('/auth/login', async (req, res) => res.json(await login(req.body || {})));

router.use(authenticate);
router.get('/session', (req, res) => res.json(sessionOf(req.ag.user)));
router.post('/me/pin', async (req, res) => res.json(await changeOwnPin(req.ag.actor, req.body || {})));

router.use(requireOwnPin);
router.get('/chats', async (req, res) => res.json(await listChats(req.ag.user)));
router.get('/chats/:id', async (req, res) => res.json(await getChat(req.ag.user, req.params.id)));
router.delete('/chats/:id', async (req, res) => res.json(await deleteChat(req.ag.user, req.params.id)));

router.post('/ask', async (req, res) => {
	const { user, tokenVersion } = req.ag;
	const job = await prepareQuestion({ user, tokenVersion, chatId: req.body?.chatId, text: req.body?.text });
	res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
	// A phone that loses its signal does not stop the answer: it is kept, and is there when the chat is opened again.
	const write = (s) => { if (!res.writableEnded && !res.destroyed) res.write(s); };
	const send = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	const alive = setInterval(() => write(': \n\n'), KEEP_ALIVE_MS);
	try {
		send('start', { chat: job.chat, question: job.question });
		send('done', { message: await job.run(send) });
	} catch (err) {
		console.error('[agent] answer could not be kept:', err);
		send('done', { message: { from: 'agent', status: 'failed', text: 'Something went wrong. Try again.', steps: [], note: '', at: new Date() } });
	} finally {
		clearInterval(alive);
		res.end();
	}
});

router.use(requireSuper);
router.get('/setup', (req, res) => res.json({
	roles: Object.entries(ROLES).map(([code, r]) => ({ code, ...r })),
	plants: Object.values(PLANTS),
	tools: TOOLS.map((t) => ({
		id: t.id, group: t.group, name: t.name, about: t.about, connected: isConnected(t.id),
		changes: changeActionsOf(t.id).map((a) => ({ name: a.name, label: a.label })),
	})),
	kinds: Object.entries(KINDS).map(([code, label]) => ({ code, label })),
	pinLength: PIN_LENGTH,
	dailyLimit: dailyLimit(),
}));
router.get('/users', async (req, res) => res.json(await listUsers()));
router.post('/users', async (req, res) => res.status(201).json(await createUser(req.ag.actor, req.body)));
router.put('/users/:id', async (req, res) => res.json(await updateUser(req.ag.actor, req.params.id, req.body)));
router.get('/activity', async (req, res) => res.json(await listActivity(req.query)));

router.use((req, res) => res.status(404).json({ error: 'No such address.', code: 'NOT_FOUND' }));
router.use(errorHandler);

export default router;

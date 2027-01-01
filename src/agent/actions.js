/**
 * Everything the agent can do. Claude is given only the actions the signed-in
 * person may use, and can do nothing that is not in this list: it never writes
 * a database query of its own.
 *
 * To connect a tool, add an action:
 *
 *   {
 *     name: 'pending_pos',            what Claude calls; never changes once ticked on users
 *     label: 'Checked pending POs',   shown under the answer and in the log
 *     tool: 'pending-po',             config.js TOOLS id; null = everyone
 *     kind: 'view' | 'change',
 *     needsPrices: true,              only for people who may see prices
 *     description: '…',               when to use it, for Claude
 *     input: z.strictObject({ plant: z.enum(PLANT_CODES), … }),
 *     run: async (input, { user, access }) => data
 *   }
 *
 * An action that takes a plant must name that field `plant`: it is checked
 * against the person's plants here. Results with amounts must leave them out
 * when access.seePrices is false.
 */

import { z } from 'zod';
import { toolById } from './config.js';
import { ready } from './db.js';
import { currentUser } from './auth.js';
import { accessOf, mayUse } from './access.js';

/** Longest result handed to Claude. Past this an action should be asked for less. */
const MAX_RESULT_CHARS = 60000;

const ACTIONS = [
	{
		name: 'list_my_tools',
		label: 'Looked up your tools',
		tool: null,
		kind: 'view',
		description: 'The CDC tools this person has access to: what each is for, their access level, its link, and whether you can read its data in this chat. Your instructions already list the same thing, so answer from there; use this only if that list seems out of date.',
		input: z.strictObject({}),
		run: async (_input, { access }) => ({
			tools: [...access.tools].map(([id, { level }]) => {
				const t = toolById(id);
				return {
					name: t.name, for: t.about, access: level === 'change' ? 'view and change' : 'view',
					...(t.url ? { link: t.url } : {}),
					readableInThisChat: ACTIONS.some((a) => a.tool === id && mayUse(access, a)),
				};
			}),
		}),
	},
];

/** For tests: add actions, and get back a function that takes them away again. */
export function addActionsForTests(...actions) {
	ACTIONS.push(...actions);
	return () => actions.forEach((a) => ACTIONS.splice(ACTIONS.indexOf(a), 1));
}

/** The changes a tool has, to tick for a "user". None are built yet. */
export const changeActionsOf = (toolId) => ACTIONS.filter((a) => a.tool === toolId && a.kind === 'change');
export const isConnected = (toolId) => ACTIONS.some((a) => a.tool === toolId);

/** The actions offered to Claude for this access, in a fixed order so the prompt cache holds. */
export function actionsFor(access) {
	return ACTIONS.filter((a) => a.kind === 'view' && mayUse(access, a)).sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** As Claude takes them. */
export function toolDefinition(action) {
	const { $schema, ...schema } = z.toJSONSchema(action.input);
	return { name: action.name, description: action.description, input_schema: schema, eager_input_streaming: true };
}

/** The person may no longer use the agent at all: stop answering. */
export class SignedOutError extends Error {}

/**
 * Run one action Claude asked for. The person is loaded again and their
 * access checked again here, so a change made while an answer is being written
 * counts from the next step. Never throws for a refused or failed action: the
 * reason goes back to Claude, which tells the person.
 */
export async function runAction({ userId, tokenVersion, name, input }) {
	const started = Date.now();
	const action = ACTIONS.find((a) => a.name === name);
	const log = {
		name, label: action?.label || name, tool: action?.tool || '', kind: action?.kind || '',
		input: JSON.stringify(input ?? null).slice(0, 500),
	};
	const end = (ok, content, error = '') => ({ ok, content, log: { ...log, ok, error, ms: Date.now() - started } });
	const refuse = (why) => end(false, why, why);

	await ready();
	const user = await currentUser(userId, tokenVersion);
	if (!user) throw new SignedOutError('This person may no longer use the agent.');
	const access = accessOf(user);

	// An unknown action and one they lack read the same, so the reply does not reveal what exists.
	if (!action || !mayUse(access, action)) return refuse('This person does not have access to that.');
	// Changes need the Confirm step, which comes with the first change action.
	if (action.kind !== 'view') return refuse('Changes cannot be made from this chat yet.');

	// Inputs are streamed unchecked (eager_input_streaming), so they are checked here.
	const parsed = action.input.safeParse(input);
	if (!parsed.success) {
		return refuse(`The input is not valid: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);
	}
	if (parsed.data.plant !== undefined && !access.plants.includes(parsed.data.plant)) {
		return refuse('This person does not have access to that plant.');
	}
	try {
		const content = JSON.stringify(await action.run(parsed.data, { user, access }) ?? null);
		if (content.length > MAX_RESULT_CHARS) return refuse('That is too much data to read at once. Ask for less: a narrower search, a shorter period or one plant.');
		return end(true, content);
	} catch (err) {
		console.error(`[agent] action ${name} failed:`, err);
		return end(false, 'That tool could not be read just now.', String(err?.message || err).slice(0, 300));
	}
}

/**
 * What a signed-in person may do. Worked out from their user record on every
 * request and again before every tool call, never from what the screen or the
 * model says.
 */

import { ROLES, TOOLS, PLANT_CODES, LEVELS, toolById } from './config.js';

const lower = (a, b) => (LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b);

/** { plants, seePrices, tools: Map(toolId → { level, changes }), anyChange } */
export function accessOf(user) {
	const role = ROLES[user.role];
	if (!role || user.active === false) return { plants: [], seePrices: false, tools: new Map(), anyChange: false };
	if (role.allTools) {
		return {
			plants: [...PLANT_CODES],
			seePrices: true,
			tools: new Map(TOOLS.map((t) => [t.id, { level: role.maxLevel, changes: [] }])),
			anyChange: true,
		};
	}
	const tools = new Map();
	for (const t of user.tools || []) {
		if (!toolById(t.tool) || !LEVELS.includes(t.level)) continue;
		tools.set(t.tool, { level: lower(t.level, role.maxLevel), changes: [...(t.changes || [])] });
	}
	return {
		plants: PLANT_CODES.filter((p) => (user.plants || []).includes(p)),
		seePrices: Boolean(user.seePrices),
		tools,
		anyChange: role.anyChange,
	};
}

/**
 * May this access use this action (actions.js)? An action with no tool is for
 * everyone. A change also needs the tool at "change" and, for the "user"
 * role, that change ticked.
 */
export function mayUse(access, action) {
	if (!action.tool) return action.kind === 'view';
	const t = access.tools.get(action.tool);
	if (!t) return false;
	if (action.needsPrices && !access.seePrices) return false;
	if (action.kind === 'view') return true;
	return t.level === 'change' && (access.anyChange || t.changes.includes(action.name));
}

/** The same access as plain data in a fixed order: for the screens, and to notice when it changes. */
export function accessSummary(access) {
	return {
		plants: access.plants,
		seePrices: access.seePrices,
		anyChange: access.anyChange,
		tools: TOOLS.filter((t) => access.tools.has(t.id)).map((t) => {
			const { level, changes } = access.tools.get(t.id);
			return { id: t.id, level, changes: [...changes].sort() };
		}),
	};
}

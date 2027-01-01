/** People and what they may use. Only the super admin gets here (routes.js). */

import { z } from 'zod';
import { ready, User, Activity } from './db.js';
import { ApiError } from './errors.js';
import { ROLES, ROLE_CODES, PLANT_CODES, TOOL_IDS, LEVELS, PIN_LENGTH, SUPER_ROLE, toolById, PLANTS } from './config.js';
import { normaliseMobile, isValidMobile, isValidPin, isEasyPin, hashPin, checkPin, publicUser, issueToken } from './auth.js';
import { changeActionsOf } from './actions.js';

const invalid = (message, field) => new ApiError(400, 'VALIDATION_FAILED', message, field ? { field } : {});

const fields = {
	name: z.string().trim().min(2, 'Enter the person\'s name.').max(80),
	mobile: z.string(),
	role: z.enum(ROLE_CODES),
	plants: z.array(z.enum(PLANT_CODES)),
	seePrices: z.boolean(),
	tools: z.array(z.object({
		tool: z.enum(TOOL_IDS),
		level: z.enum(LEVELS),
		changes: z.array(z.string()).default([]),
	})),
	pin: z.string(),
	active: z.boolean(),
};
const createBody = z.object({ ...fields, plants: fields.plants.default([]), seePrices: fields.seePrices.default(false), tools: fields.tools.default([]) }).omit({ active: true });
const updateBody = z.object(fields).partial();

function parse(schema, body) {
	const r = schema.safeParse(body ?? {});
	if (r.success) return r.data;
	const issue = r.error.issues[0];
	const field = String(issue.path[0] ?? '');
	throw invalid(issue.code === 'custom' || issue.code === 'too_small' ? issue.message : `Check the ${field || 'form'}.`, field);
}

function checkMobile(raw) {
	const m = normaliseMobile(raw);
	if (!isValidMobile(m)) throw invalid('Enter a 10-digit mobile number.', 'mobile');
	return m;
}

export function checkNewPin(pin) {
	if (!isValidPin(pin)) throw invalid(`The PIN must be ${PIN_LENGTH} digits.`, 'pin');
	if (isEasyPin(pin)) throw invalid('That PIN is too easy to guess. Avoid 111111 or 123456.', 'pin');
}

/** The record as it will be kept: levels the role cannot have are refused, not quietly lowered. */
function checkAccess({ role, plants, tools }) {
	const r = ROLES[role];
	if (r.allTools) return;
	if (!plants.length) throw invalid('Choose at least one plant.', 'plants');
	const seen = new Set();
	for (const t of tools) {
		const name = toolById(t.tool).name;
		if (seen.has(t.tool)) throw invalid(`${name} is listed twice.`, 'tools');
		seen.add(t.tool);
		if (LEVELS.indexOf(t.level) > LEVELS.indexOf(r.maxLevel)) throw invalid(`A ${r.label} can only view: change ${name} to View.`, 'tools');
		const known = changeActionsOf(t.tool).map((a) => a.name);
		if (t.changes.some((c) => !known.includes(c))) throw invalid(`${name} has no such change.`, 'tools');
	}
}

// ── what the log says ───────────────────────────────────────────────────

const show = {
	role: (v) => ROLES[v]?.label || v,
	plants: (v) => v.map((p) => PLANTS[p]?.name || p).join(', ') || 'none',
	seePrices: (v) => (v ? 'yes' : 'no'),
	active: (v) => (v ? 'active' : 'blocked'),
	tools: (v) => v.map((t) => `${toolById(t.tool)?.name || t.tool}: ${t.level}${t.changes?.length ? ` (${t.changes.join(', ')})` : ''}`).sort().join('; ') || 'none',
};
const shown = (field, v) => (show[field] ? show[field](v) : String(v ?? ''));
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

const actorOf = (u) => ({ id: String(u._id), name: u.name });

export async function listUsers() {
	await ready();
	const rows = await User.find().sort({ active: -1, name: 1 }).lean();
	return { users: rows.map(publicUser) };
}

export async function createUser(actor, input) {
	await ready();
	const body = parse(createBody, input);
	const mobile = checkMobile(body.mobile);
	checkNewPin(body.pin);
	checkAccess(body);
	if (await User.exists({ mobile })) throw new ApiError(409, 'DUPLICATE', 'A user with this mobile number already exists.', { field: 'mobile' });
	const u = await User.create({
		name: body.name, mobile, role: body.role, plants: body.plants, seePrices: body.seePrices, tools: body.tools,
		pinHash: await hashPin(body.pin), mustChangePin: true, createdBy: actor, updatedBy: actor,
	});
	await Activity.create({
		kind: 'user-added', user: actor, target: actorOf(u),
		changes: ['role', 'plants', 'seePrices', 'tools'].map((f) => ({ field: f, from: '', to: shown(f, plain(u[f])) })),
	});
	return publicUser(u);
}

export async function updateUser(actor, id, input) {
	await ready();
	const body = parse(updateBody, input);
	const u = /^[a-f\d]{24}$/i.test(id) ? await User.findById(id) : null;
	if (!u) throw new ApiError(404, 'UNKNOWN_USER', 'No such user.');
	// The signed-in super admin cannot lock themselves out, so there is always one left.
	if (String(u._id) === actor.id && (body.active === false || (body.role && body.role !== u.role))) {
		throw new ApiError(400, 'NOT_ALLOWED', 'You cannot change your own role or block yourself.');
	}
	if (body.mobile !== undefined) {
		body.mobile = checkMobile(body.mobile);
		if (body.mobile !== u.mobile && await User.exists({ mobile: body.mobile })) {
			throw new ApiError(409, 'DUPLICATE', 'A user with this mobile number already exists.', { field: 'mobile' });
		}
	}
	const changes = [];
	for (const f of ['name', 'mobile', 'role', 'plants', 'seePrices', 'tools', 'active']) {
		if (body[f] === undefined) continue;
		const from = shown(f, plain(u[f]));
		const to = shown(f, body[f]);
		if (from === to) continue;
		changes.push({ field: f, from, to });
		u[f] = body[f];
	}
	if (changes.some((c) => ['role', 'plants', 'tools'].includes(c.field))) {
		checkAccess({ role: u.role, plants: plain(u.plants), tools: plain(u.tools) });
	}
	if (body.pin !== undefined) {
		if (String(u._id) === actor.id) throw new ApiError(400, 'NOT_ALLOWED', 'Change your own PIN under My account.');
		checkNewPin(body.pin);
		u.pinHash = await hashPin(body.pin);
		u.mustChangePin = true;
		u.failedTries = 0;
		u.lockedUntil = null;
		changes.push({ field: 'pin', from: '', to: 'reset' });
	}
	if (!changes.length) return publicUser(u);
	// A reset PIN, a new number or a block signs the person out everywhere.
	if (changes.some((c) => ['pin', 'mobile', 'active'].includes(c.field))) u.tokenVersion = (u.tokenVersion || 0) + 1;
	u.updatedBy = actor;
	await u.save();
	await Activity.create({ kind: 'user-changed', user: actor, target: actorOf(u), changes });
	return publicUser(u);
}

export async function changeOwnPin(actor, { currentPin, newPin } = {}) {
	await ready();
	const user = await checkPin({ _id: actor.id }, String(currentPin ?? ''), new ApiError(400, 'WRONG_PIN', 'Your current PIN is wrong.', { field: 'currentPin' }));
	checkNewPin(newPin);
	if (String(newPin) === String(currentPin)) throw invalid('Choose a PIN different from the current one.', 'pin');
	const u = await User.findByIdAndUpdate(
		user._id,
		{ $set: { pinHash: await hashPin(newPin), mustChangePin: false }, $inc: { tokenVersion: 1 } },
		{ new: true },
	).lean();
	await Activity.create({ kind: 'pin-changed', user: actor });
	// Other devices are signed out; this one gets a fresh token.
	return issueToken(u);
}

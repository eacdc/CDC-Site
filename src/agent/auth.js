/**
 * Sign-in for the CDC AI Agent: mobile number + 6-digit PIN.
 *
 *   POST /api/agent/auth/login      { mobile, pin }  → { token, user }
 *   Authorization: Bearer <token>   on every other request
 *
 * The super admin adds people and gives them a first PIN, which they must
 * change at their first sign-in. The token carries the user id and their
 * tokenVersion; every request reloads the user, so a role change or a
 * switch-off takes effect at once and a PIN change signs out other devices.
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { ready, User, Activity } from './db.js';
import { ApiError } from './errors.js';
import { ROLES, sessionDays, PIN_LENGTH, PIN_MAX_TRIES, PIN_LOCK_MINUTES, SUPER_ROLE } from './config.js';
import { accessOf, accessSummary } from './access.js';

const TOKEN_KIND = 'agent';

function secret() {
	const s = process.env.JWT_SECRET;
	if (!s) throw new ApiError(500, 'AUTH_NOT_CONFIGURED', 'The server has no JWT_SECRET set, so it cannot sign you in.');
	return s;
}

/** Ten digits; a leading +91, 91 or 0 is dropped. */
export function normaliseMobile(raw) {
	let d = String(raw ?? '').replace(/\D/g, '');
	if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
	if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
	return d;
}

export const isValidMobile = (m) => /^[6-9]\d{9}$/.test(m);
export const isValidPin = (p) => new RegExp(`^\\d{${PIN_LENGTH}}$`).test(String(p ?? ''));

/** 111111, 123456 and 654321 are the first ones anyone tries. */
export function isEasyPin(pin) {
	const p = String(pin);
	return /^(\d)\1+$/.test(p) || '01234567890'.includes(p) || '09876543210'.includes(p);
}

export const hashPin = (pin) => bcrypt.hash(String(pin), 10);
export const pinMatches = (pin, hash) => bcrypt.compare(String(pin), hash);

// Compared against when the number is unknown, so the reply takes as long as for a real one.
const NO_USER_HASH = bcrypt.hashSync('no such user', 10);

export function publicUser(u) {
	return {
		id: String(u._id),
		name: u.name,
		mobile: u.mobile,
		role: u.role,
		roleLabel: ROLES[u.role]?.label || u.role,
		plants: u.plants || [],
		seePrices: Boolean(u.seePrices),
		tools: (u.tools || []).map((t) => ({ tool: t.tool, level: t.level, changes: t.changes || [] })),
		active: u.active !== false,
		mustChangePin: Boolean(u.mustChangePin),
		lastLoginAt: u.lastLoginAt || null,
	};
}

/**
 * Count a try, check the PIN, and clear the count when it is right. The try is
 * counted before the PIN is looked at, so many guesses sent at once cannot all
 * slip in under the limit. Returns the user, or throws.
 */
export async function checkPin(filter, pin, wrong) {
	const now = new Date();
	const user = await User.findOneAndUpdate(
		{ ...filter, active: true, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
		{ $inc: { failedTries: 1 } },
		{ new: true },
	);
	if (!user) {
		const locked = await User.findOne({ ...filter, active: true }).lean();
		if (!locked) {
			await pinMatches(pin, NO_USER_HASH);
			throw wrong;
		}
		throw lockedError(locked.lockedUntil);
	}
	if (user.failedTries <= PIN_MAX_TRIES && await pinMatches(pin, user.pinHash)) {
		await User.updateOne({ _id: user._id }, { $set: { failedTries: 0, lockedUntil: null } });
		return user;
	}
	if (user.failedTries >= PIN_MAX_TRIES) {
		const until = new Date(Date.now() + PIN_LOCK_MINUTES * 60000);
		await User.updateOne({ _id: user._id }, { $set: { failedTries: 0, lockedUntil: until } });
		await Activity.create({ kind: 'sign-in-locked', user: { id: String(user._id), name: user.name }, ok: false, text: `${PIN_MAX_TRIES} wrong PINs in a row` });
		throw lockedError(until);
	}
	throw wrong;
}

function lockedError(until) {
	const mins = Math.max(1, Math.ceil((new Date(until || Date.now()).getTime() - Date.now()) / 60000));
	return new ApiError(423, 'LOCKED', `Too many wrong PINs. Try again in ${mins} minute${mins === 1 ? '' : 's'}, or ask the super admin to reset your PIN.`);
}

export async function login({ mobile, pin }) {
	await ready();
	const m = normaliseMobile(mobile);
	if (!isValidMobile(m) || !isValidPin(pin)) {
		throw new ApiError(400, 'VALIDATION_FAILED', `Enter your 10-digit mobile number and ${PIN_LENGTH}-digit PIN.`);
	}
	// Same answer for an unknown number and a wrong PIN.
	const user = await checkPin({ mobile: m }, pin, new ApiError(401, 'WRONG_PIN', 'Mobile number or PIN is wrong.'));
	await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
	await Activity.create({ kind: 'sign-in', user: { id: String(user._id), name: user.name } });
	return issueToken(user);
}

export function issueToken(user) {
	const expiresIn = Math.round(sessionDays() * 86400);
	const token = jwt.sign({ kind: TOKEN_KIND, uid: String(user._id), v: user.tokenVersion || 0 }, secret(), { expiresIn });
	return { token, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), ...sessionOf(user) };
}

/** What the screens need to know about who is signed in. */
export function sessionOf(user) {
	return { user: publicUser(user), access: accessSummary(accessOf(user)) };
}

/** The user as they are now, or null when they may no longer use the agent. */
export async function currentUser(id, tokenVersion) {
	const user = await User.findById(id).lean();
	return user && user.active !== false && (user.tokenVersion || 0) === tokenVersion ? user : null;
}

export async function authenticate(req, res, next) {
	try {
		const header = req.headers.authorization || '';
		const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
		if (!token) throw new ApiError(401, 'NOT_SIGNED_IN', 'Not signed in.');
		const expired = new ApiError(401, 'SESSION_EXPIRED', 'Your sign-in has expired. Sign in again.');
		const key = secret();
		let payload;
		try {
			payload = jwt.verify(token, key, { algorithms: ['HS256'] });
		} catch {
			throw expired;
		}
		if (payload?.kind !== TOKEN_KIND || !payload.uid) throw expired;
		await ready();
		const user = await currentUser(payload.uid, payload.v);
		if (!user) throw expired;
		req.ag = { user, tokenVersion: payload.v, actor: { id: String(user._id), name: user.name } };
		return next();
	} catch (err) {
		return next(err);
	}
}

/** After authenticate: a PIN someone else chose opens nothing but the change-PIN page. */
export function requireOwnPin(req, res, next) {
	if (req.ag.user.mustChangePin) return next(new ApiError(403, 'PIN_CHANGE_REQUIRED', 'Choose your own PIN first.'));
	return next();
}

export function requireSuper(req, res, next) {
	if (req.ag.user.role !== SUPER_ROLE) return next(new ApiError(403, 'NOT_ALLOWED', 'Only the super admin can do this.'));
	return next();
}

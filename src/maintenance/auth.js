/**
 * Sign-in for the Maintenance Module: mobile number + 4-digit PIN. A
 * view-only user signs in with their name + PIN instead.
 *
 * Operators and engineers mostly have no ERP login, so the module keeps its
 * own user list (Manu, 1 Dec 2026: "go with your defaults"). Admins and the
 * coordinator add users and set their first PIN; each user can change it.
 *
 *   POST /api/maintenance/auth/login   { mobile, pin }  → { token, user }
 *   Authorization: Bearer <token>      on every other request
 *
 * The token is a JWT signed with JWT_SECRET carrying the user id and the
 * user's tokenVersion. Each request reloads the user, so a role change or a
 * deactivation takes effect at once, and a PIN change (which bumps
 * tokenVersion) signs out every other device.
 *
 * Five wrong PINs in a row lock the account for 15 minutes.
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { ready, User } from './db.js';
import { ApiError } from './errors.js';
import { ROLES, PLANT_CODES, sessionDays, PIN_MAX_TRIES, PIN_LOCK_MINUTES, can, VIEW_ONLY_ROLE, nameLoginKey } from './config.js';

const TOKEN_KIND = 'maintenance';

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

export function isValidMobile(m) {
	return /^[6-9]\d{9}$/.test(m);
}

export function isValidPin(p) {
	return /^\d{4}$/.test(String(p ?? ''));
}

export async function hashPin(pin) {
	return bcrypt.hash(String(pin), 10);
}

/** Plants a user may see: every plant for coordinator, management, admin, purchase. */
export function visiblePlants(user) {
	return ROLES[user.role]?.allPlants ? [...PLANT_CODES] : (user.plants || []).filter((p) => PLANT_CODES.includes(p));
}

export function publicUser(u) {
	return {
		id: String(u._id),
		name: u.name,
		// A view-only user's mobile field holds their sign-in name, not a number.
		mobile: u.role === VIEW_ONLY_ROLE ? '' : u.mobile,
		role: u.role,
		roleLabel: ROLES[u.role]?.label || u.role,
		plants: u.plants || [],
		visiblePlants: visiblePlants(u),
		language: u.language || 'en',
		active: u.active !== false,
		lastLoginAt: u.lastLoginAt || null,
	};
}

export async function login({ mobile, pin }) {
	await ready();
	const m = normaliseMobile(mobile);
	// No mobile number but letters: a view-only user's name.
	const byName = !isValidMobile(m) && /[a-z]/i.test(String(mobile || ''));
	if ((!isValidMobile(m) && !byName) || !isValidPin(pin)) {
		throw new ApiError(400, 'VALIDATION_FAILED', 'Enter your 10-digit mobile number (or, for view-only access, your name) and 4-digit PIN.');
	}
	const user = byName ? await User.findOne({ mobile: nameLoginKey(mobile), role: VIEW_ONLY_ROLE }) : await User.findOne({ mobile: m });
	// Same answer for an unknown number or name and a wrong PIN.
	const wrong = new ApiError(401, 'WRONG_PIN', byName ? 'Name or PIN is wrong.' : 'Mobile number or PIN is wrong.');
	if (!user || user.active === false) throw wrong;
	if (user.lockedUntil && user.lockedUntil > new Date()) {
		const mins = Math.ceil((user.lockedUntil - Date.now()) / 60000);
		throw new ApiError(423, 'LOCKED', `Too many wrong PINs. Try again in ${mins} minute${mins === 1 ? '' : 's'}, or ask the coordinator to reset your PIN.`);
	}
	const ok = await bcrypt.compare(String(pin), user.pinHash);
	if (!ok) {
		user.failedTries = (user.failedTries || 0) + 1;
		if (user.failedTries >= PIN_MAX_TRIES) {
			user.lockedUntil = new Date(Date.now() + PIN_LOCK_MINUTES * 60000);
			user.failedTries = 0;
		}
		await user.save();
		throw wrong;
	}
	user.failedTries = 0;
	user.lockedUntil = null;
	user.lastLoginAt = new Date();
	await user.save();
	return issueToken(user);
}

/** A session token for this user at their current tokenVersion. */
export function issueToken(user) {
	const expiresIn = Math.round(sessionDays() * 86400);
	const token = jwt.sign({ kind: TOKEN_KIND, uid: String(user._id), v: user.tokenVersion || 0 }, secret(), { expiresIn });
	return { token, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), user: publicUser(user) };
}

export async function authenticate(req, res, next) {
	try {
		const header = req.headers.authorization || '';
		const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
		if (!token) throw new ApiError(401, 'NOT_SIGNED_IN', 'Not signed in.');
		let payload;
		try {
			payload = jwt.verify(token, secret());
		} catch (err) {
			if (err instanceof ApiError) throw err;
			throw new ApiError(401, 'SESSION_EXPIRED', 'Your sign-in has expired. Sign in again.');
		}
		if (payload?.kind !== TOKEN_KIND || !payload.uid) throw new ApiError(401, 'SESSION_EXPIRED', 'Your sign-in has expired. Sign in again.');
		await ready();
		const user = await User.findById(payload.uid).lean();
		if (!user || user.active === false || (user.tokenVersion || 0) !== payload.v) {
			throw new ApiError(401, 'SESSION_EXPIRED', 'Your sign-in has expired. Sign in again.');
		}
		req.mt = { user: { ...publicUser(user), id: String(user._id) } };
		return next();
	} catch (err) {
		return next(err);
	}
}

/** What a view-only user may still send: their own PIN and language, and the tickets Excel (a download). */
const VIEW_ONLY_WRITES = new Set(['/me/pin', '/me/language', '/tickets/export', '/pos/export', '/bills/export']);

/** After authenticate: a view-only user can look at everything in their plants and change nothing. */
export function viewOnlyGuard(req, res, next) {
	if (req.mt?.user?.role !== VIEW_ONLY_ROLE || req.method === 'GET' || req.method === 'HEAD' || VIEW_ONLY_WRITES.has(req.path)) return next();
	return next(new ApiError(403, 'VIEW_ONLY', 'You have view-only access: you can look, but not change anything.'));
}

/** Route guard: the signed-in user's role must allow `action` (config.CAN). */
export function requireCan(action) {
	return (req, res, next) => {
		if (!can(req.mt?.user?.role, action)) {
			return next(new ApiError(403, 'NOT_ALLOWED', 'Your role cannot do this.'));
		}
		return next();
	};
}

/** Throw unless the user may see this plant. */
export function assertPlant(user, plant) {
	if (!user.visiblePlants.includes(plant)) {
		throw new ApiError(403, 'NOT_YOUR_PLANT', 'This machine is in a plant you do not have access to.');
	}
}

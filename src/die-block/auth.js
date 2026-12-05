/**
 * Sign-in for the Die and Block Portal: name or email, roles prepress,
 * coordinator and admin (admin passes every role check). Only admins also
 * give a password; the others sign in with their name alone.
 *
 *   POST /api/die-block/auth/login   { email, password } -> { token, user }
 *   Authorization: Bearer <token>    on every other request
 *
 * Links the browser opens by itself (a PO download, a bill scan in an <img>)
 * cannot send that header, so GET requests also accept `?t=<link token>`: a
 * separate, read-only token from GET /auth/link-token that is refused on any
 * other method.
 *
 * Each request reloads the user, so a role change or a deactivation takes
 * effect at once; a password change signs out every other device.
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { db, ready, oid } from './db.js';
import { ApiError } from './errors.js';
import { sessionHours } from './config.js';

const SESSION = 'die-block';
const LINK = 'die-block-link';
const LINK_HOURS = 8;

function secret() {
	const s = process.env.JWT_SECRET;
	if (!s) throw new ApiError(500, 'The server has no JWT_SECRET set, so it cannot sign you in.', 'AUTH_NOT_CONFIGURED');
	return s;
}

export const hashPassword = (pw) => bcrypt.hash(String(pw), 10);
export const verifyPassword = async (pw, hash) => {
	try {
		return await bcrypt.compare(String(pw ?? ''), String(hash ?? ''));
	} catch {
		return false;
	}
};

export function publicUser(u) {
	return { id: String(u._id), name: u.name, email: u.email, roles: u.roles || [], active: u.active !== false };
}

export function hasRole(user, roles) {
	const held = new Set(user?.roles || []);
	return held.has('admin') || roles.some((r) => held.has(r));
}

function sign(user, kind, hours) {
	return jwt.sign({ kind, uid: String(user._id), v: user.token_version || 0 }, secret(), { expiresIn: Math.round(hours * 3600) });
}

export function issueSession(user) {
	const hours = sessionHours();
	return { token: sign(user, SESSION, hours), expires_at: new Date(Date.now() + hours * 3600_000).toISOString(), user: publicUser(user) };
}

export function issueLinkToken(user) {
	return { token: sign(user, LINK, LINK_HOURS), expires_at: new Date(Date.now() + LINK_HOURS * 3600_000).toISOString() };
}

/**
 * The login ID kept in the user's `email` field: an email address, or a plain
 * name for staff with no email (they sign in as "Ravi" or "Ravi Kumar").
 * Case and extra spaces do not matter.
 */
export function loginId(s) {
	return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Only admins have a password; everyone else signs in with their name alone. */
export const needsPassword = (user) => (user?.roles || []).includes('admin');

export async function login(email, password) {
	await ready();
	const user = await db().collection('users').findOne({ email: loginId(email) });
	if (!user || user.active === false) throw new ApiError(401, 'No active user with this name', 'WRONG_PASSWORD');
	if (needsPassword(user) && !(await verifyPassword(password, user.password_hash))) {
		throw new ApiError(401, 'Wrong name or password', 'WRONG_PASSWORD');
	}
	return user;
}

/** Sets req.user (the user document) or answers 401. */
export async function authenticate(req, res, next) {
	try {
		const header = req.headers.authorization || '';
		let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
		let kinds = [SESSION];
		if (!token && req.method === 'GET' && typeof req.query.t === 'string') {
			token = req.query.t;
			kinds = [LINK];
		}
		if (!token) throw new ApiError(401, 'Not signed in');
		let payload;
		try {
			payload = jwt.verify(token, secret());
		} catch (err) {
			if (err instanceof ApiError) throw err;
			throw new ApiError(401, 'Session expired', 'SESSION_EXPIRED');
		}
		if (!kinds.includes(payload?.kind) || !payload.uid) throw new ApiError(401, 'Session expired', 'SESSION_EXPIRED');
		await ready();
		const user = await db().collection('users').findOne({ _id: oid(payload.uid) });
		if (!user || user.active === false || (user.token_version || 0) !== payload.v) throw new ApiError(401, 'Session expired', 'SESSION_EXPIRED');
		req.user = user;
		next();
	} catch (err) {
		next(err.status === 404 ? new ApiError(401, 'Session expired', 'SESSION_EXPIRED') : err);
	}
}

/** Route guard: the user holds one of these roles (admin passes everything). */
export function requireRole(...roles) {
	return (req, res, next) => {
		if (!hasRole(req.user, roles)) return next(new ApiError(403, `Needs role: ${roles.join(' or ')}`));
		next();
	};
}

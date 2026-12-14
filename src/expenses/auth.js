/**
 * Sign-in for the Expense Tracker: mobile number only, no PIN (Manu, 14 Dec 2026:
 * "user will just login with mobile number, no authentication required for now").
 * A number seen for the first time gets a new, empty tracker.
 *
 *   POST /api/expenses/auth/login   { mobile, name? }  → { token, expiresAt, user }
 *   Authorization: Bearer <token>   on every other request
 *
 * The token only says which tracker the browser is looking at, so every
 * request is scoped to that user's data. It is not a password: anyone who
 * types a number sees that number's tracker. Adding a PIN or an OTP later
 * changes only login() below.
 */

import jwt from 'jsonwebtoken';
import { ready, User } from './db.js';
import { ApiError } from './errors.js';
import { sessionDays, normaliseMobile, isValidMobile } from './config.js';

const TOKEN_KIND = 'expenses';

function secret() {
	const s = process.env.JWT_SECRET;
	if (!s) throw new ApiError(500, 'AUTH_NOT_CONFIGURED', 'The server has no JWT_SECRET set, so it cannot sign you in.');
	return s;
}

export function publicUser(u) {
	return { id: String(u._id), mobile: u.mobile, name: u.name || '' };
}

export async function login({ mobile, name }) {
	await ready();
	const m = normaliseMobile(mobile);
	if (!isValidMobile(m)) throw new ApiError(400, 'VALIDATION_FAILED', 'Enter a 10-digit mobile number.', { field: 'mobile' });
	const cleanName = String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
	const user = await User.findOneAndUpdate(
		{ mobile: m },
		{ $set: { lastLoginAt: new Date(), ...(cleanName ? { name: cleanName } : {}) }, $setOnInsert: { mobile: m } },
		{ upsert: true, new: true },
	);
	return issueToken(user);
}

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
		const expired = new ApiError(401, 'SESSION_EXPIRED', 'Your sign-in has expired. Sign in again.');
		let payload;
		try {
			payload = jwt.verify(token, secret());
		} catch (err) {
			if (err instanceof ApiError) throw err;
			throw expired;
		}
		if (payload?.kind !== TOKEN_KIND || !payload.uid) throw expired;
		await ready();
		const user = await User.findById(payload.uid).lean();
		if (!user || (user.tokenVersion || 0) !== payload.v) throw expired;
		req.ex = { user: publicUser(user), userId: user._id };
		return next();
	} catch (err) {
		return next(err);
	}
}

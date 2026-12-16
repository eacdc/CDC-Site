/**
 * Expense Tracker configuration.
 *
 * Read env at call time rather than at import, because server.js loads .env
 * after its imports have been evaluated.
 *
 *   MONGODB_URI_EXPENSES   Mongo connection for the tracker. Falls back to
 *                          MONGODB_URI, so it can share the main cluster.
 *   EXPENSE_DB_NAME        Database name on that connection (default
 *                          "cdc-expenses"). Point local testing at a
 *                          throwaway name such as "cdc-expenses-dev".
 *   EXPENSE_SESSION_DAYS   How long a sign-in lasts (default 90).
 *
 * Tokens are signed with the backend's existing JWT_SECRET.
 */

export function mongoUri() {
	return process.env.MONGODB_URI_EXPENSES || process.env.MONGODB_URI || '';
}

export function dbName() {
	return (process.env.EXPENSE_DB_NAME || 'cdc-expenses').trim();
}

export function sessionDays() {
	const d = Number(process.env.EXPENSE_SESSION_DAYS);
	return Number.isFinite(d) && d > 0 ? d : 90;
}

/** Ten digits; a leading +91, 91 or 0 is dropped. */
export function normaliseMobile(raw) {
	let d = String(raw ?? '').replace(/\D/g, '');
	if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
	if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
	return d;
}

export const isValidMobile = (m) => /^[6-9]\d{9}$/.test(m);

/** Category names compare without case or extra spaces. */
export function nameKey(name) {
	return String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The financial year starts in April (FY 2026 = April 2026 to March 2027). */
export const FY_START_MONTH = 4;

/** A category marked "inflation impact" grows by this much each financial year. */
export const INFLATION_RATE = 0.10;

export const CATEGORY_TYPES = ['fixed', 'variable'];

/**
 * Fixed categories are counted as spent automatically on their deduction day
 * each month, from this month on (no entries are made for earlier months).
 */
export const AUTO_FIXED_FROM = '2026-12';

/**
 * Preventive maintenance (PM) dates: pure functions, no database.
 *
 * A machine's plan is a start date and how often: every N months (the screens
 * offer 1, 3, 6 and 12) or every N days. Due date k is always worked out from
 * the start (start + k × interval), never from the previous one, so a plan
 * starting 31 Jan falls on 28 Feb, 31 Mar, 30 Apr and stays at month end.
 *
 * Dates are calendar days as 'YYYY-MM-DD' strings (India time), so nothing
 * shifts with time zones.
 */

const DAY_MS = 86400000;
const IST_MS = (5 * 60 + 30) * 60000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Guard for runaway loops (every 1 day over a 12-month export is 366). */
const MAX_DATES = 800;

export function isYmd(s) {
	if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parts(ymd) {
	const [y, m, d] = ymd.split('-').map(Number);
	return { y, m, d };
}

function fromUtc(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}

function utc(ymd) {
	return Date.parse(`${ymd}T00:00:00Z`);
}

export function daysBetween(a, b) {
	return Math.round((utc(b) - utc(a)) / DAY_MS);
}

export function addDays(ymd, n) {
	return fromUtc(utc(ymd) + n * DAY_MS);
}

/** n months after ymd; the day is kept, or the month's last day if shorter. */
export function addMonths(ymd, n) {
	const { y, m, d } = parts(ymd);
	const idx = y * 12 + (m - 1) + n;
	const ny = Math.floor(idx / 12);
	const nm = idx % 12;
	const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
	return fromUtc(Date.UTC(ny, nm, Math.min(d, last)));
}

/** Today in India as 'YYYY-MM-DD'. */
export function todayIst(now = new Date()) {
	return new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);
}

/** 'YYYY-MM' → first and last day. */
export function monthRange(ym) {
	const first = `${ym}-01`;
	return { first, last: addDays(addMonths(first, 1), -1) };
}

/** Months from 'YYYY-MM' to 'YYYY-MM', inclusive. */
export function monthsBetween(from, to) {
	const out = [];
	let cur = `${from}-01`;
	const end = `${to}-01`;
	while (cur <= end && out.length < 120) {
		out.push(cur.slice(0, 7));
		cur = addMonths(cur, 1);
	}
	return out;
}

/** 'January 2027' */
export function monthTitle(ym) {
	const { y, m } = parts(`${ym}-01`);
	return `${MONTHS[m - 1]} ${y}`;
}

/** 'Jan 27', the sheet name in the plant's own file. */
export function monthTab(ym) {
	const { y, m } = parts(`${ym}-01`);
	return `${MONTHS[m - 1].slice(0, 3)} ${String(y).slice(2)}`;
}

export function planLabel(plan) {
	if (!plan) return '';
	const n = plan.every;
	if (plan.unit === 'days') return n === 1 ? 'Every day' : `Every ${n} days`;
	return n === 1 ? 'Every month' : `Every ${n} months`;
}

/** Due date number k (0 = the start date). */
export function nthDue(plan, k) {
	return plan.unit === 'days' ? addDays(plan.startDate, k * plan.every) : addMonths(plan.startDate, k * plan.every);
}

/** Every due date from `from` to `to` (inclusive), in order. */
export function dueDatesBetween(plan, from, to) {
	if (!plan || !plan.startDate || !(plan.every > 0) || to < plan.startDate || to < from) return [];
	let k;
	if (plan.unit === 'days') {
		k = Math.max(0, Math.ceil(daysBetween(plan.startDate, from) / plan.every));
	} else {
		const s = parts(plan.startDate);
		const f = parts(from);
		const months = (f.y - s.y) * 12 + (f.m - s.m);
		k = Math.max(0, Math.floor(months / plan.every) - 1);
	}
	const out = [];
	for (let i = 0; i < MAX_DATES; i += 1, k += 1) {
		const due = nthDue(plan, k);
		if (due > to) break;
		if (due >= from) out.push(due);
	}
	return out;
}

export function isDueDate(plan, ymd) {
	return dueDatesBetween(plan, ymd, ymd).length === 1;
}

/**
 * What the register shows for a plan: the next due date not yet done, and how
 * many due dates have passed without being marked done. Due dates before the
 * plan was saved are not counted as missed: nobody could have marked them.
 */
export function pmSummary(plan, done = [], today = todayIst()) {
	if (!plan || !plan.startDate) return null;
	const doneDates = new Set(done.map((x) => x.dueDate));
	const since = plan.setAt ? todayIst(new Date(plan.setAt)) : plan.startDate;
	const missedFrom = since > plan.startDate ? since : plan.startDate;
	const past = today > missedFrom ? dueDatesBetween(plan, missedFrom, addDays(today, -1)) : [];
	const overdue = past.filter((d) => !doneDates.has(d));
	let nextDue = null;
	let probe = today < plan.startDate ? plan.startDate : today;
	for (let i = 0; i < 5 && !nextDue; i += 1) {
		const ahead = dueDatesBetween(plan, probe, addDays(probe, 400)).find((d) => !doneDates.has(d));
		if (ahead) nextDue = ahead;
		probe = addDays(probe, 401);
	}
	const last = [...done].sort((a, b) => (a.doneOn < b.doneOn ? 1 : -1))[0];
	return {
		startDate: plan.startDate,
		unit: plan.unit,
		every: plan.every,
		label: planLabel(plan),
		nextDue,
		overdue: overdue.length,
		oldestOverdue: overdue[0] || null,
		lastDoneOn: last?.doneOn || null,
	};
}

/**
 * The plan's dates still to do, for a planned maintenance ticket: the missed
 * ones (since the plan was saved) and the next `ahead` coming, oldest first.
 * [{ date, missed }].
 */
export function pendingDueDates(plan, done = [], today = todayIst(), { ahead = 2 } = {}) {
	if (!plan || !plan.startDate) return [];
	const doneDates = new Set(done.map((x) => x.dueDate));
	const since = plan.setAt ? todayIst(new Date(plan.setAt)) : plan.startDate;
	const missedFrom = since > plan.startDate ? since : plan.startDate;
	const missed = today > missedFrom ? dueDatesBetween(plan, missedFrom, addDays(today, -1)).filter((d) => !doneDates.has(d)) : [];
	const coming = [];
	let probe = today < plan.startDate ? plan.startDate : today;
	for (let i = 0; i < 5 && coming.length < ahead; i += 1) {
		for (const d of dueDatesBetween(plan, probe, addDays(probe, 400))) {
			if (!doneDates.has(d) && coming.length < ahead) coming.push(d);
		}
		probe = addDays(probe, 401);
	}
	return [...missed.map((date) => ({ date, missed: true })), ...coming.map((date) => ({ date, missed: false }))];
}

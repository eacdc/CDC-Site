/**
 * Periods, budgets and the dashboard numbers. Pure functions, no database:
 * routes.js loads the categories and expenses and hands them here.
 *
 * Financial year: FY 2026 = April 2026 to March 2027 ("FY 2026-27").
 * Quarters: Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar.
 *
 * Budget rule. Each category has, per financial year, a monthly figure, a
 * yearly figure or both. With only one, the other is worked out from it
 * (yearly = 12 x monthly, monthly = yearly / 12). Month, quarter and
 * year-so-far views add up the monthly figure for each month; the full-year
 * view uses the yearly figure. A year with no budget row uses the latest
 * earlier year's row (budgets carry forward); a year before the first row uses
 * the first row. A category with inflation impact grows by 10% for each year
 * after the row it carries forward from (compounded, rounded to the rupee); a
 * year typed in explicitly is used as typed. An archived category has no
 * budget from its archive month on.
 */

import { FY_START_MONTH, INFLATION_RATE } from './config.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const VIEWS = ['month', 'quarter', 'year', 'ytd'];

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Today as YYYY-MM-DD in India. */
export function todayIST(now = new Date()) {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
	&& new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s));

const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`;
const splitYm = (s) => [Number(s.slice(0, 4)), Number(s.slice(5, 7))];

export function addMonths(month, n) {
	const [y, m] = splitYm(month);
	const i = y * 12 + (m - 1) + n;
	return ym(Math.floor(i / 12), (i % 12) + 1);
}

export function daysInMonth(month) {
	const [y, m] = splitYm(month);
	return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The financial year a month or date falls in. */
export function fyOf(dateOrMonth) {
	const [y, m] = splitYm(String(dateOrMonth).slice(0, 7));
	return m >= FY_START_MONTH ? y : y - 1;
}

export const fyLabel = (fy) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;

export function monthsOfFy(fy) {
	const first = ym(fy, FY_START_MONTH);
	return Array.from({ length: 12 }, (_, i) => addMonths(first, i));
}

/** 1-4 within the financial year. */
export const quarterOf = (month) => Math.floor(monthsOfFy(fyOf(month)).indexOf(month) / 3) + 1;

export const monthLabel = (month, long = false) => {
	const [y, m] = splitYm(month);
	return `${(long ? MONTHS_LONG : MONTHS)[m - 1]} ${y}`;
};

function spanLabel(months) {
	const a = months[0];
	const b = months[months.length - 1];
	if (a === b) return monthLabel(a);
	const [ya, ma] = splitYm(a);
	const [yb, mb] = splitYm(b);
	return ya === yb ? `${MONTHS[ma - 1]}–${MONTHS[mb - 1]} ${yb}` : `${monthLabel(a)} – ${monthLabel(b)}`;
}

/**
 * The period a dashboard covers, and the one before it to compare with.
 *   { view: 'month', month: 'YYYY-MM' }
 *   { view: 'quarter', fy, quarter: 1-4 }
 *   { view: 'year', fy }
 *   { view: 'ytd', fy }          April to this month (the whole year once it is over)
 * Missing values default to the period containing `today`.
 */
export function periodOf(q, today) {
	const view = VIEWS.includes(q.view) ? q.view : 'month';
	const thisMonth = today.slice(0, 7);
	const fy = Number.isInteger(Number(q.fy)) && String(q.fy).length === 4 ? Number(q.fy) : fyOf(thisMonth);
	let months;
	let prevMonths;
	let label;
	let prevLabel;
	if (view === 'month') {
		const month = isMonth(q.month) ? q.month : thisMonth;
		months = [month];
		prevMonths = [addMonths(month, -1)];
		label = monthLabel(month, true);
		prevLabel = monthLabel(prevMonths[0], true);
	} else if (view === 'quarter') {
		const quarter = [1, 2, 3, 4].includes(Number(q.quarter)) ? Number(q.quarter)
			: (fy === fyOf(thisMonth) ? quarterOf(thisMonth) : 1);
		months = monthsOfFy(fy).slice((quarter - 1) * 3, quarter * 3);
		prevMonths = months.map((m) => addMonths(m, -3));
		label = `Q${quarter} ${fyLabel(fy)} (${spanLabel(months)})`;
		const pq = quarter === 1 ? 4 : quarter - 1;
		prevLabel = `Q${pq} ${fyLabel(quarter === 1 ? fy - 1 : fy)}`;
	} else if (view === 'year') {
		months = monthsOfFy(fy);
		prevMonths = monthsOfFy(fy - 1);
		label = fyLabel(fy);
		prevLabel = fyLabel(fy - 1);
	} else {
		const all = monthsOfFy(fy);
		const upto = all.indexOf(thisMonth);
		months = upto >= 0 ? all.slice(0, upto + 1) : (all[0] > thisMonth ? [all[0]] : all);
		prevMonths = months.map((m) => addMonths(m, -12));
		label = `${fyLabel(fy)} so far (${spanLabel(months)})`;
		prevLabel = `Same months of ${fyLabel(fy - 1)}`;
	}
	const from = `${months[0]}-01`;
	const to = `${months[months.length - 1]}-${String(daysInMonth(months[months.length - 1])).padStart(2, '0')}`;
	const totalDays = months.reduce((s, m) => s + daysInMonth(m), 0);
	const passedDays = today < from ? 0 : today > to ? totalDays
		: Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
	return {
		view, fy: view === 'month' ? fyOf(months[0]) : fy, label, from, to, months, totalDays, passedDays,
		previous: {
			label: prevLabel, months: prevMonths, from: `${prevMonths[0]}-01`,
			to: `${prevMonths[prevMonths.length - 1]}-${String(daysInMonth(prevMonths[prevMonths.length - 1])).padStart(2, '0')}`,
		},
	};
}

/** The category's budget row that applies in a financial year (see top of file), or null. */
export function budgetRow(category, fy) {
	const rows = [...(category.budgets || [])].sort((a, b) => a.fy - b.fy);
	if (!rows.length) return null;
	let pick = rows[0];
	for (const r of rows) if (r.fy <= fy) pick = r;
	return pick;
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** { monthly, yearly } with the missing one worked out; zeros when nothing is set. */
export function effectiveBudget(row) {
	const m = num(row?.monthly);
	const y = num(row?.yearly);
	return {
		monthly: round2(m ?? (y !== null ? y / 12 : 0)),
		yearly: round2(y ?? (m !== null ? m * 12 : 0)),
	};
}

/**
 * A category's { monthly, yearly } budget for a financial year, with where it
 * came from: fromFy (the typed row used) and growth (the inflation factor, 1 = none).
 */
export function budgetFor(category, fy) {
	const row = budgetRow(category, fy);
	const base = effectiveBudget(row);
	const years = row && category.inflation ? Math.max(0, fy - row.fy) : 0;
	const growth = (1 + INFLATION_RATE) ** years;
	return {
		monthly: years ? Math.round(base.monthly * growth) : base.monthly,
		yearly: years ? Math.round(base.yearly * growth) : base.yearly,
		fromFy: row ? row.fy : null,
		growth: round2(growth),
	};
}

const archived = (category, month) => Boolean(category.archivedFrom && month >= category.archivedFrom);

/** A category's budget for one month of a monthly-based view. */
export function monthBudget(category, month) {
	if (archived(category, month)) return 0;
	return budgetFor(category, fyOf(month)).monthly;
}

/** A category's budget over a period (the full-year view uses the yearly figure). */
export function periodBudget(category, period) {
	if (period.view === 'year') {
		const yearly = budgetFor(category, period.fy).yearly;
		const live = period.months.filter((m) => !archived(category, m)).length;
		return round2(yearly * live / 12);
	}
	return round2(period.months.reduce((s, m) => s + monthBudget(category, m), 0));
}

/** The date a fixed category is deducted in a month: its day, or the month's last day if shorter. */
export function deductionDate(category, month) {
	const day = Math.min(Math.max(Number(category.deductionDay) || 1, 1), daysInMonth(month));
	return `${month}-${String(day).padStart(2, '0')}`;
}

/**
 * The automatic entries a fixed category is owed up to today:
 * [{ month, date, amount }] for each month from `from` (or the month it
 * became fixed, if later) whose deduction date has come, that has no entry
 * yet (category.autoDone) and has a budget. Archived and variable categories
 * are owed nothing.
 */
export function dueFixedDeductions(category, today, from) {
	if (category.type !== 'fixed' || category.archivedFrom) return [];
	const done = new Set(category.autoDone || []);
	const thisMonth = today.slice(0, 7);
	const out = [];
	for (let m = [from, category.autoFrom || from].sort()[1]; m <= thisMonth; m = addMonths(m, 1)) {
		const date = deductionDate(category, m);
		if (date > today || done.has(m)) continue;
		const amount = monthBudget(category, m);
		if (amount > 0) out.push({ month: m, date, amount });
	}
	return out;
}

const pctOf = (spent, budget) => (budget > 0 ? round2((spent / budget) * 100) : null);

/**
 * Everything the dashboard shows for a period.
 *   categories   [{ id, name, type, archived, order, budgets, inflation }]
 *   expenses     every expense from period.previous.from to period.to (a wider
 *                range is fine: each figure filters by its own dates)
 *   salaries     salary entries [{ month, amount }] (any months; filtered here)
 */
export function buildDashboard({ categories, expenses, salaries = [], period, today }) {
	const inPeriod = expenses.filter((e) => e.date >= period.from && e.date <= period.to);
	const inPrev = expenses.filter((e) => e.date >= period.previous.from && e.date <= period.previous.to);
	const monthIndex = new Map(period.months.map((m, i) => [m, i]));

	const rows = categories.map((c) => {
		const id = String(c._id ?? c.id);
		const mine = inPeriod.filter((e) => String(e.categoryId) === id);
		const spent = round2(mine.reduce((s, e) => s + e.amount, 0));
		const budget = periodBudget(c, period);
		const byMonth = period.months.map(() => 0);
		for (const e of mine) byMonth[monthIndex.get(e.date.slice(0, 7))] += e.amount;
		const prevSpent = round2(inPrev.filter((e) => String(e.categoryId) === id).reduce((s, e) => s + e.amount, 0));
		return {
			id, name: c.name, type: c.type === 'fixed' ? 'fixed' : 'variable', archived: Boolean(c.archivedFrom), order: c.order ?? 0,
			budget, spent, remaining: round2(budget - spent), pct: pctOf(spent, budget),
			count: mine.length, previousSpent: prevSpent,
			byMonth: byMonth.map(round2),
			monthBudgets: period.months.map((m) => (period.view === 'year'
				? round2(archived(c, m) ? 0 : budgetFor(c, period.fy).yearly / 12)
				: monthBudget(c, m))),
		};
	})
		// An archived category shows only where it still has money in the period.
		.filter((r) => !r.archived || r.spent > 0 || r.budget > 0)
		.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

	const budget = round2(rows.reduce((s, r) => s + r.budget, 0));
	const spent = round2(inPeriod.reduce((s, e) => s + e.amount, 0));
	const previousSpent = round2(inPrev.reduce((s, e) => s + e.amount, 0));
	const daysLeft = period.totalDays - period.passedDays;
	const months = new Set(period.months);
	const salary = round2(salaries.filter((x) => months.has(x.month)).reduce((s, x) => s + x.amount, 0));
	const byType = Object.fromEntries(['fixed', 'variable'].map((t) => {
		const rs = rows.filter((r) => r.type === t);
		const b = round2(rs.reduce((s, r) => s + r.budget, 0));
		const sp = round2(rs.reduce((s, r) => s + r.spent, 0));
		return [t, { budget: b, spent: sp, remaining: round2(b - sp), pct: pctOf(sp, b) }];
	}));

	const byMonth = period.months.map((m, i) => ({
		month: m,
		label: monthLabel(m),
		budget: round2(rows.reduce((s, r) => s + r.monthBudgets[i], 0)),
		spent: round2(rows.reduce((s, r) => s + r.byMonth[i], 0)),
		salary: round2(salaries.filter((x) => x.month === m).reduce((s, x) => s + x.amount, 0)),
	}));

	let byDay = null;
	if (period.view === 'month') {
		const month = period.months[0];
		let running = 0;
		byDay = Array.from({ length: daysInMonth(month) }, (_, i) => {
			const date = `${month}-${String(i + 1).padStart(2, '0')}`;
			const day = round2(inPeriod.filter((e) => e.date === date).reduce((s, e) => s + e.amount, 0));
			running = round2(running + day);
			return { date, spent: day, cumulative: date <= today ? running : null };
		});
	}

	const catName = new Map(categories.map((c) => [String(c._id ?? c.id), c.name]));
	const top = [...inPeriod].sort((a, b) => b.amount - a.amount || b.date.localeCompare(a.date)).slice(0, 10)
		.map((e) => ({ id: String(e._id ?? e.id), date: e.date, amount: e.amount, note: e.note || '', categoryId: String(e.categoryId), category: catName.get(String(e.categoryId)) || '', auto: Boolean(e.auto) }));

	return {
		period: {
			view: period.view, fy: period.fy, label: period.label, from: period.from, to: period.to,
			months: period.months, totalDays: period.totalDays, passedDays: period.passedDays, daysLeft,
			current: period.passedDays > 0 && daysLeft > 0,
		},
		totals: {
			budget, spent, remaining: round2(budget - spent), pct: pctOf(spent, budget), count: inPeriod.length,
			/**
			 * What can still be spent per day without going over (current periods
			 * only). Variable categories only: fixed ones are deducted on their day.
			 */
			perDayLeft: daysLeft > 0 && period.passedDays > 0 ? round2(Math.max(0, byType.variable.remaining) / daysLeft) : null,
			/**
			 * Where spending would end (current periods only): fixed at their budget
			 * (or what was spent, if more), variable at today's daily rate.
			 */
			projected: daysLeft > 0 && period.passedDays > 0
				? round2(Math.max(byType.fixed.budget, byType.fixed.spent) + byType.variable.spent / period.passedDays * period.totalDays)
				: null,
			/** Salary entered for the period's months, what is left of it, and that as a % of salary. */
			salary,
			saved: round2(salary - spent),
			savedPct: salary > 0 ? round2(((salary - spent) / salary) * 100) : null,
		},
		byType,
		previous: {
			label: period.previous.label, spent: previousSpent,
			changePct: previousSpent > 0 ? round2(((spent - previousSpent) / previousSpent) * 100) : null,
		},
		categories: rows.map(({ monthBudgets, ...r }) => ({
			...r,
			changePct: r.previousSpent > 0 ? round2(((r.spent - r.previousSpent) / r.previousSpent) * 100) : null,
		})),
		byMonth,
		byDay,
		top,
	};
}

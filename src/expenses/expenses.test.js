/**
 * Expense Tracker: periods, budgets and dashboard numbers (no database).
 * The API itself is tested in expenses-api.test.js (in-memory MongoDB).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	fyOf, fyLabel, monthsOfFy, quarterOf, addMonths, daysInMonth, isDate, periodOf,
	budgetRow, effectiveBudget, budgetFor, monthBudget, periodBudget, buildDashboard, todayIST, dueFixedDeductions, deductionDate,
} from './periods.js';
import { normaliseMobile, isValidMobile } from './config.js';

test('mobile numbers', () => {
	assert.equal(normaliseMobile('+91 98300 12345'), '9830012345');
	assert.equal(normaliseMobile('09830012345'), '9830012345');
	assert.ok(isValidMobile('9830012345'));
	assert.ok(!isValidMobile('1830012345'));
	assert.ok(!isValidMobile('98300'));
});

test('inflation impact: +10% a year after the typed year, compounded; a typed year wins', () => {
	const cat = { inflation: true, budgets: [{ fy: 2026, monthly: 1000, yearly: null }] };
	assert.deepEqual(budgetFor(cat, 2026), { monthly: 1000, yearly: 12000, fromFy: 2026, growth: 1 });
	assert.deepEqual(budgetFor(cat, 2027), { monthly: 1100, yearly: 13200, fromFy: 2026, growth: 1.1 });
	assert.deepEqual(budgetFor(cat, 2028), { monthly: 1210, yearly: 14520, fromFy: 2026, growth: 1.21 });
	assert.equal(budgetFor(cat, 2025).monthly, 1000); // never shrinks backwards
	assert.equal(budgetFor({ ...cat, inflation: false }, 2028).monthly, 1000);
	const typed = { inflation: true, budgets: [...cat.budgets, { fy: 2028, monthly: 1500, yearly: null }] };
	assert.equal(budgetFor(typed, 2028).monthly, 1500);
	assert.equal(budgetFor(typed, 2029).monthly, 1650);
	assert.equal(monthBudget(cat, '2027-05'), 1100);
	assert.equal(periodBudget(cat, periodOf({ view: 'year', fy: 2027 }, '2027-06-01')), 13200);
});

test('financial years start in April', () => {
	assert.equal(fyOf('2026-04-01'), 2026);
	assert.equal(fyOf('2027-03-31'), 2026);
	assert.equal(fyOf('2026-03'), 2025);
	assert.equal(fyLabel(2026), 'FY 2026-27');
	assert.equal(fyLabel(2099), 'FY 2099-00');
	assert.deepEqual(monthsOfFy(2026).slice(0, 2), ['2026-04', '2026-05']);
	assert.equal(monthsOfFy(2026)[11], '2027-03');
	assert.equal(quarterOf('2026-04'), 1);
	assert.equal(quarterOf('2026-12'), 3);
	assert.equal(quarterOf('2027-02'), 4);
});

test('months and dates', () => {
	assert.equal(addMonths('2026-12', 1), '2027-01');
	assert.equal(addMonths('2026-01', -1), '2025-12');
	assert.equal(addMonths('2026-03', -12), '2025-03');
	assert.equal(daysInMonth('2028-02'), 29);
	assert.equal(daysInMonth('2026-02'), 28);
	assert.ok(isDate('2026-12-14'));
	assert.ok(!isDate('2026-02-30'));
	assert.ok(!isDate('14-12-2026'));
	assert.equal(todayIST(new Date('2026-12-14T20:00:00Z')), '2026-12-15'); // 1:30 am in India
});

test('periods: month, quarter, year, year so far', () => {
	const today = '2026-12-14';
	const m = periodOf({ view: 'month' }, today);
	assert.deepEqual([m.from, m.to, m.label], ['2026-12-01', '2026-12-31', 'December 2026']);
	assert.deepEqual([m.passedDays, m.totalDays], [14, 31]);
	assert.equal(m.previous.label, 'November 2026');

	const q = periodOf({ view: 'quarter' }, today);
	assert.deepEqual(q.months, ['2026-10', '2026-11', '2026-12']);
	assert.equal(q.label, 'Q3 FY 2026-27 (Oct–Dec 2026)');
	assert.deepEqual(q.previous.months, ['2026-07', '2026-08', '2026-09']);
	const q4 = periodOf({ view: 'quarter', fy: 2025, quarter: 4 }, today);
	assert.deepEqual([q4.from, q4.to], ['2026-01-01', '2026-03-31']);
	assert.equal(q4.passedDays, q4.totalDays); // over
	assert.equal(periodOf({ view: 'quarter', fy: 2026, quarter: 1 }, today).previous.label, 'Q4 FY 2025-26');

	const y = periodOf({ view: 'year', fy: 2026 }, today);
	assert.deepEqual([y.from, y.to], ['2026-04-01', '2027-03-31']);
	assert.equal(y.previous.from, '2025-04-01');

	const ytd = periodOf({ view: 'ytd' }, today);
	assert.deepEqual([ytd.from, ytd.to], ['2026-04-01', '2026-12-31']);
	assert.equal(ytd.months.length, 9);
	assert.equal(ytd.label, 'FY 2026-27 so far (Apr–Dec 2026)');
	assert.deepEqual([ytd.previous.from, ytd.previous.to], ['2025-04-01', '2025-12-31']);
	// A past year "so far" is the whole year.
	assert.equal(periodOf({ view: 'ytd', fy: 2025 }, today).months.length, 12);

	const future = periodOf({ view: 'month', month: '2027-01' }, today);
	assert.equal(future.passedDays, 0);
});

test('budgets: monthly or yearly, worked out from each other, carried forward', () => {
	assert.deepEqual(effectiveBudget({ monthly: 1000, yearly: null }), { monthly: 1000, yearly: 12000 });
	assert.deepEqual(effectiveBudget({ monthly: null, yearly: 6000 }), { monthly: 500, yearly: 6000 });
	assert.deepEqual(effectiveBudget({ monthly: 1000, yearly: 10000 }), { monthly: 1000, yearly: 10000 });
	assert.deepEqual(effectiveBudget(null), { monthly: 0, yearly: 0 });

	const cat = { budgets: [{ fy: 2025, monthly: 100, yearly: null }, { fy: 2027, monthly: 300, yearly: null }] };
	assert.equal(budgetRow(cat, 2026).fy, 2025); // carried forward
	assert.equal(budgetRow(cat, 2028).fy, 2027);
	assert.equal(budgetRow(cat, 2020).fy, 2025); // before the first row: the first row
	assert.equal(budgetRow({ budgets: [] }, 2026), null);

	// Month-based views add the monthly figure per month; the year view uses the yearly one.
	const both = { budgets: [{ fy: 2026, monthly: 1000, yearly: 10000 }] };
	assert.equal(periodBudget(both, periodOf({ view: 'quarter', fy: 2026, quarter: 1 }, '2026-12-14')), 3000);
	assert.equal(periodBudget(both, periodOf({ view: 'year', fy: 2026 }, '2026-12-14')), 10000);
	assert.equal(periodBudget(both, periodOf({ view: 'ytd', fy: 2026 }, '2026-12-14')), 9000);

	// Archived from January: no budget from then on.
	const gone = { archivedFrom: '2027-01', budgets: [{ fy: 2026, monthly: 1000, yearly: null }] };
	assert.equal(monthBudget(gone, '2026-12'), 1000);
	assert.equal(monthBudget(gone, '2027-01'), 0);
	assert.equal(periodBudget(gone, periodOf({ view: 'year', fy: 2026 }, '2026-12-14')), 9000);
});

test('dashboard numbers', () => {
	const today = '2026-12-10';
	const categories = [
		{ _id: 'a', name: 'Food', order: 1, type: 'fixed', budgets: [{ fy: 2026, monthly: 10000, yearly: null }] },
		{ _id: 'b', name: 'Travel', order: 2, budgets: [{ fy: 2026, monthly: null, yearly: 24000 }] },
		{ _id: 'c', name: 'Old', order: 3, archivedFrom: '2026-10', budgets: [] },
		{ _id: 'd', name: 'Gifts', order: 4, budgets: [] },
	];
	const expenses = [
		{ _id: 'e1', date: '2026-12-01', categoryId: 'a', amount: 2500, note: 'groceries' },
		{ _id: 'e2', date: '2026-12-03', categoryId: 'a', amount: 1500.5, note: '' },
		{ _id: 'e3', date: '2026-12-03', categoryId: 'b', amount: 2500, note: 'cab' },
		{ _id: 'e4', date: '2026-12-05', categoryId: 'd', amount: 700, note: '' },
		{ _id: 'e5', date: '2026-11-20', categoryId: 'a', amount: 4000, note: '' },
	];
	const salaries = [{ month: '2026-12', amount: 50000 }, { month: '2026-12', amount: 5000 }, { month: '2026-11', amount: 50000 }];
	const d = buildDashboard({ categories, expenses, salaries, period: periodOf({ view: 'month' }, today), today });
	assert.deepEqual(d.totals, { budget: 12000, spent: 7200.5, remaining: 4799.5, pct: 60, count: 4, perDayLeft: 0, projected: 19920,
		salary: 55000, saved: 47799.5, savedPct: 86.91 });
	assert.deepEqual(d.byType.fixed, { budget: 10000, spent: 4000.5, remaining: 5999.5, pct: 40.01 });
	assert.deepEqual(d.byType.variable, { budget: 2000, spent: 3200, remaining: -1200, pct: 160 });
	assert.equal(d.categories[0].type, 'fixed');
	assert.equal(d.categories[1].type, 'variable');
	assert.deepEqual(d.categories.map((c) => c.name), ['Food', 'Travel', 'Gifts']); // archived, nothing spent: hidden
	const food = d.categories[0];
	assert.deepEqual([food.budget, food.spent, food.remaining, food.pct, food.count], [10000, 4000.5, 5999.5, 40.01, 2]);
	assert.equal(food.previousSpent, 4000);
	assert.equal(food.changePct, 0.01);
	const travel = d.categories[1];
	assert.deepEqual([travel.budget, travel.spent, travel.remaining, travel.pct], [2000, 2500, -500, 125]);
	assert.equal(d.categories[2].pct, null); // no budget
	assert.equal(d.previous.spent, 4000);
	assert.equal(d.previous.changePct, 80.01);
	assert.equal(d.byDay.length, 31);
	assert.deepEqual(d.byDay[2], { date: '2026-12-03', spent: 4000.5, cumulative: 6500.5 });
	assert.equal(d.byDay[20].cumulative, null); // after today
	assert.equal(d.top[0].amount, 2500);
	assert.equal(d.top[0].date, '2026-12-03'); // ties: newest first
	assert.equal(d.top.length, 4);

	const q = buildDashboard({ categories, expenses, salaries, period: periodOf({ view: 'quarter' }, today), today });
	assert.equal(q.totals.salary, 105000);
	assert.deepEqual(q.byMonth.map((m) => m.salary), [0, 50000, 55000]);
	assert.equal(q.totals.budget, 36000);
	assert.deepEqual(q.byMonth.map((m) => m.spent), [0, 4000, 7200.5]);
	assert.deepEqual(q.byMonth.map((m) => m.budget), [12000, 12000, 12000]);
	assert.deepEqual(q.categories[0].byMonth, [0, 4000, 4000.5]);
	assert.equal(q.byDay, null);

	const y = buildDashboard({ categories, expenses, period: periodOf({ view: 'year', fy: 2026 }, today), today });
	assert.equal(y.totals.budget, 144000);
	assert.equal(y.byMonth.length, 12);
	assert.equal(y.byMonth[0].budget, 12000);

	// A past month: nothing per day left, nothing projected.
	const past = buildDashboard({ categories, expenses, period: periodOf({ view: 'month', month: '2026-11' }, today), today });
	assert.equal(past.totals.perDayLeft, null);
	assert.equal(past.period.current, false);
});

test('fixed categories: automatic deductions', () => {
	const rent = { type: 'fixed', deductionDay: 5, budgets: [{ fy: 2026, monthly: 2000, yearly: null }] };
	// Before the 5th: nothing yet. On the 5th: this month's budget.
	assert.deepEqual(dueFixedDeductions(rent, '2026-12-04', '2026-12'), []);
	assert.deepEqual(dueFixedDeductions(rent, '2026-12-05', '2026-12'), [{ month: '2026-12', date: '2026-12-05', amount: 2000 }]);
	// Months missed while nobody opened the tool are all caught up; never before the start month.
	assert.deepEqual(dueFixedDeductions(rent, '2027-02-20', '2026-12').map((d) => d.date), ['2026-12-05', '2027-01-05', '2027-02-05']);
	// Already done months are skipped (a deleted automatic entry is not made again).
	assert.deepEqual(dueFixedDeductions({ ...rent, autoDone: ['2026-12'] }, '2027-01-10', '2026-12').map((d) => d.month), ['2027-01']);
	// Became fixed in January: nothing for December.
	assert.deepEqual(dueFixedDeductions({ ...rent, autoFrom: '2027-01' }, '2027-01-10', '2026-12').map((d) => d.month), ['2027-01']);
	// Day 31 in a 28-day month: the last day. Day not set: the 1st.
	assert.equal(deductionDate({ deductionDay: 31 }, '2027-02'), '2027-02-28');
	assert.equal(deductionDate({}, '2027-02'), '2027-02-01');
	// The amount follows inflation: April 2027 is a new financial year.
	assert.equal(dueFixedDeductions({ ...rent, inflation: true }, '2027-04-05', '2027-04')[0].amount, 2200);
	// Variable, archived or no budget: nothing.
	assert.deepEqual(dueFixedDeductions({ ...rent, type: 'variable' }, '2026-12-20', '2026-12'), []);
	assert.deepEqual(dueFixedDeductions({ ...rent, archivedFrom: '2026-12' }, '2026-12-20', '2026-12'), []);
	assert.deepEqual(dueFixedDeductions({ ...rent, budgets: [] }, '2026-12-20', '2026-12'), []);
});

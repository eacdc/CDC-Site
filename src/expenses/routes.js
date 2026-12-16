/**
 * Expense Tracker API. Mounted at `/api/expenses` by src/server.js; paths
 * below are relative to that. Every path after sign-in works only on the
 * signed-in mobile number's own data.
 *
 *   POST   /auth/login              { mobile, name? } → { token, expiresAt, user }  (no PIN)
 *
 *   GET    /session                 who is signed in, today, the financial years with data
 *   PUT    /me                      { name }
 *
 *   GET    /categories?fy=2026      categories with that year's budget and expense counts
 *   POST   /categories              { name, type, inflation, deductionDay, fy, monthly, yearly }
 *   POST   /categories/import       { fy, rows: [{ name, monthly?, yearly?, type?, inflation? }] }
 *                                   adds new names, updates that year's budget of existing ones
 *   PUT    /categories/:id          { name?, type?, inflation?, deductionDay?, fy, monthly?, yearly? }
 *   POST   /categories/order        { ids: [...] } display order
 *   DELETE /categories/:id          deleted when it has no expenses, otherwise archived
 *   POST   /categories/:id/restore  bring an archived category back
 *
 *   GET    /expenses?from&to&categoryId&q&limit   newest first, with the total
 *   POST   /expenses                { date, categoryId, amount, note }
 *   PUT    /expenses/:id            same fields
 *   DELETE /expenses/:id
 *
 *   GET    /salary?fy=2026          salary entries of that financial year, with month totals
 *   POST   /salary                  { month: YYYY-MM, amount, note }
 *   PUT    /salary/:id              same fields
 *   DELETE /salary/:id
 *
 *   GET    /dashboard?view=month|quarter|year|ytd&fy&month&quarter
 *
 * Fixed categories: on their deduction day each month (from AUTO_FIXED_FROM,
 * or the month a category became fixed) the month's budget is added as an
 * expense marked `auto`. There is no timer: every GET first adds whatever has
 * come due since the last visit. The entry can be edited or deleted like any
 * other; a deleted one is not made again. Expenses typed in for a fixed
 * category count on top of it.
 */

import express from 'express';
import { User, Category, Expense, Salary } from './db.js';
import { ApiError, errorHandler } from './errors.js';
import { login, authenticate, publicUser } from './auth.js';
import { nameKey, CATEGORY_TYPES, INFLATION_RATE, AUTO_FIXED_FROM } from './config.js';
import {
	todayIST, isDate, isMonth, fyOf, fyLabel, monthsOfFy, periodOf, buildDashboard, budgetFor, round2, dueFixedDeductions,
} from './periods.js';

const router = express.Router();

const bad = (message, field) => new ApiError(400, 'VALIDATION_FAILED', message, field ? { field } : {});
const notFound = (what) => new ApiError(404, 'NOT_FOUND', `${what} not found.`);
const cleanName = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const mine = (req, extra = {}) => ({ userId: req.ex.userId, ...extra });

/** A money figure: null when blank (only if allowBlank), otherwise 0 or more with at most 2 decimals. */
function money(v, label, { allowBlank = false, positive = false } = {}) {
	if (v === null || v === undefined || v === '') {
		if (allowBlank) return null;
		throw bad(`Enter the ${label}.`, label);
	}
	const n = Number(String(v).replace(/[,₹\s]/g, ''));
	if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) throw bad(`The ${label} must be a number${positive ? ' above 0' : ' of 0 or more'}.`, label);
	if (n >= 1e10) throw bad(`The ${label} is too large.`, label);
	return round2(n);
}

function fyParam(v, today) {
	if (v === undefined || v === null || v === '') return fyOf(today);
	const n = Number(v);
	if (!Number.isInteger(n) || n < 2000 || n > 2100) throw bad('Pick a financial year.', 'fy');
	return n;
}

function typeParam(v) {
	if (v === undefined) return undefined;
	const t = String(v).toLowerCase();
	if (!CATEGORY_TYPES.includes(t)) throw bad('The type must be Fixed or Variable.', 'type');
	return t;
}

function dayParam(v) {
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isInteger(n) || n < 1 || n > 31) throw bad('The deduction day must be from 1 to 31.', 'deductionDay');
	return n;
}

/** Sets the type; a category that becomes fixed gets automatic entries from this month on. */
function setType(cat, type) {
	if (!type) return;
	if (type === 'fixed' && cat.type !== 'fixed') cat.autoFrom = todayIST().slice(0, 7);
	cat.type = type;
}

/**
 * Adds the automatic entries of fixed categories that have come due. Each
 * month is claimed on the category first, so two requests at once never
 * make the same entry twice.
 */
async function postFixedDeductions(req) {
	const today = todayIST();
	const cats = await Category.find(mine(req, { type: 'fixed', archivedFrom: null })).lean();
	for (const c of cats) {
		for (const d of dueFixedDeductions(c, today, AUTO_FIXED_FROM)) {
			const claimed = await Category.updateOne({ _id: c._id, autoDone: { $ne: d.month } }, { $addToSet: { autoDone: d.month } });
			if (claimed.modifiedCount) {
				await Expense.create({ ...mine(req), date: d.date, categoryId: c._id, amount: d.amount, note: 'Fixed deduction', auto: true });
			}
		}
	}
}

// ---------- sign-in (no token) ----------

router.post('/auth/login', async (req, res) => {
	res.json(await login(req.body || {}));
});

router.use(authenticate);

router.use(async (req, res, next) => {
	if (req.method === 'GET') await postFixedDeductions(req);
	next();
});

// ---------- session ----------

router.get('/session', async (req, res) => {
	const today = todayIST();
	const [firstExpense, firstSalary] = await Promise.all([
		Expense.findOne(mine(req), { date: 1 }).sort({ date: 1 }).lean(),
		Salary.findOne(mine(req), { month: 1 }).sort({ month: 1 }).lean(),
	]);
	const thisFy = fyOf(today);
	const starts = [thisFy];
	if (firstExpense) starts.push(fyOf(firstExpense.date));
	if (firstSalary) starts.push(fyOf(firstSalary.month));
	const years = [];
	for (let fy = thisFy; fy >= Math.min(...starts); fy -= 1) years.push({ fy, label: fyLabel(fy) });
	res.json({ user: req.ex.user, today, fy: thisFy, years, inflationRate: INFLATION_RATE });
});

router.put('/me', async (req, res) => {
	const user = await User.findById(req.ex.userId);
	user.name = cleanName(req.body?.name).slice(0, 80);
	await user.save();
	res.json({ user: publicUser(user) });
});

// ---------- categories and budgets ----------

function categoryOut(c, fy, counts) {
	const own = (c.budgets || []).find((b) => b.fy === fy) || null;
	const b = budgetFor(c, fy);
	return {
		id: String(c._id),
		name: c.name,
		type: c.type === 'fixed' ? 'fixed' : 'variable',
		inflation: Boolean(c.inflation),
		deductionDay: c.deductionDay || 1,
		order: c.order ?? 0,
		archived: Boolean(c.archivedFrom),
		archivedFrom: c.archivedFrom || null,
		/** What was typed for this year (null = blank). */
		monthly: own ? own.monthly : null,
		yearly: own ? own.yearly : null,
		/** No row for this year: the budget comes from this year's row (grown by `growth` with inflation). */
		inheritedFrom: !own && b.fromFy !== null ? b.fromFy : null,
		growth: b.growth,
		budget: { monthly: b.monthly, yearly: b.yearly },
		expenseCount: counts.get(String(c._id)) || 0,
	};
}

async function expenseCounts(req) {
	const rows = await Expense.aggregate([{ $match: mine(req) }, { $group: { _id: '$categoryId', n: { $sum: 1 } } }]);
	return new Map(rows.map((r) => [String(r._id), r.n]));
}

async function categoryList(req, fy) {
	const [cats, counts] = await Promise.all([Category.find(mine(req)).sort({ order: 1, name: 1 }).lean(), expenseCounts(req)]);
	const categories = cats.map((c) => categoryOut(c, fy, counts));
	const live = categories.filter((c) => !c.archived);
	const sum = (rows, k) => round2(rows.reduce((s, c) => s + c.budget[k], 0));
	return {
		fy, fyLabel: fyLabel(fy), categories,
		totals: {
			monthly: sum(live, 'monthly'),
			yearly: sum(live, 'yearly'),
			fixed: { monthly: sum(live.filter((c) => c.type === 'fixed'), 'monthly'), yearly: sum(live.filter((c) => c.type === 'fixed'), 'yearly') },
			variable: { monthly: sum(live.filter((c) => c.type === 'variable'), 'monthly'), yearly: sum(live.filter((c) => c.type === 'variable'), 'yearly') },
		},
	};
}

router.get('/categories', async (req, res) => {
	res.json(await categoryList(req, fyParam(req.query.fy, todayIST())));
});

/** Sets the budget row for `fy` from body.monthly / body.yearly (both blank removes the row). */
function setBudget(cat, body, fy) {
	if (!('monthly' in body) && !('yearly' in body)) return;
	const own = (cat.budgets || []).find((b) => b.fy === fy);
	const monthly = 'monthly' in body ? money(body.monthly, 'monthly budget', { allowBlank: true }) : own?.monthly ?? null;
	const yearly = 'yearly' in body ? money(body.yearly, 'yearly budget', { allowBlank: true }) : own?.yearly ?? null;
	const rest = (cat.budgets || []).filter((b) => b.fy !== fy);
	cat.budgets = monthly === null && yearly === null ? rest
		: [...rest, { fy, monthly, yearly, setAt: new Date() }].sort((a, b) => a.fy - b.fy);
}

async function nextOrder(req) {
	const last = await Category.findOne(mine(req)).sort({ order: -1 }).lean();
	return (last?.order ?? 0) + 1;
}

router.post('/categories', async (req, res) => {
	const body = req.body || {};
	const name = cleanName(body.name);
	if (!name) throw bad('Enter a category name.', 'name');
	const existing = await Category.findOne(mine(req, { nameKey: nameKey(name) })).lean();
	if (existing) {
		throw new ApiError(409, 'DUPLICATE', existing.archivedFrom
			? `"${existing.name}" already exists but is archived. Restore it instead.`
			: `"${existing.name}" already exists.`, { field: 'name' });
	}
	const fy = fyParam(body.fy, todayIST());
	const cat = new Category({
		...mine(req), name, nameKey: nameKey(name), order: await nextOrder(req),
		inflation: Boolean(body.inflation), deductionDay: dayParam(body.deductionDay) ?? 1,
	});
	setType(cat, typeParam(body.type) ?? 'variable');
	setBudget(cat, body, fy);
	await cat.save();
	res.status(201).json({ category: categoryOut(cat.toObject(), fy, new Map()) });
});

router.post('/categories/import', async (req, res) => {
	const fy = fyParam(req.body?.fy, todayIST());
	const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
	if (!rows?.length) throw bad('Nothing to add.');
	if (rows.length > 300) throw bad('Add at most 300 categories at a time.');
	// Check every row first, so a bad row changes nothing.
	const clean = rows.map((r, i) => {
		const name = cleanName(r?.name);
		if (!name) throw bad(`Row ${i + 1} has no name.`);
		try {
			return {
				name, key: nameKey(name),
				monthly: money(r.monthly, 'monthly budget', { allowBlank: true }),
				yearly: money(r.yearly, 'yearly budget', { allowBlank: true }),
				type: typeParam(r.type === '' || r.type === null ? undefined : r.type),
				inflation: r.inflation === undefined ? undefined : Boolean(r.inflation),
			};
		} catch (err) {
			throw bad(`Row ${i + 1} (${name}): ${err.message}`);
		}
	});
	let added = 0;
	let updated = 0;
	let order = await nextOrder(req);
	for (const r of clean) {
		let cat = await Category.findOne(mine(req, { nameKey: r.key }));
		if (cat) updated += 1;
		else {
			cat = new Category({ ...mine(req), name: r.name, nameKey: r.key, order: order++ });
			added += 1;
		}
		setType(cat, r.type);
		if (r.inflation !== undefined) cat.inflation = r.inflation;
		if (r.monthly !== null || r.yearly !== null) setBudget(cat, { monthly: r.monthly, yearly: r.yearly }, fy);
		await cat.save();
	}
	res.json({ added, updated, ...(await categoryList(req, fy)) });
});

router.post('/categories/order', async (req, res) => {
	const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
	if (!ids) throw bad('Send the categories in order.');
	await Promise.all(ids.map((id, i) => Category.updateOne(mine(req, { _id: id }), { $set: { order: i + 1 } })));
	res.json({ ok: true });
});

async function myCategory(req) {
	const cat = await Category.findOne(mine(req, { _id: req.params.id }));
	if (!cat) throw notFound('Category');
	return cat;
}

router.put('/categories/:id', async (req, res) => {
	const body = req.body || {};
	const cat = await myCategory(req);
	if (body.name !== undefined) {
		const name = cleanName(body.name);
		if (!name) throw bad('Enter a category name.', 'name');
		if (await Category.exists(mine(req, { nameKey: nameKey(name), _id: { $ne: cat._id } }))) throw new ApiError(409, 'DUPLICATE', `"${name}" already exists.`, { field: 'name' });
		cat.name = name;
		cat.nameKey = nameKey(name);
	}
	setType(cat, typeParam(body.type));
	const day = dayParam(body.deductionDay);
	if (day) cat.deductionDay = day;
	if (body.inflation !== undefined) cat.inflation = Boolean(body.inflation);
	const fy = fyParam(body.fy, todayIST());
	setBudget(cat, body, fy);
	await cat.save();
	res.json({ category: categoryOut(cat.toObject(), fy, await expenseCounts(req)) });
});

router.delete('/categories/:id', async (req, res) => {
	const cat = await myCategory(req);
	const used = await Expense.countDocuments(mine(req, { categoryId: cat._id }));
	if (!used) {
		await cat.deleteOne();
		return res.json({ result: 'deleted' });
	}
	// Its expenses keep their category, so old dashboards still add up.
	cat.archivedFrom = todayIST().slice(0, 7);
	await cat.save();
	return res.json({ result: 'archived', expenseCount: used });
});

router.post('/categories/:id/restore', async (req, res) => {
	const cat = await myCategory(req);
	cat.archivedFrom = null;
	await cat.save();
	res.json({ ok: true });
});

// ---------- expenses ----------

async function expenseFields(req, today, keepCategoryId = null) {
	const body = req.body || {};
	const date = String(body.date ?? '').trim();
	if (!isDate(date)) throw bad('Pick the date.', 'date');
	if (date > today) throw bad('The date cannot be after today.', 'date');
	const amount = money(body.amount, 'amount', { positive: true });
	const categoryId = String(body.categoryId ?? '');
	const cat = categoryId ? await Category.findOne(mine(req, { _id: categoryId })).lean().catch(() => null) : null;
	if (!cat) throw bad('Pick a category.', 'categoryId');
	if (cat.archivedFrom && String(cat._id) !== keepCategoryId) throw bad(`"${cat.name}" is archived. Pick another category.`, 'categoryId');
	const note = String(body.note ?? '').trim();
	if (note.length > 500) throw bad('Keep the note under 500 characters.', 'note');
	return { date, amount, categoryId: cat._id, note };
}

function expenseOut(e, cats) {
	const c = cats.get(String(e.categoryId));
	return {
		id: String(e._id), date: e.date, amount: e.amount, note: e.note || '', auto: Boolean(e.auto),
		categoryId: String(e.categoryId), category: c?.name || '', type: c?.type === 'fixed' ? 'fixed' : 'variable',
		createdAt: e.createdAt, updatedAt: e.updatedAt,
	};
}

const categoryMap = async (req) => new Map((await Category.find(mine(req), { name: 1, type: 1 }).lean()).map((c) => [String(c._id), c]));

async function myExpense(req) {
	const e = await Expense.findOne(mine(req, { _id: req.params.id }));
	if (!e) throw notFound('Expense');
	return e;
}

router.get('/expenses', async (req, res) => {
	const { from, to, categoryId, q } = req.query;
	const filter = mine(req);
	if (from || to) {
		filter.date = {};
		if (from) { if (!isDate(from)) throw bad('Bad from date.'); filter.date.$gte = from; }
		if (to) { if (!isDate(to)) throw bad('Bad to date.'); filter.date.$lte = to; }
	}
	if (categoryId) filter.categoryId = categoryId;
	if (q && String(q).trim()) filter.note = { $regex: String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
	const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 5000);
	const [rows, sum, cats] = await Promise.all([
		Expense.find(filter).sort({ date: -1, createdAt: -1 }).limit(limit).lean(),
		Expense.aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }]),
		categoryMap(req),
	]);
	res.json({
		expenses: rows.map((e) => expenseOut(e, cats)),
		total: round2(sum[0]?.total || 0),
		count: sum[0]?.count || 0,
		limited: (sum[0]?.count || 0) > rows.length,
	});
});

router.post('/expenses', async (req, res) => {
	const fields = await expenseFields(req, todayIST());
	const e = await Expense.create({ ...mine(req), ...fields });
	res.status(201).json({ expense: expenseOut(e.toObject(), await categoryMap(req)) });
});

router.put('/expenses/:id', async (req, res) => {
	const e = await myExpense(req);
	Object.assign(e, await expenseFields(req, todayIST(), String(e.categoryId)));
	await e.save();
	res.json({ expense: expenseOut(e.toObject(), await categoryMap(req)) });
});

router.delete('/expenses/:id', async (req, res) => {
	const e = await myExpense(req);
	await e.deleteOne();
	res.json({ ok: true });
});

// ---------- salary ----------

function salaryFields(body) {
	const month = String(body?.month ?? '').trim();
	if (!isMonth(month)) throw bad('Pick the month.', 'month');
	const amount = money(body?.amount, 'amount', { positive: true });
	const note = String(body?.note ?? '').trim().slice(0, 200) || 'Salary';
	return { month, amount, note };
}

const salaryOut = (x) => ({ id: String(x._id), month: x.month, amount: x.amount, note: x.note || 'Salary' });

router.get('/salary', async (req, res) => {
	const fy = fyParam(req.query.fy, todayIST());
	const months = monthsOfFy(fy);
	const rows = await Salary.find(mine(req, { month: { $gte: months[0], $lte: months[11] } })).sort({ month: 1, createdAt: 1 }).lean();
	const byMonth = months.map((m) => ({ month: m, total: round2(rows.filter((x) => x.month === m).reduce((s, x) => s + x.amount, 0)) }));
	// The latest month with salary before this year, to suggest the first figure.
	const before = await Salary.findOne(mine(req, { month: { $lt: months[0] } })).sort({ month: -1 }).lean();
	res.json({
		fy, fyLabel: fyLabel(fy), entries: rows.map(salaryOut), byMonth,
		total: round2(rows.reduce((s, x) => s + x.amount, 0)),
		lastBefore: before ? salaryOut(before) : null,
	});
});

router.post('/salary', async (req, res) => {
	const x = await Salary.create({ ...mine(req), ...salaryFields(req.body) });
	res.status(201).json({ entry: salaryOut(x) });
});

router.put('/salary/:id', async (req, res) => {
	const x = await Salary.findOne(mine(req, { _id: req.params.id }));
	if (!x) throw notFound('Salary entry');
	Object.assign(x, salaryFields(req.body));
	await x.save();
	res.json({ entry: salaryOut(x) });
});

router.delete('/salary/:id', async (req, res) => {
	const r = await Salary.deleteOne(mine(req, { _id: req.params.id }));
	if (!r.deletedCount) throw notFound('Salary entry');
	res.json({ ok: true });
});

// ---------- dashboard ----------

router.get('/dashboard', async (req, res) => {
	const today = todayIST();
	const period = periodOf(req.query, today);
	const [categories, expenses, salaries] = await Promise.all([
		Category.find(mine(req)).lean(),
		Expense.find(mine(req, { date: { $gte: period.previous.from, $lte: period.to } }), { date: 1, amount: 1, categoryId: 1, note: 1, auto: 1 }).lean(),
		Salary.find(mine(req, { month: { $gte: period.months[0], $lte: period.months[period.months.length - 1] } }), { month: 1, amount: 1 }).lean(),
	]);
	res.json({ today, ...buildDashboard({ categories, expenses, salaries, period, today }) });
});

router.use(errorHandler);

export default router;

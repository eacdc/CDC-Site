/**
 * Expense Tracker API on an in-memory MongoDB: mobile sign-in, each number's
 * own data, categories and budgets (type, inflation, import), expenses,
 * salary, the dashboard. Run with `npm run test:expenses`.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server-core';

process.env.JWT_SECRET ||= 'test-secret';

let mongo;
let server;
let base;
let closeExpenses;
let todayIST;
let fyOf;

before(async () => {
	mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
	process.env.MONGODB_URI_EXPENSES = mongo.getUri();
	process.env.EXPENSE_DB_NAME = 'expenses-test';
	({ closeExpenses } = await import('./db.js'));
	({ todayIST, fyOf } = await import('./periods.js'));
	const { default: router } = await import('./routes.js');
	const app = express();
	app.use(express.json());
	app.use('/api/expenses', router);
	server = app.listen(0);
	base = `http://127.0.0.1:${server.address().port}/api/expenses`;
});

after(async () => {
	server?.close();
	await closeExpenses?.();
	await mongo?.stop();
});

function client(token = '') {
	const call = async (method, path, body) => {
		const res = await fetch(base + path, {
			method,
			headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, body: await res.json() };
	};
	return {
		get: (p) => call('GET', p),
		post: (p, b) => call('POST', p, b ?? {}),
		put: (p, b) => call('PUT', p, b),
		del: (p) => call('DELETE', p),
	};
}

async function signIn(mobile, name) {
	const r = await client().post('/auth/login', { mobile, name });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return { c: client(r.body.token), user: r.body.user };
}

test('the whole flow', async () => {
	const today = todayIST();
	const month = today.slice(0, 7);
	const fy = fyOf(today);

	// Sign-in by mobile only; the same number in another form is the same tracker.
	assert.equal((await client().get('/session')).status, 401);
	assert.equal((await client().post('/auth/login', { mobile: '12345' })).body.field, 'mobile');
	const { c: me, user } = await signIn('+91 98300 12345', 'Test Person');
	assert.equal(user.mobile, '9830012345');
	const again = await signIn('09830012345');
	assert.equal(again.user.id, user.id);
	assert.equal(again.user.name, 'Test Person'); // a blank name keeps the old one
	const s = (await me.get('/session')).body;
	assert.equal(s.today, today);
	assert.equal(s.inflationRate, 0.1);

	// Categories with type and inflation.
	const loan = (await me.post('/categories', { name: 'Loan EMI', type: 'fixed', monthly: '20,000' })).body.category;
	assert.equal(loan.type, 'fixed');
	assert.equal(loan.inflation, false);
	const food = (await me.post('/categories', { name: 'Food', monthly: 10000, inflation: true })).body.category;
	assert.equal(food.type, 'variable');
	assert.equal((await me.post('/categories', { name: 'food' })).status, 409);
	assert.equal((await me.post('/categories', { name: 'X', type: 'weekly' })).body.field, 'type');

	// Next year: Food grows 10%, Loan stays.
	let next = (await me.get(`/categories?fy=${fy + 1}`)).body;
	assert.equal(next.categories.find((c) => c.name === 'Food').budget.monthly, 11000);
	assert.equal(next.categories.find((c) => c.name === 'Food').growth, 1.1);
	assert.equal(next.categories.find((c) => c.name === 'Loan EMI').budget.monthly, 20000);
	assert.deepEqual(next.totals.fixed, { monthly: 20000, yearly: 240000 });
	await me.put(`/categories/${loan.id}`, { inflation: true, type: 'fixed' });
	next = (await me.get(`/categories?fy=${fy + 1}`)).body;
	assert.equal(next.categories.find((c) => c.name === 'Loan EMI').budget.monthly, 22000);
	await me.put(`/categories/${loan.id}`, { inflation: false });

	// Pasted list: new names added, existing ones get this year's budget.
	const imp = await me.post('/categories/import', { fy, rows: [
		{ name: 'food', monthly: '12,000' },
		{ name: 'Rent', monthly: 2000, type: 'Fixed' },
		{ name: 'Gifts', monthly: '₹300' },
	] });
	assert.equal(imp.status, 200, JSON.stringify(imp.body));
	assert.deepEqual([imp.body.added, imp.body.updated], [2, 1]);
	assert.equal(imp.body.categories.find((c) => c.name === 'Food').budget.monthly, 12000);
	assert.equal(imp.body.categories.find((c) => c.name === 'Rent').type, 'fixed');
	assert.equal(imp.body.totals.monthly, 34300);
	const badImport = await me.post('/categories/import', { fy, rows: [{ name: 'Fine', monthly: 1 }, { name: 'Broken', monthly: 'abc' }] });
	assert.equal(badImport.status, 400);
	assert.match(badImport.body.error, /Row 2 \(Broken\)/);
	assert.equal((await me.get('/categories')).body.categories.some((c) => c.name === 'Fine'), false); // nothing added

	// Fixed categories: this month's budget is added automatically on the deduction day (the 1st by default).
	const autos = async () => (await me.get(`/expenses?from=${month}-01`)).body.expenses.filter((e) => e.auto);
	let auto = await autos();
	assert.deepEqual(auto.map((e) => [e.category, e.amount, e.date]).sort(), [['Loan EMI', 20000, `${month}-01`], ['Rent', 2000, `${month}-01`]]);
	assert.equal((await me.get(`/expenses?from=${month}-01`)).body.expenses.filter((e) => e.auto).length, 2); // not made twice
	// It can be edited like any other expense and stays marked automatic.
	const rentAuto = auto.find((e) => e.category === 'Rent');
	const edited = (await me.put(`/expenses/${rentAuto.id}`, { date: rentAuto.date, categoryId: rentAuto.categoryId, amount: 2100, note: 'Rent' })).body.expense;
	assert.deepEqual([edited.amount, edited.auto], [2100, true]);
	// A deleted one is not made again.
	await me.del(`/expenses/${rentAuto.id}`);
	auto = await autos();
	assert.deepEqual(auto.map((e) => e.category), ['Loan EMI']);
	// Deduction day.
	assert.equal((await me.put(`/categories/${loan.id}`, { deductionDay: 32 })).body.field, 'deductionDay');
	assert.equal((await me.put(`/categories/${loan.id}`, { deductionDay: 5 })).body.category.deductionDay, 5);
	assert.equal((await autos()).length, 1); // this month is already done

	// Expenses.
	assert.equal((await me.post('/expenses', { date: today, categoryId: food.id, amount: 0 })).body.field, 'amount');
	assert.equal((await me.post('/expenses', { date: '2999-01-01', categoryId: food.id, amount: 5 })).body.field, 'date');
	const e1 = (await me.post('/expenses', { date: today, categoryId: food.id, amount: 1500.255, note: 'Vegetables' })).body.expense;
	assert.equal(e1.amount, 1500.26);
	assert.equal(e1.category, 'Food');
	await me.post('/expenses', { date: today, categoryId: loan.id, amount: 20000 }); // counts on top of the automatic one
	assert.equal((await me.put(`/expenses/${e1.id}`, { date: today, categoryId: food.id, amount: 1600, note: 'Vegetables' })).status, 200);
	const list = (await me.get(`/expenses?from=${month}-01&q=veg`)).body;
	assert.equal(list.count, 1);
	assert.equal(list.total, 1600);

	// Salary.
	assert.equal((await me.post('/salary', { month: '2026-13', amount: 5 })).body.field, 'month');
	const sal = (await me.post('/salary', { month, amount: '80,000' })).body.entry;
	assert.equal(sal.note, 'Salary');
	await me.post('/salary', { month, amount: 10000, note: 'Bonus' });
	const salList = (await me.get(`/salary?fy=${fy}`)).body;
	assert.equal(salList.total, 90000);
	assert.equal(salList.byMonth.find((m) => m.month === month).total, 90000);
	await me.put(`/salary/${sal.id}`, { month, amount: 85000 });

	// Dashboard.
	const d = (await me.get('/dashboard?view=month')).body;
	assert.equal(d.totals.budget, 34300);
	assert.equal(d.totals.spent, 41600); // 1,600 food + 20,000 automatic + 20,000 typed in
	assert.equal(d.totals.salary, 95000);
	assert.equal(d.totals.saved, 53400);
	assert.equal(d.byType.fixed.spent, 40000);
	assert.equal(d.byType.variable.budget, 12300);

	// Another number sees none of it and cannot touch it.
	const { c: other } = await signIn('9123456780');
	assert.equal((await other.get('/categories')).body.categories.length, 0);
	assert.equal((await other.get('/expenses')).body.count, 0);
	assert.equal((await other.get('/dashboard?view=month')).body.totals.salary, 0);
	assert.equal((await other.put(`/expenses/${e1.id}`, { date: today, categoryId: food.id, amount: 1 })).status, 404);
	assert.equal((await other.del(`/categories/${food.id}`)).status, 404);
	assert.equal((await other.del(`/salary/${sal.id}`)).status, 404);
	assert.equal((await other.post('/expenses', { date: today, categoryId: food.id, amount: 1 })).body.field, 'categoryId');
	// Same category name is fine for another number.
	assert.equal((await other.post('/categories', { name: 'Food' })).status, 201);

	// Delete: unused category goes; used one is archived and leaves the pickers.
	const gifts = imp.body.categories.find((c) => c.name === 'Gifts');
	assert.equal((await me.del(`/categories/${gifts.id}`)).body.result, 'deleted');
	assert.equal((await me.del(`/categories/${loan.id}`)).body.result, 'archived');
	assert.equal((await me.post('/expenses', { date: today, categoryId: loan.id, amount: 10 })).body.field, 'categoryId');
	assert.equal((await me.post(`/categories/${loan.id}/restore`)).status, 200);

	assert.equal((await me.del(`/expenses/${e1.id}`)).status, 200);
	assert.equal((await me.del(`/salary/${sal.id}`)).status, 200);
	assert.equal((await me.get(`/salary?fy=${fy}`)).body.total, 10000);
});

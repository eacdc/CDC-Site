/**
 * Expense Tracker MongoDB connection and models.
 *
 * Its own connection (MONGODB_URI_EXPENSES, falling back to MONGODB_URI) and
 * its own database (EXPENSE_DB_NAME), like the Maintenance Module, so it can be
 * backed up, restored or moved without touching anything else.
 *
 * Every category, expense and salary entry belongs to one user (userId): each
 * mobile number has its own tracker and sees nothing of anyone else's.
 *
 * `ready()` connects once and registers the models. Every route awaits it first.
 */

import mongoose from 'mongoose';
import { mongoUri, dbName, CATEGORY_TYPES } from './config.js';
import { ApiError } from './errors.js';

const { Schema } = mongoose;

const userSchema = new Schema({
	mobile: { type: String, required: true, unique: true },
	name: { type: String, default: '' },
	/** Bumped to sign out every device. */
	tokenVersion: { type: Number, default: 0 },
	lastLoginAt: { type: Date, default: null },
}, { timestamps: true, collection: 'ex_users' });

/**
 * A category's budget typed for one financial year (fy = the year April falls in).
 * Either figure may be null; the other is worked out from it (periods.js).
 * A later year with no row uses the latest earlier row, plus 10% a year when
 * the category has inflation impact.
 */
const budgetSchema = new Schema({
	fy: { type: Number, required: true },
	monthly: { type: Number, default: null },
	yearly: { type: Number, default: null },
	setAt: Date,
}, { _id: false });

const categorySchema = new Schema({
	userId: { type: Schema.Types.ObjectId, required: true, index: true },
	name: { type: String, required: true },
	nameKey: { type: String, required: true },
	type: { type: String, enum: CATEGORY_TYPES, default: 'variable' },
	/** Budget grows by INFLATION_RATE every financial year after the year it was typed for. */
	inflation: { type: Boolean, default: false },
	order: { type: Number, default: 0 },
	budgets: { type: [budgetSchema], default: [] },
	/**
	 * A category with expenses is never deleted, only archived: it leaves the
	 * pickers and budgets from this month (YYYY-MM) on, and old months still show it.
	 */
	archivedFrom: { type: String, default: null },
	/**
	 * Fixed categories only: on this day of every month (the last day in a
	 * shorter month) the month's budget is added as an expense automatically.
	 */
	deductionDay: { type: Number, default: 1, min: 1, max: 31 },
	/** First month (YYYY-MM) of automatic entries: the month it became fixed. */
	autoFrom: { type: String, default: null },
	/** Months already given their automatic entry, so a deleted one is not made again. */
	autoDone: { type: [String], default: [] },
}, { timestamps: true, collection: 'ex_categories' });
categorySchema.index({ userId: 1, nameKey: 1 }, { unique: true });

const expenseSchema = new Schema({
	userId: { type: Schema.Types.ObjectId, required: true },
	/** YYYY-MM-DD, the day the money was spent. */
	date: { type: String, required: true },
	categoryId: { type: Schema.Types.ObjectId, required: true },
	amount: { type: Number, required: true },
	note: { type: String, default: '' },
	/** Made automatically for a fixed category on its deduction day (can be edited or deleted like any other). */
	auto: { type: Boolean, default: false },
}, { timestamps: true, collection: 'ex_expenses' });
expenseSchema.index({ userId: 1, date: -1 });
expenseSchema.index({ userId: 1, categoryId: 1 });

/** Money in for a month: salary, and anything else (bonus...) as its own entry. */
const salarySchema = new Schema({
	userId: { type: Schema.Types.ObjectId, required: true },
	/** YYYY-MM */
	month: { type: String, required: true },
	amount: { type: Number, required: true },
	note: { type: String, default: 'Salary' },
}, { timestamps: true, collection: 'ex_salary' });
salarySchema.index({ userId: 1, month: -1 });

export let User = null;
export let Category = null;
export let Expense = null;
export let Salary = null;

let connection = null;
let connecting = null;

export async function ready() {
	if (connection?.readyState === 1 && User) return;
	if (connecting) return connecting;
	const uri = mongoUri();
	if (!uri) throw new ApiError(500, 'NOT_CONFIGURED', 'The server has no MONGODB_URI_EXPENSES or MONGODB_URI set.');
	connecting = (async () => {
		connection = await mongoose.createConnection(uri, { dbName: dbName() }).asPromise();
		User = connection.model('ExUser', userSchema);
		Category = connection.model('ExCategory', categorySchema);
		Expense = connection.model('ExExpense', expenseSchema);
		Salary = connection.model('ExSalary', salarySchema);
		await Promise.all([User, Category, Expense, Salary].map((m) => m.init()));
	})();
	try {
		await connecting;
	} catch (err) {
		connection = null;
		User = null;
		throw err;
	} finally {
		connecting = null;
	}
}

export async function closeExpenses() {
	const c = connection;
	connection = null;
	User = null;
	Category = null;
	Expense = null;
	Salary = null;
	if (c) await c.close();
}

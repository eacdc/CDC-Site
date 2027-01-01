/** The activity log, for the super admin. */

import { ready, Activity } from './db.js';
import { ApiError } from './errors.js';

const PAGE = 50;
export const KINDS = {
	question: 'Questions',
	'sign-in': 'Sign-ins',
	'sign-in-locked': 'Locked sign-ins',
	'user-added': 'Users added',
	'user-changed': 'Users changed',
	'pin-changed': 'PIN changes',
};

/** Newest first. `days` back from now; `before` is the `at` of the last row already shown. */
export async function listActivity({ userId, kind, days, before } = {}) {
	await ready();
	const filter = {};
	if (userId) filter['user.id'] = String(userId);
	if (kind) {
		if (!KINDS[String(kind)]) throw new ApiError(400, 'VALIDATION_FAILED', 'Unknown kind of activity.');
		filter.kind = String(kind);
	}
	const n = Number(days);
	if (days && !(Number.isInteger(n) && n > 0 && n <= 366)) throw new ApiError(400, 'VALIDATION_FAILED', 'Choose between 1 and 366 days.');
	const since = new Date(Date.now() - (n || 30) * 86400000);
	filter.at = { $gte: since };

	const until = before ? new Date(String(before)) : null;
	if (until && Number.isNaN(until.getTime())) throw new ApiError(400, 'VALIDATION_FAILED', 'Bad date.');
	const [rows, sums] = await Promise.all([
		Activity.find(until ? { ...filter, at: { $gte: since, $lt: until } } : filter).sort({ at: -1 }).limit(PAGE + 1).lean(),
		Activity.aggregate([
			{ $match: { ...filter, kind: kind ? filter.kind : 'question' } },
			{ $group: {
				_id: null,
				questions: { $sum: { $cond: [{ $eq: ['$kind', 'question'] }, 1, 0] } },
				failed: { $sum: { $cond: [{ $and: [{ $eq: ['$kind', 'question'] }, { $eq: ['$ok', false] }] }, 1, 0] } },
				costUsd: { $sum: '$costUsd' },
				unpriced: { $sum: { $cond: [{ $eq: ['$costUsd', null] }, 1, 0] } },
				people: { $addToSet: '$user.id' },
			} },
		]),
	]);
	const s = sums[0];
	return {
		rows: rows.slice(0, PAGE).map(({ _id, __v, ...r }) => ({ id: String(_id), ...r })),
		more: rows.length > PAGE,
		totals: { questions: s?.questions || 0, failed: s?.failed || 0, costUsd: s?.costUsd || 0, unpriced: s?.unpriced || 0, people: s?.people.length || 0 },
	};
}

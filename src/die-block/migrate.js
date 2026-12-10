/**
 * One-time changes to the portal's data, run by ready() after the starting
 * data. Each runs once: it is recorded in the collection `migrations`
 * ({ _id: <name>, at }), so an admin's later changes are never undone.
 */

import { utcnow, jsonable } from './db.js';

const STEPS = [
	{
		// Negative film came after positive film and is bought from the same vendors at the same
		// rates (Dec 2026): every positive film vendor gets negative film, with copies of its
		// positive film rate cards (an admin can change them later in Rate cards).
		name: 'neg_film_from_film',
		async run(d) {
			const vendors = await d.collection('vendors').find({ tool_types: 'film' }).toArray();
			let ticked = 0;
			let cards = 0;
			for (const v of vendors) {
				if (!(v.tool_types || []).includes('neg_film')) {
					await d.collection('vendors').updateOne({ _id: v._id }, { $addToSet: { tool_types: 'neg_film' } });
					ticked += 1;
				}
				if (await d.collection('rate_cards').findOne({ vendor_id: v._id, tool_type: 'neg_film' }, { projection: { _id: 1 } })) continue;
				const films = await d.collection('rate_cards').find({ vendor_id: v._id, tool_type: 'film' }).sort({ valid_from: 1 }).toArray();
				for (const { _id, ...rc } of films) {
					await d.collection('rate_cards').insertOne({ ...rc, tool_type: 'neg_film', copied_from_rate_card: _id, created_at: utcnow() });
					cards += 1;
				}
			}
			return { vendors_ticked: ticked, rate_cards_copied: cards };
		},
	},
];

export async function migrate(d) {
	for (const step of STEPS) {
		if (await d.collection('migrations').findOne({ _id: step.name })) continue;
		const result = await step.run(d);
		// a second server starting at the same moment may have done it too: the first record wins
		const done = await d.collection('migrations').updateOne({ _id: step.name }, { $setOnInsert: { at: utcnow(), result } }, { upsert: true });
		if (done.upsertedCount) {
			await d.collection('audit_log').insertOne({
				user_id: null, user_name: 'system', time: utcnow(), entity: 'migration', entity_id: step.name,
				action: 'run', before: null, after: jsonable(result),
			});
		}
	}
}

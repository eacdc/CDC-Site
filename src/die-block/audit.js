/** Every change is written to audit_log with who, when, and the record before and after. */

import { db, jsonable, utcnow } from './db.js';

export async function audit(user, entity, entityId, action, before = null, after = null) {
	await db().collection('audit_log').insertOne({
		user_id: user ? String(user._id) : null,
		user_name: user ? user.name : 'system',
		time: utcnow(),
		entity,
		entity_id: String(entityId),
		action,
		before: jsonable(before),
		after: jsonable(after),
	});
}

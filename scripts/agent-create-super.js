/**
 * Create the CDC AI Agent's first super admin, or give one a new PIN, from the
 * command line. Everyone else is added on the Users screen.
 *
 *   npm run agent:create-super -- --name "Full Name" --mobile 98XXXXXXXX
 *
 * It prints a first PIN, which has to be changed at the first sign-in. It
 * works on the database in .env (MONGODB_URI_AGENT or MONGODB_URI, AGENT_DB_NAME).
 */

import { randomInt } from 'node:crypto';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

dotenv.config({ path: join(dirname(fileURLToPath(import.meta.url)), '..', '.env') });

// A namespace import: the models are live bindings, null until ready().
const db = await import('../src/agent/db.js');
const { normaliseMobile, isValidMobile, isEasyPin, hashPin } = await import('../src/agent/auth.js');
const { SUPER_ROLE, PIN_LENGTH, dbName } = await import('../src/agent/config.js');

function arg(name) {
	const i = process.argv.indexOf(`--${name}`);
	return i > -1 ? process.argv[i + 1] : undefined;
}

const name = String(arg('name') || '').trim();
const mobile = normaliseMobile(arg('mobile'));
if (name.length < 2 || !isValidMobile(mobile)) {
	console.error('Usage: npm run agent:create-super -- --name "Full Name" --mobile 10-digit-number');
	process.exit(1);
}

let pin;
do pin = String(randomInt(10 ** PIN_LENGTH)).padStart(PIN_LENGTH, '0'); while (isEasyPin(pin));

await db.ready();
const existing = await db.User.findOne({ mobile });
if (existing && existing.role !== SUPER_ROLE) {
	console.error(`${existing.name} already uses this number with another role. Change the role on the Users screen instead.`);
	await db.closeAgent();
	process.exit(1);
}
await db.User.updateOne(
	{ mobile },
	{
		$set: { name, role: SUPER_ROLE, active: true, pinHash: await hashPin(pin), mustChangePin: true, failedTries: 0, lockedUntil: null },
		$inc: { tokenVersion: 1 },
	},
	{ upsert: true },
);
const user = await db.User.findOne({ mobile }).lean();
await db.Activity.create({
	kind: existing ? 'user-changed' : 'user-added', user: { id: 'script', name: 'command line' }, target: { id: String(user._id), name },
	changes: [existing ? { field: 'pin', from: '', to: 'reset' } : { field: 'role', from: '', to: 'Super admin' }],
});
console.log(`${existing ? 'New PIN for' : 'Created'} super admin ${name} in ${dbName()}. First PIN: ${pin}`);
await db.closeAgent();

/**
 * Create (or reset the PIN of) a Maintenance Module user from the command line.
 * Used once, for the first admin; after that, users are added in the module.
 *
 *   npm run maintenance:create-user -- --name "Manu Choudhury" --mobile 98XXXXXXXX --pin 1234 --role admin
 *
 * Roles: admin, management, coordinator, plant_head, engineer, operator, stores, purchase.
 * --plants PAN,AHM is needed for plant-bound roles (plant_head, engineer, operator, stores).
 * Running it again for an existing mobile resets that user's PIN and role.
 */

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

// A namespace import: the models are live bindings, null until ready().
const db = await import('../src/maintenance/db.js');
const { normaliseMobile, isValidMobile, isValidPin, hashPin } = await import('../src/maintenance/auth.js');
const { ROLE_CODES, ROLES, PLANT_CODES, dbName } = await import('../src/maintenance/config.js');

function arg(name) {
	const i = process.argv.indexOf(`--${name}`);
	return i > -1 ? process.argv[i + 1] : undefined;
}

const name = arg('name');
const mobile = normaliseMobile(arg('mobile'));
const pin = arg('pin');
const role = arg('role') || 'admin';
const plants = (arg('plants') || '').split(',').map((p) => p.trim().toUpperCase()).filter(Boolean);

if (!name || !isValidMobile(mobile) || !isValidPin(pin) || !ROLE_CODES.includes(role) || plants.some((p) => !PLANT_CODES.includes(p))) {
	console.error('Usage: --name "Full Name" --mobile 10-digit --pin 4-digit [--role admin] [--plants PAN,AHM]');
	console.error(`Roles: ${ROLE_CODES.join(', ')}`);
	process.exit(1);
}
if (!ROLES[role].allPlants && !plants.length) {
	console.error(`A ${role} needs --plants.`);
	process.exit(1);
}

await db.ready();
const existing = await db.User.findOne({ mobile });
if (existing) {
	existing.name = name;
	existing.role = role;
	existing.plants = plants;
	existing.pinHash = await hashPin(pin);
	existing.active = true;
	existing.failedTries = 0;
	existing.lockedUntil = null;
	existing.tokenVersion = (existing.tokenVersion || 0) + 1;
	await existing.save();
	console.log(`Updated ${name} (${role}) in ${dbName()}.`);
} else {
	await db.User.create({ name, mobile, pinHash: await hashPin(pin), role, plants, createdBy: { id: 'script', name: 'command line' } });
	console.log(`Created ${name} (${role}) in ${dbName()}.`);
}
await db.closeMaintenance();

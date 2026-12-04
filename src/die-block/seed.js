/**
 * Starting data, loaded on the first start (insert-if-missing):
 *
 * - the first admin, from DIE_BLOCK_ADMIN_EMAIL / DIE_BLOCK_ADMIN_PASSWORD;
 * - settings, vendors and rate cards from the starting-data file.
 *
 * This repository is public, so the business data (vendors, their rates and
 * GSTINs, the company's details, the dropdown lists) is not in the code. It is
 * a private JSON file read from DIE_BLOCK_SEED_FILE, by default the Render
 * Secret File /etc/secrets/die-block-seed.json:
 *
 *   { "settings":   { "tolerance_pct": 7, "company": {...}, "lists": {...}, ... },
 *     "vendors":    [ { "name", "aliases", "gstin", "state", "address", "email", "tool_types" } ],
 *     "rate_cards": [ { "vendor": "<vendor name>", "tool_type", "formula", "valid_from",
 *                       "rates", "boards", "special_items", "header_charges", "item_aliases" } ] }
 *
 * With no file the portal starts with the default settings below and no vendors;
 * the admin adds them on the Vendors and Rate cards screens.
 */

import { readFileSync, existsSync } from 'node:fs';
import { utcnow, jsonable } from './db.js';
import { adminLogin } from './config.js';
import { hashPassword } from './auth.js';

export const DEFAULT_SETTINGS = {
	tolerance_pct: 7.0,
	gst_pct: 18.0,
	home_state: '',
	company: { name: '', city: '', address: '', gstin: '' },
	lists: {
		machine: [],
		wood_size: [],
		board: [],
		pertinax: ['YES', 'NO'],
		nick: ['YES', 'NO'],
		emboss: ['YES', 'NO'],
		attached: ['PDF', 'PDF & MFG'],
		metal: [],
		block_thickness: [],
		plant: ['kolkata', 'ahmedabad'],
	},
};

export function seedFilePath() {
	return process.env.DIE_BLOCK_SEED_FILE || '/etc/secrets/die-block-seed.json';
}

/** The starting-data file, or null when there is none. A broken file is an error, not silently skipped. */
export function loadSeedFile(path = seedFilePath()) {
	if (!path || !existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (e) {
		throw new Error(`The portal's starting-data file ${path} could not be read: ${e.message}`);
	}
}

export async function seed(d, data = loadSeedFile()) {
	if ((await d.collection('settings').countDocuments({ _id: 'global' })) === 0) {
		const s = data?.settings || {};
		await d.collection('settings').insertOne({
			...structuredClone(DEFAULT_SETTINGS),
			...structuredClone(s),
			company: { ...DEFAULT_SETTINGS.company, ...(s.company || {}) },
			lists: { ...structuredClone(DEFAULT_SETTINGS.lists), ...(s.lists || {}) },
			_id: 'global',
		});
	}

	const admin = adminLogin();
	if (admin.email && admin.password && (await d.collection('users').countDocuments({})) === 0) {
		const u = { name: 'Admin', email: admin.email, password_hash: await hashPassword(admin.password), roles: ['admin'], active: true, created_at: utcnow() };
		const r = await d.collection('users').insertOne(u);
		await d.collection('audit_log').insertOne({
			user_id: null, user_name: 'system', time: utcnow(), entity: 'user', entity_id: String(r.insertedId),
			action: 'create_first_admin', before: null, after: jsonable(u),
		});
	}

	if (data?.vendors?.length && (await d.collection('vendors').countDocuments({})) === 0) {
		for (const v of data.vendors) {
			await d.collection('vendors').insertOne({
				gstin: '', address: '', email: '', state: '', aliases: [], tool_types: [], ...structuredClone(v), active: v.active ?? true, created_at: utcnow(),
			});
		}
	}

	if (data?.rate_cards?.length && (await d.collection('rate_cards').countDocuments({})) === 0) {
		for (const { vendor, ...rc } of data.rate_cards) {
			const v = await d.collection('vendors').findOne({ name: vendor });
			if (!v) continue;
			await d.collection('rate_cards').insertOne({
				boards: {}, special_items: [], header_charges: [], item_aliases: {}, tolerance_pct: null,
				...structuredClone(rc), vendor_id: v._id, valid_from: rc.valid_from || '2026-11-01', valid_to: null, created_at: utcnow(),
			});
		}
	}
}

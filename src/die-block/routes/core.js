/**
 * Sign-in, users, vendors, settings, rate cards, the audit log and file downloads.
 * Paths are relative to /api/die-block.
 */

import { Router } from 'express';
import multer from 'multer';
import { db, oid, jsonable, utcnow } from '../db.js';
import { h, ApiError } from '../errors.js';
import { audit } from '../audit.js';
import { requireRole, login, issueSession, issueLinkToken, publicUser, hashPassword, loginId, needsPassword } from '../auth.js';
import { parse, z, isoDate, addDays } from '../validate.js';
import { ROLES, TOOL_TYPES, TOOL_LABELS, NO_RATE_CARD_TYPES, FORMULAS, MAX_FILE_BYTES } from '../config.js';
import { saveFile, loadFile, sendBytes } from '../files.js';

const router = Router();
const admin = requireRole('admin');
export const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES } });

/** POST /auth/login: the one route that needs no sign-in (mounted before authenticate). */
export const loginHandler = h(async (req, res) => {
	const body = parse(z.object({ email: z.string(), password: z.string() }), req.body);
	const user = await login(body.email, body.password);
	await audit(user, 'user', user._id, 'login');
	res.json(issueSession(user));
});

// ---------- sign-in ----------

router.get('/auth/me', (req, res) => res.json(publicUser(req.user)));
router.get('/auth/link-token', (req, res) => res.json(issueLinkToken(req.user)));
router.post('/auth/logout', (req, res) => res.json({ ok: true }));

// ---------- users ----------

const roles = z.array(z.enum(ROLES)).transform((v) => [...new Set(v)].sort());
/** The login: an email address, or a name for staff who have none. */
const email = z.string().transform(loginId).pipe(z.string()
	.min(2, 'give a name or an email address')
	.max(80)
	.regex(/^(?:[^@\s]+@[^@\s]+\.[^@\s]+|[^@]+)$/, 'not an email address'));

router.get('/users', admin, h(async (req, res) => {
	const users = await db().collection('users').find().sort({ name: 1 }).toArray();
	res.json(users.map(publicUser));
}));

router.post('/users', admin, h(async (req, res) => {
	const body = parse(z.object({ name: z.string().trim().min(1), email, password: z.string().default(''), roles }), req.body);
	if (await db().collection('users').findOne({ email: body.email })) throw new ApiError(409, 'A user with this login name or email exists');
	const u = { name: body.name, email: body.email, roles: body.roles, active: true, created_at: utcnow() };
	if (needsPassword(u)) {
		if (body.password.length < 8) throw new ApiError(422, 'An admin needs a password of at least 8 characters');
		u.password_hash = await hashPassword(body.password);
	}
	u._id = (await db().collection('users').insertOne(u)).insertedId;
	await audit(req.user, 'user', u._id, 'create', null, u);
	res.json(publicUser(u));
}));

router.patch('/users/:id', admin, h(async (req, res) => {
	const body = parse(z.object({
		name: z.string().trim().min(1).nullish(),
		roles: roles.nullish(),
		active: z.boolean().nullish(),
		password: z.string().nullish(),
	}), req.body);
	const users = db().collection('users');
	const before = await users.findOne({ _id: oid(req.params.id, 'User not found') });
	if (!before) throw new ApiError(404, 'User not found');
	const patch = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== undefined));
	if ('password' in patch) {
		if (patch.password.length < 8) throw new ApiError(422, 'Password must be at least 8 characters');
		patch.password_hash = await hashPassword(patch.password);
		delete patch.password;
		patch.token_version = (before.token_version || 0) + 1;
	}
	if (String(before._id) === String(req.user._id) && (!(patch.roles || ['admin']).includes('admin') || patch.active === false)) {
		throw new ApiError(422, 'You cannot remove your own admin role or deactivate yourself');
	}
	if (needsPassword({ roles: patch.roles || before.roles }) && !before.password_hash && !patch.password_hash) {
		throw new ApiError(422, 'Set a password for this user before making them an admin');
	}
	await users.updateOne({ _id: before._id }, { $set: patch });
	const after = await users.findOne({ _id: before._id });
	await audit(req.user, 'user', before._id, 'update', before, after);
	res.json(publicUser(after));
}));

// ---------- vendors ----------

const vendorBody = z.object({
	name: z.string().trim().min(1),
	aliases: z.array(z.string()).default([]),
	address: z.string().default(''),
	gstin: z.string().default(''),
	state: z.string().default(''),
	email: z.string().default(''),
	tool_types: z.array(z.string()).default([]),
	active: z.boolean().default(true),
});

router.get('/vendors', h(async (req, res) => {
	// formulas: how each tool type of the vendor is priced now, e.g. a cutting die by its rule or by the square inch
	const cards = new Map();
	for (const rc of await db().collection('rate_cards').find({ valid_to: null }, { projection: { vendor_id: 1, tool_type: 1, formula: 1 } }).toArray()) {
		const k = String(rc.vendor_id);
		cards.set(k, { ...cards.get(k), [rc.tool_type]: rc.formula });
	}
	const vendors = await db().collection('vendors').find().sort({ name: 1 }).toArray();
	res.json(vendors.map((v) => {
		const formulas = cards.get(String(v._id)) || {};
		return { ...jsonable(v), rate_cards: Object.keys(formulas), formulas };
	}));
}));

router.post('/vendors', admin, h(async (req, res) => {
	const body = parse(vendorBody, req.body);
	if (await db().collection('vendors').findOne({ name: body.name })) throw new ApiError(409, 'A vendor with this name exists');
	const v = { ...body, created_at: utcnow() };
	v._id = (await db().collection('vendors').insertOne(v)).insertedId;
	await audit(req.user, 'vendor', v._id, 'create', null, v);
	res.json(jsonable(v));
}));

router.put('/vendors/:id', admin, h(async (req, res) => {
	const body = parse(vendorBody, req.body);
	const vendors = db().collection('vendors');
	const before = await vendors.findOne({ _id: oid(req.params.id, 'Vendor not found') });
	if (!before) throw new ApiError(404, 'Vendor not found');
	await vendors.updateOne({ _id: before._id }, { $set: body });
	const after = await vendors.findOne({ _id: before._id });
	await audit(req.user, 'vendor', before._id, 'update', before, after);
	res.json(jsonable(after));
}));

// ---------- settings ----------

router.get('/settings', h(async (req, res) => {
	res.json(jsonable(await db().collection('settings').findOne({ _id: 'global' })));
}));

router.patch('/settings', admin, h(async (req, res) => {
	const body = parse(z.object({
		tolerance_pct: z.number().min(0).max(100).nullish(),
		lists: z.record(z.string(), z.array(z.string())).nullish(),
		company: z.record(z.string(), z.string()).nullish(),
	}), req.body);
	const settings = db().collection('settings');
	const before = await settings.findOne({ _id: 'global' });
	const patch = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== undefined));
	if (patch.lists) {
		const cleaned = Object.fromEntries(Object.entries(patch.lists).map(([k, v]) => [k, v.map((x) => x.trim()).filter(Boolean)]));
		patch.lists = { ...(before?.lists || {}), ...cleaned };
	}
	await settings.updateOne({ _id: 'global' }, { $set: patch }, { upsert: true });
	const after = await settings.findOne({ _id: 'global' });
	await audit(req.user, 'settings', 'global', 'update', before, after);
	res.json(jsonable(after));
}));

// ---------- rate cards ----------

/** The card in force on a date (YYYY-MM-DD). */
export async function rateCardFor(vendorId, toolType, on) {
	return db().collection('rate_cards').findOne(
		{ vendor_id: vendorId, tool_type: toolType, valid_from: { $lte: on }, $or: [{ valid_to: null }, { valid_to: { $gte: on } }] },
		{ sort: { valid_from: -1 } },
	);
}

router.get('/rate-cards', h(async (req, res) => {
	const q = req.query.vendor_id ? { vendor_id: oid(String(req.query.vendor_id)) } : {};
	const cards = await db().collection('rate_cards').find(q).sort({ tool_type: 1, valid_from: -1 }).toArray();
	res.json(cards.map(jsonable));
}));

router.post('/rate-cards', admin, h(async (req, res) => {
	// A rate change is a new card with a new start date; the current card is closed the
	// day before, so existing orders keep the estimate they were given.
	const body = parse(z.object({
		vendor_id: z.string(),
		tool_type: z.string(),
		formula: z.string(),
		valid_from: isoDate,
		rates: z.record(z.string(), z.number()),
		boards: z.record(z.string(), z.record(z.string(), z.number())).default({}),
		special_items: z.array(z.record(z.string(), z.any())).default([]),
		header_charges: z.array(z.record(z.string(), z.any())).default([]),
		item_aliases: z.record(z.string(), z.array(z.string())).default({}),
		tolerance_pct: z.number().min(0).max(100).nullish(),
	}), req.body);
	if (!TOOL_TYPES.includes(body.tool_type)) throw new ApiError(422, 'Unknown tool type');
	if (NO_RATE_CARD_TYPES.has(body.tool_type)) throw new ApiError(422, `${TOOL_LABELS[body.tool_type]} has no rate card`);
	if (!FORMULAS.includes(body.formula)) throw new ApiError(422, 'Unknown formula');
	const vid = oid(body.vendor_id, 'Vendor not found');
	const vendor = await db().collection('vendors').findOne({ _id: vid });
	if (!vendor) throw new ApiError(404, 'Vendor not found');
	const cards = db().collection('rate_cards');
	const current = await cards.findOne({ vendor_id: vid, tool_type: body.tool_type, valid_to: null });
	if (current) {
		if (current.valid_from >= body.valid_from) throw new ApiError(422, `The new card must start after the current one (${current.valid_from})`);
		await cards.updateOne({ _id: current._id }, { $set: { valid_to: addDays(body.valid_from, -1) } });
	}
	const doc = { ...body, tolerance_pct: body.tolerance_pct ?? null, vendor_id: vid, valid_to: null, created_at: utcnow(), created_by: req.user._id };
	doc._id = (await cards.insertOne(doc)).insertedId;
	await audit(req.user, 'rate_card', doc._id, 'create', current, doc);
	// a first card for a tool type means the vendor supplies it: offer the vendor on that order form
	if (!current && !(vendor.tool_types || []).includes(body.tool_type)) {
		await db().collection('vendors').updateOne({ _id: vid }, { $addToSet: { tool_types: body.tool_type } });
		await audit(req.user, 'vendor', vid, 'update', vendor, { ...vendor, tool_types: [...(vendor.tool_types || []), body.tool_type] });
	}
	res.json(jsonable(doc));
}));

// ---------- audit log ----------

router.get('/audit', h(async (req, res) => {
	const q = {};
	if (req.query.entity) q.entity = String(req.query.entity);
	if (req.query.entity_id) q.entity_id = String(req.query.entity_id);
	const limit = Math.min(Number(req.query.limit) || 200, 1000);
	const rows = await db().collection('audit_log').find(q, { projection: { before: 0, after: 0 } }).sort({ time: -1 }).limit(limit).toArray();
	res.json(rows.map(jsonable));
}));

// ---------- files ----------

router.get('/files/:id', h(async (req, res) => {
	const { doc, data } = await loadFile(req.params.id);
	sendBytes(res, data, doc.content_type, doc.original_name, String(req.query.inline ?? 'true') !== 'false');
}));

router.post('/files', requireRole('prepress'), upload.single('file'), h(async (req, res) => {
	// An extra file for an order (for example the MFG file). Stored as it is, not measured.
	if (!req.file) throw new ApiError(422, 'file: required');
	const doc = await saveFile(req.file.buffer, req.file.originalname || 'file', 'extra', req.file.mimetype || 'application/octet-stream', req.user);
	res.json({ file_id: String(doc._id), name: doc.original_name, size: doc.size });
}));

export default router;

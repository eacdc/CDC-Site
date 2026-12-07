/**
 * The module's own users (mobile + PIN). Admins and the coordinator manage
 * them; only an admin can make another admin or a management user.
 */

import bcrypt from 'bcryptjs';
import { ready, User, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { can, PRIVILEGED_ROLES, ROLES, VIEW_ONLY_ROLE, nameLoginKey } from '../config.js';
import { normaliseMobile, isValidMobile, hashPin, publicUser, issueToken } from '../auth.js';

function checkMobile(raw) {
	const m = normaliseMobile(raw);
	if (!isValidMobile(m)) throw new ApiError(400, 'VALIDATION_FAILED', 'Enter a 10-digit mobile number.');
	return m;
}

/** A view-only user's sign-in name, kept in the mobile field (config.nameLoginKey). */
async function viewerKey(name, selfId = null) {
	const key = nameLoginKey(name);
	if (!/[a-z]/.test(key)) throw new ApiError(400, 'VALIDATION_FAILED', 'A view-only user signs in with their name: it needs letters.');
	const other = await User.findOne({ mobile: key }, { _id: 1 }).lean();
	if (other && String(other._id) !== String(selfId)) throw new ApiError(409, 'DUPLICATE', 'A view-only user with this name already exists. Add a surname or initial.');
	return key;
}

function checkGrant(actor, role) {
	if (PRIVILEGED_ROLES.includes(role) && !can(actor.role, 'grantPrivileged')) {
		throw new ApiError(403, 'NOT_ALLOWED', `Only an admin can make a ${ROLES[role].label.toLowerCase()} user.`);
	}
}

function checkPlants(role, plants) {
	if (!ROLES[role].allPlants && !plants.length) {
		throw new ApiError(400, 'VALIDATION_FAILED', 'Choose at least one plant for this user.');
	}
}

export async function listUsers() {
	await ready();
	const rows = await User.find().sort({ active: -1, name: 1 }).lean();
	return { users: rows.map(publicUser) };
}

export async function createUser(actor, body) {
	await ready();
	checkGrant(actor, body.role);
	checkPlants(body.role, body.plants);
	let mobile;
	if (body.role === VIEW_ONLY_ROLE) {
		mobile = await viewerKey(body.name);
	} else {
		mobile = checkMobile(body.mobile);
		if (await User.exists({ mobile })) throw new ApiError(409, 'DUPLICATE', 'A user with this mobile number already exists.');
	}
	const u = await User.create({
		name: body.name,
		mobile,
		pinHash: await hashPin(body.pin),
		role: body.role,
		plants: body.plants,
		language: body.language,
		createdBy: { id: actor.id, name: actor.name },
		updatedBy: { id: actor.id, name: actor.name },
	});
	await audit({ user: actor, entity: 'user', entityId: u._id, action: 'created', note: `${u.name} (${ROLES[u.role].label})` });
	return publicUser(u);
}

export async function updateUser(actor, id, body) {
	await ready();
	const u = await User.findById(id);
	if (!u) throw new ApiError(404, 'UNKNOWN_USER', 'No such user.');
	// Editing an admin or management user is itself an admin job.
	checkGrant(actor, u.role);
	if (body.role) checkGrant(actor, body.role);
	if (String(u._id) === actor.id && (body.active === false || (body.role && body.role !== u.role))) {
		throw new ApiError(400, 'NOT_ALLOWED', 'You cannot change your own role or switch yourself off.');
	}
	const changes = [];
	const set = (field, value) => {
		if (value === undefined) return;
		const from = u[field];
		if (JSON.stringify(from) === JSON.stringify(value)) return;
		changes.push({ field, from, to: value });
		u[field] = value;
	};
	set('name', body.name);
	const role = body.role || u.role;
	if (role === VIEW_ONLY_ROLE) {
		// Signs in with the name: the key follows a renamed user.
		set('mobile', await viewerKey(u.name, u._id));
	} else if (body.mobile !== undefined || u.role === VIEW_ONLY_ROLE) {
		const mobile = checkMobile(body.mobile);
		if (mobile !== u.mobile && await User.exists({ mobile })) throw new ApiError(409, 'DUPLICATE', 'A user with this mobile number already exists.');
		set('mobile', mobile);
	}
	set('role', body.role);
	set('plants', body.plants);
	set('language', body.language);
	set('active', body.active);
	checkPlants(u.role, u.plants);
	let signOut = body.active === false;
	if (body.pin) {
		u.pinHash = await hashPin(body.pin);
		u.failedTries = 0;
		u.lockedUntil = null;
		changes.push({ field: 'pin', from: null, to: 'reset' });
		signOut = true;
	}
	if (!changes.length) return publicUser(u);
	if (signOut) u.tokenVersion = (u.tokenVersion || 0) + 1;
	u.updatedBy = { id: actor.id, name: actor.name };
	await u.save();
	await audit({ user: actor, entity: 'user', entityId: u._id, action: 'edited', changes });
	return publicUser(u);
}

export async function changeOwnPin(actor, currentPin, newPin) {
	await ready();
	const u = await User.findById(actor.id);
	if (!u || !(await bcrypt.compare(String(currentPin), u.pinHash))) {
		throw new ApiError(400, 'WRONG_PIN', 'Your current PIN is wrong.');
	}
	u.pinHash = await hashPin(newPin);
	u.tokenVersion = (u.tokenVersion || 0) + 1;
	await u.save();
	await audit({ user: actor, entity: 'user', entityId: u._id, action: 'pin-changed' });
	// Other devices are signed out; this one gets a fresh token.
	return issueToken(u);
}

export async function setOwnLanguage(actor, language) {
	await ready();
	await User.updateOne({ _id: actor.id }, { $set: { language } });
	return { language };
}

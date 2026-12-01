/**
 * CDC Maintenance Module configuration and fixed lists.
 *
 * Read env at call time rather than at import, because server.js loads .env
 * after its imports have been evaluated.
 *
 *   MONGODB_URI_MAINTENANCE   Mongo connection for the module. Falls back to
 *                             MONGODB_URI, so it can share the main cluster.
 *   MAINT_DB_NAME             Database name on that connection (default
 *                             "cdc-maintenance"). Point local testing at a
 *                             throwaway name such as "cdc-maintenance-dev".
 *   MAINT_SESSION_DAYS        How long a sign-in lasts (default 30). Operators
 *                             raise tickets from a phone at the machine, so a
 *                             daily sign-in would be the first thing they skip.
 *   MAINT_APP_URL             Where the module's screens are served. The QR
 *                             redirect (/m/:assetId) sends phones here.
 *   MAINT_QR_BASE_URL         What a printed QR code points at (default: this
 *                             backend's own /m/ path). Once labels are printed
 *                             this URL has to keep working, so it is kept apart
 *                             from MAINT_APP_URL: the screens can move, the
 *                             printed codes cannot.
 *
 * Tokens are signed with the backend's existing JWT_SECRET.
 */

/**
 * The module's plants. Panchla runs on the Kolkata ERP database (KOL), which
 * also still holds the old Tangra machines; Ahmedabad is AHM.
 */
export const PLANTS = {
	PAN: { code: 'PAN', name: 'Panchla', erpSite: 'KOL' },
	AHM: { code: 'AHM', name: 'Ahmedabad', erpSite: 'AHM' },
};
export const PLANT_CODES = Object.keys(PLANTS);

/**
 * Roles, as in the plan's "People and roles" table. `allPlants` roles see both
 * plants whatever plants their user record lists.
 */
export const ROLES = {
	admin: { label: 'Admin', allPlants: true },
	management: { label: 'Management', allPlants: true },
	coordinator: { label: 'Coordinator', allPlants: true },
	plant_head: { label: 'Plant head', allPlants: false },
	engineer: { label: 'Maintenance engineer', allPlants: false },
	operator: { label: 'Operator / supervisor', allPlants: false },
	stores: { label: 'Stores', allPlants: false },
	purchase: { label: 'Purchase / accounts', allPlants: true },
};
export const ROLE_CODES = Object.keys(ROLES);

/** Who may do what in the register. */
export const CAN = {
	editMachines: ['admin', 'coordinator'],
	/** Criticality is rated by Manu (plan, Decisions): admin and management only. */
	rateCriticality: ['admin', 'management'],
	manageUsers: ['admin', 'coordinator'],
	/** Roles only an admin may hand out. */
	grantPrivileged: ['admin'],
	editDepartments: ['admin', 'coordinator'],
};
export const PRIVILEGED_ROLES = ['admin', 'management'];

export function can(role, action) {
	return (CAN[action] || []).includes(role);
}

/** Machine status values from the plan. Only Running and Idle are set by hand. */
export const STATUSES = ['Running', 'Running with issue', 'Down', 'Under planned maintenance', 'Idle'];
export const MANUAL_STATUSES = ['Running', 'Idle'];

export const CRITICALITY = ['A', 'B', 'C'];

/** Broad kind, so utilities and support equipment can be filtered apart. */
export const KINDS = ['Production', 'Utility', 'Material handling', 'Support'];

export const LANGUAGES = ['en', 'hi', 'bn', 'gu'];

export const ASSET_ID_PATTERN = /^(PAN|AHM)-[A-Z]{2,4}-\d{3,4}$/;

export function mongoUri() {
	return process.env.MONGODB_URI_MAINTENANCE || process.env.MONGODB_URI || '';
}

export function dbName() {
	return (process.env.MAINT_DB_NAME || 'cdc-maintenance').trim();
}

export function sessionDays() {
	const d = Number(process.env.MAINT_SESSION_DAYS);
	return Number.isFinite(d) && d > 0 ? d : 30;
}

export function appUrl() {
	return (process.env.MAINT_APP_URL || 'http://localhost:5190').replace(/\/+$/, '');
}

/** Base URL a printed QR points at; the asset ID is appended. */
export function qrBaseUrl() {
	return (process.env.MAINT_QR_BASE_URL || 'https://cdcapi.onrender.com/m').replace(/\/+$/, '');
}

/** PIN tries before the account is locked, and for how long. */
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MINUTES = 15;

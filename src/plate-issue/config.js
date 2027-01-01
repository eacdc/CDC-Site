/**
 * Plate Issue Tool configuration.
 *
 *   PLATE_ISSUE_ALLOW_WRITES   "true" makes this tool the one place plates are
 *                              issued: its issues and cancels are saved, and the
 *                              Stock Issue Tool stops offering and accepting
 *                              plates. Anything else: every save here is a dry
 *                              run and the Stock Issue Tool still issues plates,
 *                              so there is never a time when neither can.
 *
 * Read at call time, because server.js loads .env after its imports.
 * Company, sign-in and database come from the Stock Issue Tool.
 */

/** ItemSubGroupMaster "Printing Plates", the same ID in both plants. */
export const PLATE_SUB_GROUP_ID = 27;

export const PLATE_POST_PROC = 'dbo.usp_PlateIssue_Post';

/** Department a plate issue is booked to when a store has no earlier plate issues. */
export const DEFAULT_DEPARTMENT_NAME = 'CTP';

export const HISTORY_MAX_DAYS = 93;

/** Why more plates than the job card are needed. OTHER needs a written remark. */
export const EXTRA_REASONS = [
	{ code: 'PREPRESS_FAULT', label: 'Prepress fault' },
	{ code: 'PLATE_DAMAGE', label: 'Plate damage' },
	{ code: 'REPRINT_OLD_DESTROYED', label: 'Reprint and old plate destroyed' },
	{ code: 'OUTPUT_ERROR', label: 'Plate output error' },
	{ code: 'MACHINE_CHANGE', label: 'Machine change' },
	{ code: 'OTHER', label: 'Other' },
];

export function reasonLabel(code) {
	return EXTRA_REASONS.find((r) => r.code === code)?.label ?? code ?? null;
}

export function plateWritesEnabled() {
	return (process.env.PLATE_ISSUE_ALLOW_WRITES ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase() === 'true';
}

/**
 * Die and Block Purchase Portal: configuration.
 *
 * Read env at call time, not at import, because server.js loads .env after
 * its imports have been evaluated.
 *
 *   MONGODB_URI_dieBlock     Mongo connection for the portal (own database, like
 *                            the maintenance module). Falls back to MONGODB_URI.
 *   DIE_BLOCK_DB_NAME        Database name (default "die-block-portal"). Point
 *                            local testing at a throwaway name.
 *   DIE_BLOCK_ADMIN_EMAIL    The first admin, made on the first start when the
 *   DIE_BLOCK_ADMIN_PASSWORD portal has no users yet.
 *   DIE_BLOCK_SEED_FILE      The private starting-data file (vendors, rate cards,
 *                            company, dropdown lists), read on the first start.
 *                            Default: the Render Secret File
 *                            /etc/secrets/die-block-seed.json. See seed.js.
 *   DIE_BLOCK_SESSION_HOURS  How long a sign-in lasts (default 12).
 *   DIE_BLOCK_LLM_MODEL      Model that reads bills (default claude-opus-5-5).
 *   ANTHROPIC_API_KEY        Shared with the rest of the backend.
 *   R2_ACCOUNT_ID, R2_BUCKET, R2_RW_ACCESS_KEY_ID, R2_RW_SECRET_ACCESS_KEY
 *                            Shared R2 bucket; the portal's files go under
 *                            "die-block/". With no R2_BUCKET, files go to
 *                            DIE_BLOCK_FILES_DIR (default ./data/die-block).
 *
 * Tokens are signed with the backend's JWT_SECRET.
 */

/**
 * Order types. The packaging ones (die, emboss_block, foil_block) are measured
 * from the PDF. The commercial ones and positive and negative films are priced per square
 * inch. EP has the same fields as a film but no fixed rate. Foil job work is a PO for foil stamping at an agreed rate per piece.
 * Each type is its own number series.
 */
export const PACKAGING_TYPES = ['die', 'emboss_block', 'foil_block'];
export const SQ_INCH_TYPES = ['com_die', 'com_emboss', 'com_foil', 'film', 'neg_film', 'ep'];
export const TOOL_TYPES = [...PACKAGING_TYPES, ...SQ_INCH_TYPES, 'foil_work'];
export const TOOL_LABELS = {
	die: 'Cutting die', emboss_block: 'Emboss block', foil_block: 'Foil block',
	com_die: 'Commercial die', com_emboss: 'Commercial emboss block', com_foil: 'Commercial foil block',
	film: 'Positive film', neg_film: 'Negative film', ep: 'EP', foil_work: 'Foil job work',
};
/** A type's label inside a sentence: 'cutting die', but 'EP' stays in capitals. */
export const toolWord = (t) => (t === 'ep' ? 'EP' : String(TOOL_LABELS[t] ?? t).toLowerCase());
/**
 * Types that can be ordered as a repeat: the same tool made again, keeping its
 * number (DIE-1234-R2, FILM-60-R1). Foil job work is a PO for work: its
 * "repeat" is a new PO with a new number, filled in from the old one
 * (copied_from), so it is not in this list.
 */
/**
 * Where the vendor drops the tool off, by plant: Kolkata has two units, so the
 * order must name one; Ahmedabad has one, filled in by itself.
 */
export const DROP_OFFS = { kolkata: ['Panchla', 'Tangra'], ahmedabad: ['Ahmedabad'] };
export const dropOffsFor = (plant) => DROP_OFFS[String(plant || '').trim().toLowerCase()] ?? [];

export const REPEAT_TYPES = ['die', 'emboss_block', 'foil_block', 'com_die', 'com_emboss', 'com_foil', 'film', 'neg_film', 'ep'];
/**
 * Types with no rate card. Foil job work is checked against the order's own agreed
 * amount. EP has no fixed rate: no tentative value, and its bills are held until
 * someone has looked at the amount and written a reason.
 */
export const NO_RATE_CARD_TYPES = new Set(['foil_work', 'ep']);
export const ROLES = ['prepress', 'coordinator', 'admin'];

export const FORMULA_DIE = 'die_rule_length';
export const FORMULA_BLOCK = 'block_piece_area';
export const FORMULA_PLATE = 'plate_extent';
export const FORMULA_SQ_INCH = 'per_sq_inch';
export const FORMULAS = [FORMULA_DIE, FORMULA_BLOCK, FORMULA_PLATE, FORMULA_SQ_INCH];

export function mongoUri() {
	return process.env.MONGODB_URI_dieBlock || process.env.MONGODB_URI_DIEBLOCK || process.env.MONGODB_URI || '';
}

export function dbName() {
	return (process.env.DIE_BLOCK_DB_NAME || 'die-block-portal').trim();
}

export function sessionHours() {
	const h = Number(process.env.DIE_BLOCK_SESSION_HOURS);
	return Number.isFinite(h) && h > 0 ? h : 12;
}

export function adminLogin() {
	return {
		email: (process.env.DIE_BLOCK_ADMIN_EMAIL || '').trim().toLowerCase(),
		password: process.env.DIE_BLOCK_ADMIN_PASSWORD || '',
	};
}

export function llmModel() {
	return (process.env.DIE_BLOCK_LLM_MODEL || 'claude-opus-5-5').trim();
}

export function llmApiKey() {
	return process.env.ANTHROPIC_API_KEY || '';
}

export function r2() {
	const account = (process.env.R2_ACCOUNT_ID || '').trim();
	return {
		bucket: (process.env.R2_BUCKET || '').trim(),
		endpoint: account ? `https://${account}.r2.cloudflarestorage.com` : '',
		accessKeyId: process.env.R2_RW_ACCESS_KEY_ID || '',
		secretAccessKey: process.env.R2_RW_SECRET_ACCESS_KEY || '',
	};
}

export function localFilesDir() {
	return process.env.DIE_BLOCK_FILES_DIR || './data/die-block';
}

/** Largest file the portal stores. */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;

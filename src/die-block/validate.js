/** Request body checks with zod; a failure is a 422 whose detail names the field. */

import { z } from 'zod';
import { ApiError } from './errors.js';

export { z };

export function parse(schema, body) {
	const r = schema.safeParse(body ?? {});
	if (r.success) return r.data;
	const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
	throw new ApiError(422, msg);
}

/** YYYY-MM-DD that is a real date. */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD').refine((s) => {
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, 'not a real date');

export function addDays(iso, n) {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

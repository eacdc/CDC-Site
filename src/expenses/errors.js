/**
 * Errors for the Expense Tracker. Every error response has the shape
 *
 *   { "error": "Human-readable message", "code": "MACHINE_CODE", ...extra }
 *
 * the same as the Maintenance Module, so the screens can switch on `code`.
 */

export class ApiError extends Error {
	constructor(status, code, message, extra = {}) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

export function errorHandler(err, req, res, _next) {
	if (err instanceof ApiError) {
		return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
	}
	if (err?.code === 11000) {
		const field = Object.keys(err.keyPattern || err.keyValue || {})[0] || 'value';
		return res.status(409).json({ error: `That ${field.replace(/Key$/, '')} is already in use.`, code: 'DUPLICATE', field });
	}
	if (err?.name === 'CastError') {
		return res.status(404).json({ error: 'Not found.', code: 'NOT_FOUND' });
	}
	if (err?.type === 'entity.parse.failed') {
		return res.status(400).json({ error: 'The request body is not valid JSON.', code: 'BAD_JSON' });
	}
	console.error('[expenses] unhandled error:', err);
	return res.status(500).json({ error: 'Something went wrong on the server. Try again.', code: 'INTERNAL_ERROR' });
}

/**
 * Errors for the CDC AI Agent. Every error response has the shape
 *
 *   { "error": "Human-readable message", "code": "MACHINE_CODE", ...extra }
 *
 * the same as the other modules, so the screens can switch on `code`.
 */

export class ApiError extends Error {
	constructor(status, code, message, extra = {}) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

export function errorHandler(err, req, res, next) {
	if (res.headersSent) return next(err);
	if (err instanceof ApiError) {
		return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
	}
	// The unique index is the last guard on two people adding the same number at once.
	if (err?.code === 11000) {
		return res.status(409).json({ error: 'A user with this mobile number already exists.', code: 'DUPLICATE' });
	}
	if (err?.type === 'entity.parse.failed') {
		return res.status(400).json({ error: 'The request body is not valid JSON.', code: 'BAD_JSON' });
	}
	console.error('[agent] unhandled error:', err);
	return res.status(500).json({ error: 'Something went wrong on the server. Try again.', code: 'INTERNAL_ERROR' });
}

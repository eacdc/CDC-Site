/**
 * Errors for the Die and Block Portal. Every error response has the shape
 *
 *   { "detail": "Human-readable message", "code": "MACHINE_CODE", ...extra }
 *
 * `detail` is what the portal's screens show.
 */

export class ApiError extends Error {
	constructor(status, message, code = '', extra = {}) {
		super(message);
		this.status = status;
		this.code = code || defaultCode(status);
		this.extra = extra;
	}
}

function defaultCode(status) {
	return { 400: 'BAD_REQUEST', 401: 'NOT_SIGNED_IN', 403: 'NOT_ALLOWED', 404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'TOO_LARGE', 422: 'VALIDATION_FAILED' }[status] || 'ERROR';
}

export const notFound = (what = 'Not found') => new ApiError(404, what);
export const invalid = (msg) => new ApiError(422, msg);

/** Wrap an async route handler so a thrown error reaches errorHandler. */
export const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function errorHandler(err, req, res, _next) {
	if (err instanceof ApiError) {
		return res.status(err.status).json({ detail: err.message, code: err.code, ...err.extra });
	}
	if (err?.code === 11000) {
		const field = Object.keys(err.keyPattern || err.keyValue || {})[0] || 'value';
		return res.status(409).json({ detail: `That ${field} is already in use.`, code: 'DUPLICATE', field });
	}
	if (err?.type === 'entity.parse.failed') {
		return res.status(400).json({ detail: 'The request body is not valid JSON.', code: 'BAD_JSON' });
	}
	if (err?.name === 'MulterError') {
		const tooBig = err.code === 'LIMIT_FILE_SIZE';
		return res.status(tooBig ? 413 : 400).json({ detail: tooBig ? 'File is larger than 40 MB' : err.message, code: err.code });
	}
	console.error('[die-block] unhandled error:', err);
	return res.status(500).json({ detail: 'Something went wrong on the server. Try again.', code: 'INTERNAL_ERROR' });
}

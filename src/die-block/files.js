/** The files collection: one stored file, its bytes in storage. */

import { db, oid, utcnow } from './db.js';
import { getStorage, newKey } from './storage.js';
import { ApiError } from './errors.js';
import { MAX_FILE_BYTES } from './config.js';

export const FILE_KINDS = ['keyline', 'artwork', 'extra', 'preview', 'po', 'invoice_scan', 'packet', 'import'];

export async function saveFile(data, filename, kind, contentType, user) {
	if (!FILE_KINDS.includes(kind)) throw new Error(`unknown file kind ${kind}`);
	if (data.length > MAX_FILE_BYTES) throw new ApiError(413, 'File is larger than 40 MB');
	const key = newKey(kind, filename);
	await getStorage().put(key, data, contentType);
	const doc = {
		storage_key: key,
		original_name: filename,
		kind,
		content_type: contentType,
		size: data.length,
		uploaded_by: user ? user._id : null,
		uploaded_at: utcnow(),
	};
	const r = await db().collection('files').insertOne(doc);
	doc._id = r.insertedId;
	return doc;
}

export async function loadFile(fileId) {
	const doc = await db().collection('files').findOne({ _id: oid(fileId, 'File not found') });
	if (!doc) throw new ApiError(404, 'File not found');
	return { doc, data: await getStorage().get(doc.storage_key) };
}

/** Content-Disposition with a UTF-8 file name. */
export function disposition(name, inline = true) {
	return `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function sendBytes(res, data, contentType, name, inline = true) {
	res.setHeader('Content-Type', contentType || 'application/octet-stream');
	res.setHeader('Content-Disposition', disposition(name, inline));
	res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
	res.end(data);
}

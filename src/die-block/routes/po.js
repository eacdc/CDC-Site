/** PO: make (each time kept as a new version), download, download with the PDF as a zip, email text. */

import { Router } from 'express';
import { ZipArchive } from 'archiver';
import { db, oid, jsonable } from '../db.js';
import { h, ApiError } from '../errors.js';
import { requireRole } from '../auth.js';
import { loadFile, sendBytes, disposition } from '../files.js';
import { generatePo, poFilename, emailText, vendorOf, poTools } from '../po.js';
import { qbool, qnum } from './orders.js';

const router = Router();

async function orderFor(id) {
	const o = await db().collection('orders').findOne({ _id: oid(id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	return o;
}

function pick(o, version) {
	const versions = o.files?.po_versions || [];
	if (!versions.length) throw new ApiError(404, 'No PO has been generated for this order');
	if (version === undefined) return versions[versions.length - 1];
	const x = versions.find((v) => v.version === version);
	if (!x) throw new ApiError(404, `There is no PO version ${version}`);
	return x;
}

router.post('/orders/:id/po', requireRole('prepress'), h(async (req, res) => {
	const entry = await generatePo(await orderFor(req.params.id), req.user, 'regenerated');
	const { rows, ...out } = entry;
	res.json(jsonable(out));
}));

router.get('/orders/:id/po', h(async (req, res) => {
	const o = await orderFor(req.params.id);
	const x = pick(o, qnum(req.query.version, 'version', { int: true }));
	const { data } = await loadFile(x.file_id);
	sendBytes(res, data, 'application/pdf', poFilename(o), qbool(req.query.inline, 'inline') ?? false);
}));

router.get('/orders/:id/po/bundle.zip', h(async (req, res) => {
	// The latest PO and the PDF (plus any extra files), ready to attach to the email.
	const o = await orderFor(req.params.id);
	const x = pick(o, undefined);
	const parts = [[poFilename(o), (await loadFile(x.file_id)).data]];
	const names = new Set([parts[0][0]]);
	// every tool of a shared PO; a PDF used by several tools goes in once, named after all of them
	const tools = o.cancelled ? [o] : await poTools(o);
	const wanted = new Map();
	for (const x of tools) {
		for (const fid of [x.files?.main_pdf, ...(x.files?.extra || [])]) {
			if (fid) wanted.set(String(fid), { fid, codes: [...(wanted.get(String(fid))?.codes || []), x.order_code] });
		}
	}
	for (const { fid, codes } of wanted.values()) {
		const { doc, data } = await loadFile(fid);
		const uses = [...new Set(codes)];
		let name = o.po_group ? `${uses.length > 4 ? `${uses[0]} and ${uses.length - 1} more` : uses.join(', ')} - ${doc.original_name}` : doc.original_name;
		while (names.has(name)) name = `1_${name}`;
		names.add(name);
		parts.push([name, data]);
	}
	res.setHeader('Content-Type', 'application/zip');
	res.setHeader('Content-Disposition', disposition(`${poFilename(o).slice(0, -4)}.zip`, false));
	res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
	const zip = new ZipArchive({ zlib: { level: 6 } });
	zip.on('error', (e) => res.destroy(e));
	zip.pipe(res);
	for (const [name, data] of parts) zip.append(data, { name });
	await zip.finalize();
}));

router.get('/orders/:id/email', h(async (req, res) => {
	const o = await orderFor(req.params.id);
	res.json(emailText(o, await vendorOf(o), req.user.name, o.cancelled ? [o] : await poTools(o)));
}));

export default router;

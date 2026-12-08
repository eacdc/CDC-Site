/**
 * The ERP job cards of orders (see ../erp.js). Paths are relative to /api/die-block.
 *
 *   GET  /erp/jobs?code=1234-1|mis=12345[&plant=&date=]   job cards for the order form
 *   GET  /erp/search?field=mis|job&q=..[&plant=&date=]    type-ahead on the MIS / job number fields
 *   GET  /erp/clients[?plant=]                            client names for the order form's list
 *   GET  /erp/products?client=..[&plant=]                 that client's products (name, MIS)
 *   POST /orders/:id/erp                                  check one order again
 *   POST /erp/link-all                                    check every order (admin)
 */

import { Router } from 'express';
import { db, oid } from '../db.js';
import { h, ApiError } from '../errors.js';
import { audit } from '../audit.js';
import { requireRole } from '../auth.js';
import { ERP_START, linkAndStore, lookupJobs, searchErp, clientList, productList } from '../erp.js';
import { qdate } from './orders.js';

const router = Router();
const CHUNK = 1000;

router.get('/erp/jobs', h(async (req, res) => {
	const code = String(req.query.code || '').trim();
	const mis = String(req.query.mis || '').trim();
	if (!code && !mis) throw new ApiError(422, 'Give a job number or a MIS number');
	const plant = String(req.query.plant || 'kolkata');
	try {
		res.json(await lookupJobs({ plant, code, mis, date: qdate(req.query.date, 'date') }));
	} catch (e) {
		throw new ApiError(503, `The ERP could not be read: ${e.message}`);
	}
}));

router.get('/erp/search', h(async (req, res) => {
	const field = String(req.query.field || '');
	if (!['mis', 'job'].includes(field)) throw new ApiError(422, 'field: mis or job');
	try {
		res.json(await searchErp({ plant: String(req.query.plant || 'kolkata'), field, q: String(req.query.q || ''), date: qdate(req.query.date, 'date') }));
	} catch (e) {
		throw new ApiError(503, `The ERP could not be read: ${e.message}`);
	}
}));

router.get('/erp/clients', h(async (req, res) => {
	res.json(await clientList(String(req.query.plant || 'kolkata')));
}));

router.get('/erp/products', h(async (req, res) => {
	res.json(await productList(String(req.query.plant || 'kolkata'), String(req.query.client || '')));
}));

router.post('/orders/:id/erp', requireRole('prepress', 'coordinator'), h(async (req, res) => {
	const orders = db().collection('orders');
	const o = await orders.findOne({ _id: oid(req.params.id, 'Order not found') });
	if (!o) throw new ApiError(404, 'Order not found');
	const [erp] = await linkAndStore([o]);
	res.json(erp);
}));

/** Every order: from the ERP's start in chunks; older ones are only marked. */
export async function linkAll() {
	const orders = db().collection('orders');
	const now = new Date();
	await orders.updateMany(
		{ $or: [{ order_date: { $lt: ERP_START } }, { order_date: null }] },
		{ $set: { erp: { status: 'before_erp', jobs: [], mis_checked: [], product_jobs: 0, checked_at: now } } },
	);
	const counts = {};
	let last = null;
	for (;;) {
		const q = { order_date: { $gte: ERP_START }, ...(last ? { _id: { $gt: last } } : {}) };
		const batch = await orders.find(q, { projection: { order_date: 1, plant: 1, job_code: 1, mis_numbers: 1, description: 1 } }).sort({ _id: 1 }).limit(CHUNK).toArray();
		if (!batch.length) break;
		for (const r of await linkAndStore(batch)) counts[r.status] = (counts[r.status] || 0) + 1;
		last = batch[batch.length - 1]._id;
	}
	counts.before_erp = await orders.countDocuments({ 'erp.status': 'before_erp' });
	return counts;
}

router.post('/erp/link-all', requireRole('admin'), h(async (req, res) => {
	const counts = await linkAll();
	await audit(req.user, 'erp', 'orders', 'link_all', null, counts);
	res.json(counts);
}));

export default router;

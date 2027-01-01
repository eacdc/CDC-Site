/**
 * Die and Block Purchase Portal API. Mounted at /api/die-block by src/server.js.
 *
 * The portal records die, emboss-block and foil-block orders, makes their POs,
 * reads the vendors' bills and checks them against the rate cards. Its screens
 * are the "Die Block Portal" folder of CDC Site.
 *
 *   GET  /health                 is the portal's database reachable (no sign-in)
 *   POST /auth/login             { email, password } -> { token, user }
 *   GET  /auth/me | /auth/link-token | POST /auth/logout
 *   GET/POST /users, PATCH /users/:id            (admin)
 *   GET/POST /vendors, PUT /vendors/:id          (changes: admin)
 *   GET/PATCH /settings                          (changes: admin)
 *   GET/POST /rate-cards                         (changes: admin)
 *   GET  /audit
 *   GET  /files/:id[?inline=false]  POST /files  (upload: prepress)
 *   POST /initialise/dry-run, GET /initialise/:id/issues.xlsx, POST /initialise/:id/import  (admin)
 *   GET  /orders (search + filters), /orders/export.xlsx, /orders/dimension-search,
 *        /orders/next-number, /orders/:id
 *   POST /orders, PUT /orders/:id (prepress), POST /orders/:id/cancel (admin),
 *        POST /orders/:id/received (prepress, coordinator), GET /orders/repeat-source?tool_no=
 *   POST /measure (tool_type + PDF: measure, store, preview; prepress), /measure/estimate
 *   POST /orders/:id/po (new version; prepress), GET /orders/:id/po[?version=&inline=],
 *        GET /orders/:id/po/bundle.zip, GET /orders/:id/email
 *   GET  /invoices, /invoices/:id; POST /invoices (vendor_id + scan: read by Claude), /invoices/:id/extract,
 *        PUT /invoices/:id (save typed fields), POST /invoices/:id/confirm (checks: pass or hold; also saves
 *        an edit of a bill that passed in the last 7 days),
 *        /invoices/:id/reasons (the uploader only), /invoices/:id/reject   (coordinator)
 *   GET  /invoices/:id/packet[?inline=] (approval packet of a passed bill), POST (make it again)
 *   GET  /reports, /reports/:name[?date_from&date_to&mis&format=xlsx], /reports/register.xlsx
 *   GET  /erp/jobs?code=|mis= (ERP job cards), POST /orders/:id/erp (prepress, coordinator),
 *        POST /erp/link-all (admin): orders linked to the ERP's job cards, see erp.js
 *   POST /fms-tools/lookup, PUT /fms-tools (no sign-in: the Prepress FMS), GET /fms-tools/:id: see fms.js
 */

import { Router } from 'express';
import { authenticate } from './auth.js';
import { ready } from './db.js';
import { errorHandler, h } from './errors.js';
import core, { loginHandler } from './routes/core.js';
import initialise from './routes/initialise.js';
import orderWrite from './routes/order-write.js';
import orders from './routes/orders.js';
import measure from './routes/measure.js';
import po from './routes/po.js';
import invoices from './routes/invoices.js';
import reports from './routes/reports.js';
import erp from './routes/erp.js';
import fms, { publicRouter as fmsPublic } from './routes/fms.js';

const router = Router();

router.get('/health', h(async (req, res) => {
	try {
		await ready();
		res.json({ ok: true });
	} catch (err) {
		res.status(503).json({ ok: false, detail: err.message });
	}
}));

router.post('/auth/login', loginHandler);
router.use(fmsPublic); // the Prepress FMS: no portal sign-in
router.use(authenticate);
router.use(core);
router.use(initialise);
router.use(orderWrite); // before the read routes: /orders/repeat-source is not an order id
router.use(orders);
router.use(measure);
router.use(po);
router.use(invoices);
router.use(reports);
router.use(erp);
router.use(fms);

router.use((req, res) => res.status(404).json({ detail: 'Not found', code: 'NOT_FOUND' }));
router.use(errorHandler);

export default router;

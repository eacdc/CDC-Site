/**
 * Supplier Portal API.
 *
 * Mounted at `/api/supplier-portal` by `src/server.js`. Every route below is
 * relative to that prefix.
 *
 *   POST   /auth/login              internal user sign-in
 *   POST   /auth/logout
 *   GET    /auth/me
 *
 *   GET    /erp/warehouses          live ERP reference data
 *   GET    /erp/employee-ledgers
 *   GET    /erp/charge-ledgers
 *   GET    /erp/purchase-ledgers
 *   GET    /erp/users
 *
 *   GET    /suppliers               supplier groups
 *   POST   /suppliers
 *   PATCH  /suppliers/:id
 *   POST   /suppliers/reconcile     map unassigned ledgers to groups
 *   POST   /suppliers/merge
 *
 *   POST   /quotes/file             upload a quote file for the hourly run (routes/quotes.js)
 *
 *   POST   /receiving/document-sets
 *   POST   /receiving/document-sets/:id/extract
 *   POST   /receiving/document-sets/:id/match
 *   POST   /receiving/document-sets/:id/post
 *
 *   /automation/*   the scheduled run's add-only API (automation key)
 *   /proposals/*    the quotes the run read, and correcting a quote's supplier (APPROVER)
 *   /dashboard/*    quote lines by item and by supplier, read-only (routes/dashboard.js)
 *   /po/*           Create PO: purchase orders (routes/po.js)
 *   /master/*       the supplier item master: categories, and adding read quotes to it (routes/master.js)
 */

import { Router } from 'express';
import authRoutes from './auth.js';
import erpRoutes from './erp.js';
import supplierRoutes from './suppliers.js';
import quoteRoutes from './quotes.js';
import receivingRoutes from './receiving.js';
import automationRoutes from './automation.js';
import proposalRoutes from './proposals.js';
import dashboardRoutes from './dashboard.js';
import poRoutes from './po.js';
import masterRoutes from './master.js';
import { ensureSupplierPortalReady } from '../db/mongo.js';

const router = Router();

/**
 * The Mongo connection is established on the first request rather than at boot
 * so that a missing `MONGODB_URI_SupplierPortal` disables this module instead
 * of stopping the whole server, which serves several unrelated applications.
 */
router.use(async (req, res, next) => {
  try {
    await ensureSupplierPortalReady();
    return next();
  } catch (err) {
    return res.status(503).json({
      error: 'Supplier Portal storage is not available.',
      detail: err.message,
    });
  }
});

router.get('/health', (req, res) => res.json({ status: 'ok', module: 'supplier-portal' }));

router.use('/auth', authRoutes);
router.use('/erp', erpRoutes);
router.use('/suppliers', supplierRoutes);
router.use('/quotes', quoteRoutes);
router.use('/receiving', receivingRoutes);
router.use('/automation', automationRoutes);
router.use('/proposals', proposalRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/po', poRoutes);
router.use('/master', masterRoutes);

/**
 * Error handler.
 *
 * Validation failures carry their checks through to the client — a client that
 * knows *which* check blocked can tell the user, and a bare 400 cannot.
 */
router.use((err, req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[SP] Unhandled error:', err);
  res.status(status).json({
    error: err.message || 'Something went wrong.',
    ...(err.checks ? { checks: err.checks } : {}),
  });
});

export default router;

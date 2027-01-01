/**
 * Create PO: purchase orders written to the ERP, priced and checked from the ERP alone.
 *
 *   GET  /po/reference                 delivery points, terms, company block, next PO number
 *   GET  /po/indents                   indent lines no requisition has taken yet
 *   POST /po/requisitions              { lines: [{ itemId, indentLineIds, qty, expectedDate }], remark }:
 *                                      make a purchase requisition (PREQ) from indents, in the ERP
 *                                      ({ ..., dryRun: true } returns the rows it would write)
 *   GET  /po/requisitions              PREQ lines not yet fully on a PO
 *   GET  /po/suppliers                 suppliers with a PO since last April, as ERP ledgers
 *   GET  /po/items?q=&supplierLedgerId=&allSuppliers=1  a row per item and supplier bought from in the
 *                                      past year (only that supplier's unless allSuppliers), and any ERP item matching q
 *                                      and the column filters (itemName=, quality=, gsm=, sizeW=...); more: true when cut
 *   GET  /po/item-form                 every item group's fields, for a new item
 *   POST /po/items                     { groupId, values: { Field: value }, dryRun? }: a new item in ItemMaster
 *   GET  /po/items/:itemId/context?clientId=   last paid rates and buffer stock for a line
 *   GET  /po/clients                   client ledgers, for a line's client
 *   GET  /po/jobs?q=                   open jobs (a row per job card content) matching q, newest first
 *
 *   GET  /po/orders?from=&to=          POs in a date range, from the ERP and the tool
 *   POST /po/orders                    check and save a PO: to the ERP, or to wait for approval
 *                                      ({ ..., dryRun: true } returns the rows it would write, writing nothing)
 *   GET  /po/orders/:id                one tool PO, with what its approval page prints
 *   GET  /po/approvals                 tool POs waiting for approval, or approved but not saved
 *   POST /po/orders/:id/approval       upload the signed approval page (field "image"): approves and saves
 *   GET  /po/orders/:id/approval-image a short-lived link to the signed page (?download=1 saves it)
 *   POST /po/orders/:id/save           save again a PO whose save failed
 *   POST /po/orders/:id/cancel         drop a PO waiting for approval
 *
 *   GET  /po/erp/:transactionId        a PO in the ERP, shaped for the edit screen, with why it is locked
 *   GET  /po/erp/:transactionId/print  a PO as stored in the ERP, for its PDF
 *   POST /po/erp/:transactionId/edit   save an edit (same body as POST /po/orders; dryRun too)
 *   POST /po/erp/:transactionId/delete { reason }: mark it deleted, as the ERP does
 *
 * Front end: eacdc/Create-PO, whose README holds the response shapes.
 */

import { Router } from 'express';
import multer from 'multer';
import { requireAuth, requireSite } from '../middleware/auth.js';
import {
  poReference, pendingRequisitions, poSuppliers, poItems, itemContext,
} from '../services/po.js';
import { reqLinesHeldByTool } from '../services/po-save.js';
import { pendingIndents, createPreq } from '../services/preq.js';
import { itemForm, createItem } from '../services/item-create.js';
import { ITEM_FILTERS } from '../services/item-search.js';
import { poClients, searchJobs } from '../services/po-jobs.js';
import {
  actorOf, createOrder, getOrder, approvalQueue, approveOrder, retrySave, cancelOrder,
  approvalImage, listOrders, editOrder,
} from '../services/po-orders.js';
import { loadPoForEdit, deletePo, poForPrint } from '../services/po-edit.js';
import { announcePo } from '../services/delivery-dates/send.js';
import deliveryRoutes from './delivery.js';
import { uploadBuffer, viewUrl, downloadUrl } from '../../lib/r2-storage.js';
import { erpToday } from '../lib/erp-time.js';

const router = Router();
router.use(requireAuth, requireSite);
router.use('/delivery', deliveryRoutes); // supplier delivery dates and WhatsApp groups

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const SIGNED_PAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];

router.get('/reference', async (req, res, next) => {
  try { res.json(await poReference(req.sp.site)); } catch (err) { next(err); }
});

router.get('/indents', async (req, res, next) => {
  try { res.json({ lines: await pendingIndents(req.sp.site) }); } catch (err) { next(err); }
});

router.post('/requisitions', async (req, res, next) => {
  try {
    const result = await createPreq(req.sp.site, req.body || {}, actorOf(req));
    if (result.dryRun) return res.json(result);
    return res.status(201).json({ requisition: result });
  } catch (err) { return sendError(res, next, err); }
});

router.get('/requisitions', async (req, res, next) => {
  try {
    const [lines, held] = await Promise.all([pendingRequisitions(req.sp.site), reqLinesHeldByTool(req.sp.site)]);
    // A line on a tool PO waiting for approval is shown, but not offered again.
    res.json({ lines: lines.map((l) => (held.has(l.reqLineId) ? { ...l, inApproval: true } : l)) });
  } catch (err) { next(err); }
});

router.get('/suppliers', async (req, res, next) => {
  try { res.json({ suppliers: await poSuppliers(req.sp.site) }); } catch (err) { next(err); }
});

router.get('/items', async (req, res, next) => {
  try {
    const supplierLedgerId = req.query.supplierLedgerId ? Number(req.query.supplierLedgerId) : null;
    const allSuppliers = req.query.allSuppliers === '1' || req.query.allSuppliers === 'true';
    const filters = {};
    for (const key of [...ITEM_FILTERS, 'supplierName']) {
      if (typeof req.query[key] === 'string') filters[key] = req.query[key];
    }
    res.json(await poItems(req.sp.site, { q: String(req.query.q || ''), filters, supplierLedgerId, allSuppliers }));
  } catch (err) { next(err); }
});

// A new item in ItemMaster: the fields of every group, then the save.
router.get('/item-form', async (req, res, next) => {
  try {
    const form = await itemForm(req.sp.site);
    res.json({ groups: form.groups, hsn: form.hsn });
  } catch (err) { next(err); }
});

router.post('/items', async (req, res, next) => {
  try {
    const result = await createItem(req.sp.site, req.body || {}, actorOf(req));
    if (result.dryRun) return res.json(result);
    return res.status(201).json({ item: result });
  } catch (err) { sendError(res, next, err); }
});

router.get('/items/:itemId/context', async (req, res, next) => {
  try {
    const ctx = await itemContext(req.sp.site, req.params.itemId, {
      clientId: req.query.clientId ? Number(req.query.clientId) : null,
    });
    if (!ctx) return res.status(404).json({ error: 'Item not found.' });
    return res.json(ctx);
  } catch (err) { return next(err); }
});

// The job and client a line is for: optional; a job sets the client.
router.get('/clients', async (req, res, next) => {
  try { res.json({ clients: await poClients(req.sp.site) }); } catch (err) { next(err); }
});

router.get('/jobs', async (req, res, next) => {
  try { res.json({ jobs: await searchJobs(req.sp.site, { q: String(req.query.q || '').slice(0, 100) }) }); } catch (err) { next(err); }
});

/** yyyy-mm-dd, or the fallback. */
function dateParam(value, fallback) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return fallback;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

router.get('/orders', async (req, res, next) => {
  try {
    const today = erpToday();
    const to = dateParam(req.query.to, today);
    const from = dateParam(req.query.from, new Date(to.getTime() - 29 * 86400000));
    if (to - from > 366 * 86400000) return res.status(400).json({ error: 'Pick a range of a year or less.' });
    res.json({ from, to, orders: await listOrders(req.sp.site, { from, to }) });
  } catch (err) { next(err); }
});

router.post('/orders', async (req, res, next) => {
  try {
    const order = await createOrder(req.sp.site, req.body || {}, actorOf(req));
    if (order.dryRun) return res.json(order);
    return res.status(201).json({ order });
  } catch (err) { sendError(res, next, err); }
});

router.get('/approvals', async (req, res, next) => {
  try { res.json({ orders: await approvalQueue(req.sp.site) }); } catch (err) { next(err); }
});

router.get('/orders/:id', async (req, res, next) => {
  try { res.json({ order: await getOrder(req.sp.site, req.params.id) }); } catch (err) { sendError(res, next, err); }
});

router.post('/orders/:id/approval', upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose the photo or scan of the signed approval page.' });
    if (!SIGNED_PAGE_TYPES.includes(req.file.mimetype)) {
      return res.status(400).json({ error: 'Upload a photo (JPG, PNG, HEIC) or a PDF of the signed page.' });
    }
    const stored = await uploadBuffer({
      folder: `supplier-portal/po-approvals/${req.sp.site}`,
      buffer: req.file.buffer,
      contentType: req.file.mimetype,
    });
    const order = await approveOrder(req.sp.site, req.params.id, {
      image: { key: stored.key, contentType: req.file.mimetype, bytes: stored.bytes, fileName: req.file.originalname },
      actor: actorOf(req),
    });
    return res.json({ order });
  } catch (err) { return sendError(res, next, err); }
});

router.get('/orders/:id/approval-image', async (req, res, next) => {
  try {
    const { key, fileName } = await approvalImage(req.sp.site, req.params.id);
    // ?download=1: the link saves the file, named after the PO, instead of opening it.
    res.json({
      url: req.query.download ? await downloadUrl(key, fileName, 600) : await viewUrl(key, 600),
      fileName,
    });
  } catch (err) { sendError(res, next, err); }
});

router.post('/orders/:id/save', async (req, res, next) => {
  try { res.json({ order: await retrySave(req.sp.site, req.params.id, actorOf(req)) }); } catch (err) { sendError(res, next, err); }
});

router.post('/orders/:id/cancel', async (req, res, next) => {
  try { res.json({ order: await cancelOrder(req.sp.site, req.params.id, actorOf(req)) }); } catch (err) { sendError(res, next, err); }
});

function transactionIdParam(req) {
  const tid = Number(req.params.transactionId);
  if (!Number.isInteger(tid) || tid <= 0) throw Object.assign(new Error('Not a PO.'), { status: 400 });
  return tid;
}

router.get('/erp/:transactionId', async (req, res, next) => {
  try { res.json({ po: await loadPoForEdit(req.sp.site, transactionIdParam(req)) }); } catch (err) { sendError(res, next, err); }
});

router.get('/erp/:transactionId/print', async (req, res, next) => {
  try { res.json({ po: await poForPrint(req.sp.site, transactionIdParam(req)) }); } catch (err) { sendError(res, next, err); }
});

router.post('/erp/:transactionId/edit', async (req, res, next) => {
  try {
    const order = await editOrder(req.sp.site, transactionIdParam(req), req.body || {}, actorOf(req));
    if (order.dryRun) return res.json(order);
    return res.json({ order });
  } catch (err) { return sendError(res, next, err); }
});

router.post('/erp/:transactionId/delete', async (req, res, next) => {
  try {
    const actor = actorOf(req);
    const deleted = await deletePo(req.sp.site, transactionIdParam(req), {
      userId: actor.erpUserId, actor, reason: req.body?.reason,
    });
    res.json(deleted);
    announcePo(req.sp.site, { ...deleted, event: 'DELETED', actor });
  } catch (err) { sendError(res, next, err); }
});

/** A refusal the buyer can act on goes back as itself, with every problem listed. */
function sendError(res, next, err) {
  if (err.status && err.status < 500) {
    return res.status(err.status).json({
      error: err.message, problems: err.problems || undefined,
      code: err.code || undefined, duplicates: err.duplicates || undefined,
    });
  }
  return next(err);
}

export default router;

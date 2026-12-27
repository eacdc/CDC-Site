/**
 * Supplier delivery dates and WhatsApp groups, for the Create PO screen.
 *
 *   GET  /po/delivery/readings?status=TO_CONFIRM|DONE   dates read from the groups
 *   POST /po/delivery/readings/:id   { action: 'confirm'|'reject', site, transactionId, itemIds, date }
 *   GET  /po/delivery/open           open POs of the suppliers with a group, and what is promised
 *   GET  /po/delivery/pos/:site/:transactionId          one PO: items, promises, history
 *   POST /po/delivery/pos/:site/:transactionId          { date, itemIds }: a date typed by the buyer
 *   POST /po/delivery/pos/:site/:transactionId/whatsapp send the PO's PDF to its supplier's group
 *   GET  /po/delivery/groups         the groups set up, and what is switched on
 *   GET  /po/delivery/phone-groups   groups the WhatsApp number is in, not set up yet
 *   GET  /po/delivery/suppliers      both plants' suppliers, to link
 *   PUT  /po/delivery/groups/:id     { name, ledgers, reading, sendPdf, people }
 *   GET  /po/delivery/sent           the last 50 messages sent or held
 *
 * A supplier's group covers both plants, so these answer for both whichever
 * plant the buyer signed in to.
 */

import { Router } from 'express';
import { SITES } from '../config/constants.js';
import { actorOf } from '../services/po-orders.js';
import { readings, decide, datesToChase, poDates, typePromise } from '../services/delivery-dates/promised.js';
import { listGroups, phoneGroups, groupSuppliers, saveGroup, sentLog } from '../services/delivery-dates/groups.js';
import { sendNow } from '../services/delivery-dates/send.js';

const router = Router();

const handle = (fn, status = 200) => async (req, res, next) => {
  try { res.status(status).json(await fn(req)); } catch (err) { next(err); }
};

function poOf(req) {
  const transactionId = Number(req.params.transactionId);
  if (!SITES.includes(req.params.site) || !Number.isInteger(transactionId) || transactionId <= 0) {
    throw Object.assign(new Error('Not a PO.'), { status: 400 });
  }
  return [req.params.site, transactionId];
}

router.get('/readings', handle(async (req) => ({ readings: await readings({ status: req.query.status === 'DONE' ? 'DONE' : 'TO_CONFIRM' }) })));
router.post('/readings/:id', handle((req) => decide(req.params.id, req.body || {}, actorOf(req))));
router.get('/open', handle(async () => ({ groups: await datesToChase() })));
router.get('/pos/:site/:transactionId', handle(async (req) => ({ po: await poDates(...poOf(req)) })));
router.post('/pos/:site/:transactionId', handle(async (req) => ({ po: await typePromise(...poOf(req), req.body || {}, actorOf(req)) })));
router.post('/pos/:site/:transactionId/whatsapp', handle((req) => sendNow(...poOf(req), actorOf(req)), 202));
router.get('/groups', handle(() => listGroups()));
router.get('/phone-groups', handle(async () => ({ groups: await phoneGroups() })));
router.get('/suppliers', handle(async () => ({ suppliers: await groupSuppliers() })));
router.put('/groups/:id', handle(async (req) => ({ group: await saveGroup(req.params.id, req.body || {}, actorOf(req)) })));
router.get('/sent', handle(async () => ({ messages: await sentLog() })));

export default router;

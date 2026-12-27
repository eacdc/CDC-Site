/**
 * PO PDFs into the supplier's WhatsApp group: the only thing ever sent there.
 *
 *   announcePo   called after a PO is saved, edited or deleted here. Puts at
 *                most one message in the outbox; never fails the save.
 *   sendNow      the same for any PO, from its button: also POs made in the ERP
 *   runOutbox    every minute: sends what is due, a few at a time
 *
 * A message waits SETTLE_MS before it goes, so a PO corrected or deleted
 * straight after saving reaches the supplier once, in its final form. The PDF
 * is made at the moment of sending, from what the ERP holds then.
 */

import { WaGroup, WaOutbox } from '../../db/mongo.js';
import { uploadBuffer, viewUrl } from '../../../lib/r2-storage.js';
import { poForPrint } from '../po-edit.js';
import { poReference } from '../po.js';
import { onePo, who } from './promised.js';
import { buildPoPdf, poPdfName } from './po-pdf.js';
import { wa, waSettings, MaytapiError } from './whatsapp.js';

const SETTLE_MS = 5 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const STUCK_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const PER_RUN = 3;
const GAP_MS = 8000;

const refuse = (message, status = 422) => Object.assign(new Error(message), { status });
const REACHED = ['SENT', 'UNSURE', 'SENDING'];

/**
 * What to put in the outbox. Pure.
 *
 * @param {'SAVED'|'EDITED'|'DELETED'|'RESEND'} event  RESEND: the button, on an unchanged PO
 * @param {string|null} groupId  the group of the PO's supplier now, when PDFs are on for it
 * @param {Object[]} sent  this PO's earlier outbox rows, oldest first
 * @returns {{ groupId: string, kind: string }[]}
 */
export function planMessages(event, groupId, sent) {
  // Groups holding a copy of the PO that still stands.
  const holding = new Map(); // groupId -> the kind it holds
  for (const m of sent) {
    if (!REACHED.includes(m.status)) continue;
    if (m.kind === 'CANCELLED') holding.delete(m.groupId);
    else holding.set(m.groupId, m.kind);
  }
  const cancel = (id) => ({ groupId: id, kind: 'CANCELLED' });
  if (event === 'DELETED') return [...holding.keys()].map(cancel);
  // A PO moved to another supplier is cancelled with the first one.
  const out = [...holding.keys()].filter((id) => id !== groupId).map(cancel);
  if (groupId) {
    const again = event === 'RESEND' ? holding.get(groupId) || 'PO' : 'REVISED';
    out.push({ groupId, kind: holding.has(groupId) ? again : 'PO' });
  }
  return out;
}

async function groupFor(site, ledgerId) {
  return WaGroup.findOne({ sendPdf: true, ledgers: { $elemMatch: { site, ledgerId } } }).lean();
}

async function enqueue({ site, transactionId, voucherNo, event, groupId, actor, reason = null, delay = SETTLE_MS }) {
  const filter = { site, transactionId: Number(transactionId) };
  // Anything about this PO still waiting is out of date now.
  await WaOutbox.updateMany({ ...filter, status: 'QUEUED' }, { $set: { status: 'DROPPED', lastError: 'Replaced by a later change.' } });
  const sent = await WaOutbox.find(filter).sort({ createdAt: 1 }).lean();
  const plan = planMessages(event, groupId, sent);
  const { sending } = waSettings();
  if (!plan.length) return [];
  return WaOutbox.insertMany(plan.map((p) => ({
    ...filter, ...p, voucherNo, reason, by: who(actor),
    // Kept as a record only, so switching sending on later does not release a backlog.
    status: sending ? 'QUEUED' : 'SWITCHED_OFF',
    nextTryAt: new Date(Date.now() + delay),
  })));
}

/** After a save, edit or delete. Never throws: the PO is already in the ERP. */
export async function announcePo(site, { transactionId, voucherNo, event, actor }) {
  try {
    if (!waSettings().configured || !transactionId) return;
    const po = event === 'DELETED' ? null : await onePo(site, transactionId);
    const group = po ? await groupFor(site, po.ledgerId) : null;
    await enqueue({ site, transactionId, voucherNo, event, groupId: group?._id || null, actor });
  } catch (err) {
    console.error(`[SP][wa] ${voucherNo || transactionId} not queued for WhatsApp:`, err.message);
  }
}

/** The "WhatsApp" button on a PO. */
export async function sendNow(site, transactionId, actor) {
  if (!waSettings().sending) throw refuse('Sending to WhatsApp is switched off on the server.', 409);
  const po = await onePo(site, transactionId);
  if (!po) throw refuse('That PO is not in the ERP, or has been deleted.', 404);
  const group = await groupFor(site, po.ledgerId);
  if (!group) throw refuse(`${po.supplierName} has no WhatsApp group with PO PDFs switched on.`, 409);
  await enqueue({ site, transactionId, voucherNo: po.voucherNo, event: 'RESEND', groupId: group._id, actor, delay: 0 });
  return { voucherNo: po.voucherNo, groupName: group.name };
}

// ── sending ─────────────────────────────────────────────────────────────────

const CAPTION = {
  PO: (m) => `Purchase Order ${m.voucherNo}`,
  REVISED: (m) => `REVISED Purchase Order ${m.voucherNo}. Please use this copy; the earlier one is no longer valid.`,
  CANCELLED: (m) => `Purchase Order ${m.voucherNo} is CANCELLED. Please do not supply against it.`,
};

/** A refusal by Maytapi did not go out; silence or a server error may have. */
export function mayHaveGone(err) {
  return !(err instanceof MaytapiError) || err.status == null || err.status >= 500;
}

async function deliver(m) {
  if (m.kind === 'CANCELLED') return () => wa.sendText(m.groupId, CAPTION.CANCELLED(m));
  const po = await poForPrint(m.site, m.transactionId);
  if (po.deleted) return null;
  const pdf = await buildPoPdf(po, await poReference(m.site), { revised: m.kind === 'REVISED' });
  const stored = await uploadBuffer({ folder: `supplier-portal/po-whatsapp/${m.site}`, buffer: pdf, contentType: 'application/pdf' });
  const url = await viewUrl(stored.key, 3600);
  return () => wa.sendFile(m.groupId, { url, fileName: poPdfName(m.voucherNo, m.kind), caption: CAPTION[m.kind](m) });
}

async function sendOne(m) {
  const set = (fields) => WaOutbox.updateOne({ _id: m._id }, { $set: fields });
  const later = (err) => (m.tries >= MAX_TRIES
    ? set({ status: 'FAILED', lastError: err.message })
    : set({ status: 'QUEUED', lastError: err.message, nextTryAt: new Date(Date.now() + RETRY_MS) }));
  let send;
  try {
    send = await deliver(m); // the PDF; nothing has been sent yet
  } catch (err) { return later(err); }
  if (!send) return set({ status: 'DROPPED', lastError: 'The PO was deleted before it was sent.' });
  try {
    const res = await send();
    if (res?.success === false) return later(new Error(String(res.message || 'WhatsApp refused the message.')));
    return set({ status: 'SENT', sentAt: new Date(), msgId: res?.data?.msgId || null, lastError: null });
  } catch (err) {
    if (mayHaveGone(err)) return set({ status: 'UNSURE', lastError: `No answer from WhatsApp, so it may or may not have gone: check the group. (${err.message})` });
    return later(err);
  }
}

let running = false;

export async function runOutbox() {
  if (running || !waSettings().sending) return 0;
  running = true;
  let done = 0;
  try {
    await WaOutbox.updateMany(
      { status: 'SENDING', startedAt: { $lt: new Date(Date.now() - STUCK_MS) } },
      { $set: { status: 'UNSURE', lastError: 'The server stopped while sending: check the group.' } },
    );
    while (done < PER_RUN) {
      const m = await WaOutbox.findOneAndUpdate(
        { status: 'QUEUED', nextTryAt: { $lte: new Date() } },
        { $set: { status: 'SENDING', startedAt: new Date() }, $inc: { tries: 1 } },
        { sort: { nextTryAt: 1 }, new: true },
      ).lean();
      if (!m) break;
      // A pause between messages: a number that sends in bursts gets blocked.
      if (done) await new Promise((r) => { setTimeout(r, GAP_MS); });
      await sendOne(m);
      done += 1;
    }
  } finally {
    running = false;
  }
  return done;
}

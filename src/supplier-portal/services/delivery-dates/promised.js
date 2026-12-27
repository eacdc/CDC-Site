/**
 * What suppliers promised, beside the ERP's expected date and never over it.
 *
 * Kept per PO and item (not per ERP line: an edited PO's lines are written
 * again with new ids). Rows are only added; the newest is the promise.
 */

import { DateReading, PromisedDate, WaGroup } from '../../db/mongo.js';
import { openPoLines } from '../erp-po.js';
import { istDay } from './rules.js';

const OPEN_MONTHS = 6;

const refuse = (message, status = 422) => Object.assign(new Error(message), { status });

export function validDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/** ERP lines as POs: { site, transactionId, voucherNo, supplierName, ledgerId, lines }. An item on two lines is one. */
export function groupPos(site, rows) {
  const byTid = new Map();
  for (const r of rows) {
    const tid = Number(r.TransactionID);
    if (!byTid.has(tid)) {
      byTid.set(tid, {
        site, transactionId: tid, voucherNo: r.PoVoucherNo, poDate: istDay(r.PoDate),
        supplierName: r.SupplierName || '', ledgerId: Number(r.LedgerID), lines: [],
      });
    }
    const po = byTid.get(tid);
    const itemId = Number(r.ItemID);
    const same = po.lines.find((l) => l.itemId === itemId);
    if (same) {
      same.qty += Number(r.PurchaseOrderQuantity) || 0;
      same.closed = same.closed && Boolean(r.IsCompleted);
      continue;
    }
    po.lines.push({
      itemId, itemCode: r.ItemCode, itemName: r.ItemName,
      qty: Number(r.PurchaseOrderQuantity) || 0, unit: r.PurchaseUnit || r.StockUnit || '',
      receivedQty: Number(r.ReceivedQty) || 0,
      closed: Boolean(r.IsCompleted),
      expectedDate: r.ExpectedDeliveryDate ? istDay(r.ExpectedDeliveryDate) : null,
    });
  }
  return [...byTid.values()];
}

/** POs of these suppliers with goods still to come: lines the ERP has not marked completed. */
export async function openPos(ledgers) {
  const bySite = new Map();
  for (const l of ledgers) bySite.set(l.site, [...(bySite.get(l.site) || []), Number(l.ledgerId)]);
  const lists = await Promise.all([...bySite].map(async ([site, ledgerIds]) => groupPos(site, await openPoLines(site, { ledgerIds, months: OPEN_MONTHS }))));
  return lists.flat();
}

/** One PO as it stands in the ERP, received items included; null when deleted or not there. */
export async function onePo(site, transactionId) {
  const rows = await openPoLines(site, { transactionIds: [Number(transactionId)], includeCompleted: true });
  return groupPos(site, rows)[0] || null;
}

/** The newest promise for each item: Map "tid:itemId" -> { date, source, saidAt, changes }. Pure. */
export function currentPromises(rows) {
  const out = new Map();
  const sorted = [...rows].sort((a, b) => new Date(a.saidAt) - new Date(b.saidAt) || new Date(a.createdAt) - new Date(b.createdAt));
  for (const r of sorted) {
    const key = `${r.transactionId}:${r.itemId}`;
    const before = out.get(key);
    out.set(key, {
      date: r.date, source: r.source, saidAt: r.saidAt,
      first: before?.first || r.date,
      changes: (before?.changes || 0) + (before && before.date !== r.date ? 1 : 0),
    });
  }
  return out;
}

export async function promisesFor(site, transactionIds) {
  if (!transactionIds.length) return new Map();
  return currentPromises(await PromisedDate.find({ site, transactionId: { $in: transactionIds.map(Number) } }).lean());
}

/** One PO's promises in a line for the Purchase orders tab: { from, to, items, changes }, or null. */
export function promiseSummary(promises, transactionId) {
  const mine = [...promises].filter(([k]) => k.startsWith(`${transactionId}:`)).map(([, v]) => v);
  if (!mine.length) return null;
  const dates = mine.map((p) => p.date).sort();
  return { from: dates[0], to: dates[dates.length - 1], items: mine.length, changes: Math.max(...mine.map((p) => p.changes)) };
}

export async function addPromises({ site, transactionId, voucherNo, itemIds, date, source, reading = null, by = null, at = new Date() }) {
  await PromisedDate.insertMany([...new Set(itemIds)].map((itemId) => ({
    site, transactionId, voucherNo, itemId, date, source,
    readingId: reading ? String(reading._id) : null,
    text: reading?.text || null,
    saidAt: reading?.sentAt || at,
    by,
  })));
}

/** A PO's items with their promises and history: the Dates card. */
export async function poDates(site, transactionId) {
  const po = await onePo(site, transactionId);
  if (!po) throw refuse('That PO is not in the ERP, or has been deleted.', 404);
  const rows = await PromisedDate.find({ site, transactionId: po.transactionId }).sort({ saidAt: -1, createdAt: -1 }).lean();
  const now = currentPromises(rows);
  return {
    ...po,
    lines: po.lines.map((l) => ({ ...l, promised: now.get(`${po.transactionId}:${l.itemId}`) || null })),
    history: rows.map((r) => ({
      itemId: r.itemId, date: r.date, source: r.source, saidAt: r.saidAt, text: r.text || null, by: r.by?.name || r.by?.email || null,
    })),
  };
}

function checkItems(po, itemIds) {
  const known = po.lines.map((l) => l.itemId);
  const chosen = [...new Set((itemIds || []).map(Number))];
  if (!chosen.length) throw refuse('Choose at least one item.');
  if (chosen.some((id) => !known.includes(id))) throw refuse('That item is not on the PO.');
  return chosen;
}

/** A date the buyer got some other way: a call, an email. */
export async function typePromise(site, transactionId, { date, itemIds }, actor) {
  if (!validDate(date)) throw refuse('Enter the date.');
  if (date < istDay(new Date())) throw refuse('The date is in the past.');
  const po = await onePo(site, transactionId);
  if (!po) throw refuse('That PO is not in the ERP, or has been deleted.', 404);
  await addPromises({ site, transactionId: po.transactionId, voucherNo: po.voucherNo, itemIds: checkItems(po, itemIds), date, source: 'TYPED', by: who(actor) });
  return poDates(site, transactionId);
}

/** Open POs of the suppliers with a group, with what is promised: who to ask. */
export async function datesToChase() {
  const groups = await WaGroup.find({ 'ledgers.0': { $exists: true } }).lean();
  const out = [];
  for (const g of groups) {
    const pos = await openPos(g.ledgers);
    const promises = new Map();
    for (const site of new Set(pos.map((p) => p.site))) {
      promises.set(site, await promisesFor(site, pos.filter((p) => p.site === site).map((p) => p.transactionId)));
    }
    out.push({
      groupId: g._id, groupName: g.name,
      pos: pos.map((po) => ({ ...po, lines: po.lines.map((l) => ({ ...l, promised: promises.get(po.site).get(`${po.transactionId}:${l.itemId}`) || null })) })),
    });
  }
  return out;
}

// ── the "Please confirm" list ───────────────────────────────────────────────

export async function readings({ status = 'TO_CONFIRM', limit = 200 } = {}) {
  const filter = status === 'DONE' ? { status: { $ne: 'TO_CONFIRM' } } : { status: 'TO_CONFIRM' };
  const rows = await DateReading.find(filter).sort({ sentAt: -1 }).limit(limit).lean();
  return rows.map((r) => ({
    id: String(r._id), groupId: r.groupId, groupName: r.groupName, senderName: r.senderName, sentAt: r.sentAt,
    text: r.text, quotedText: r.quotedText || null, date: r.date || null,
    po: r.po?.transactionId ? r.po : null, candidates: r.candidates || [], reasons: r.reasons || [],
    status: r.status, corrected: Boolean(r.corrected), decidedAt: r.decidedAt || null, decidedBy: r.decidedBy?.name || r.decidedBy?.email || null,
  }));
}

/** The buyer's answer: confirm (as read, or corrected) or reject. */
export async function decide(id, { action, site, transactionId, itemIds, date }, actor) {
  const reading = /^[a-f0-9]{24}$/i.test(String(id)) ? await DateReading.findById(id).lean() : null;
  if (!reading) throw refuse('That message is not in the list.', 404);
  const decided = { decidedAt: new Date(), decidedBy: who(actor) };

  if (action === 'reject') {
    await claim(reading, { ...decided, status: 'REJECTED' });
    return { id: String(reading._id), status: 'REJECTED' };
  }
  if (action !== 'confirm') throw refuse('Confirm or reject.', 400);
  if (!validDate(date)) throw refuse('Enter the delivery date.');
  if (date < istDay(reading.sentAt)) throw refuse('The date is before the message was sent.');
  const po = site && transactionId ? await onePo(site, transactionId) : null;
  if (!po) throw refuse('Choose the PO.');
  const group = await WaGroup.findById(reading.groupId).lean();
  if (!(group?.ledgers || []).some((l) => l.site === po.site && l.ledgerId === po.ledgerId)) {
    throw refuse(`${po.voucherNo} is not a PO of this group's supplier.`);
  }
  const chosen = checkItems(po, itemIds);
  const asRead = reading.date === date && reading.po?.site === po.site && reading.po?.transactionId === po.transactionId
    && sameSet(reading.po?.itemIds || [], chosen);
  await claim(reading, {
    ...decided, status: 'CONFIRMED', corrected: !asRead, date,
    po: { site: po.site, transactionId: po.transactionId, voucherNo: po.voucherNo, itemIds: chosen },
  });
  try {
    await addPromises({ site: po.site, transactionId: po.transactionId, voucherNo: po.voucherNo, itemIds: chosen, date, source: 'CONFIRMED', reading, by: who(actor) });
  } catch (err) {
    // Back on the list: a date that was not saved must not look confirmed.
    await DateReading.updateOne({ _id: reading._id }, { $set: { status: 'TO_CONFIRM', date: reading.date ?? null, po: reading.po ?? null }, $unset: { decidedAt: 1, decidedBy: 1, corrected: 1 } });
    throw err;
  }
  return { id: String(reading._id), status: 'CONFIRMED', voucherNo: po.voucherNo, date };
}

/** Two buyers on the same message: the first answer counts. */
async function claim(reading, set) {
  const res = await DateReading.updateOne({ _id: reading._id, status: 'TO_CONFIRM' }, { $set: set });
  if (!res.modifiedCount) throw refuse('Someone has already answered this one.', 409);
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
export const who = (actor) => ({ email: actor?.email || null, name: actor?.name || null });

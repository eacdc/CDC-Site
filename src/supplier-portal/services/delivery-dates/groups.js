/** Which WhatsApp group is which supplier's, and what is switched on for it. */

import { WaGroup, WaOutbox, AuditLog } from '../../db/mongo.js';
import { normaliseGroups } from '../../../whatsapp-monitor/maytapi/normalise.js';
import { connect as connectMonitor } from '../../../whatsapp-monitor/db.js';
import { waGroups as maintenanceGroups } from '../../../maintenance/config.js';
import { SITES } from '../../config/constants.js';
import { poSuppliers } from '../po.js';
import { wa, waSettings } from './whatsapp.js';
import { who } from './promised.js';

const refuse = (message, status = 422) => Object.assign(new Error(message), { status });

export async function listGroups() {
  const groups = await WaGroup.find({}).sort({ name: 1 }).lean();
  return { settings: waSettings(), groups: groups.map(toJson) };
}

function toJson(g) {
  return {
    id: g._id, name: g.name, ledgers: g.ledgers || [], reading: Boolean(g.reading), sendPdf: Boolean(g.sendPdf),
    people: (g.people || []).map((p) => ({ id: p.id, name: p.name, role: p.role || null })),
    lastRunAt: g.lastRunAt || null, lastError: g.lastError || null,
  };
}

/**
 * The office's own groups: watched by the WhatsApp monitor (staff and client
 * groups) or used for maintenance tickets. The number is in these too, and a
 * supplier linked to one would have its POs posted there. When the monitor's
 * list cannot be read nothing is offered, rather than guessing.
 */
async function officeGroups() {
  try {
    const db = await connectMonitor();
    const watched = await db.collection('groups').find({ monitored: true }, { projection: { _id: 1 } }).toArray();
    return new Set([...watched.map((g) => g._id), ...maintenanceGroups().keys()]);
  } catch (err) {
    console.error('[SP][wa] could not read the monitor\'s groups:', err.message);
    throw refuse('Could not check which groups are the office\'s own. Try again in a minute.', 503);
  }
}

/** Groups the number is in that are not set up yet, without the office's own. */
export async function phoneGroups() {
  if (!waSettings().enabled) throw refuse('WhatsApp is not switched on for supplier groups on the server yet.', 409);
  const known = await officeGroups();
  for (const g of await WaGroup.find({}).select('_id').lean()) known.add(g._id);
  return normaliseGroups(await wa.groups()).filter((g) => !known.has(g.id)).sort((a, b) => a.name.localeCompare(b.name));
}

/** Both plants' suppliers, to link to a group. */
export async function groupSuppliers() {
  const lists = await Promise.all(SITES.map(async (site) => (await poSuppliers(site)).map((s) => ({ site, ledgerId: s.ledgerId, name: s.name }))));
  return lists.flat();
}

export async function saveGroup(id, body, actor) {
  if (!/^[\w-]+@g\.us$/.test(String(id))) throw refuse('That is not a WhatsApp group.', 400);
  const before = await WaGroup.findById(id).lean();
  if ((!before || body.reading || body.sendPdf || body.ledgers?.length) && (await officeGroups()).has(id)) {
    throw refuse('That is one of the office\'s own groups, not a supplier\'s.', 409);
  }
  const set = { updatedBy: who(actor) };
  if (body.name !== undefined || !before) set.name = String(body.name || '').trim().slice(0, 120) || id;
  if (body.ledgers !== undefined) {
    const known = await groupSuppliers();
    set.ledgers = (body.ledgers || []).map((l) => {
      const hit = known.find((k) => k.site === l.site && k.ledgerId === Number(l.ledgerId));
      if (!hit) throw refuse('Choose the supplier from the list.');
      return hit;
    });
    // One supplier, one group: otherwise a PO could go to the wrong people.
    for (const l of set.ledgers) {
      const other = await WaGroup.findOne({ _id: { $ne: id }, ledgers: { $elemMatch: { site: l.site, ledgerId: l.ledgerId } } }).lean();
      if (other) throw refuse(`${l.name} is already linked to the group "${other.name}".`, 409);
    }
  }
  if (body.people !== undefined) {
    const roles = new Map((body.people || []).map((p) => [String(p.id), ['SUPPLIER', 'CDC'].includes(p.role) ? p.role : null]));
    set.people = (before?.people || []).map((p) => (roles.has(p.id) ? { ...p, role: roles.get(p.id) } : p));
  }
  for (const key of ['reading', 'sendPdf']) if (body[key] !== undefined) set[key] = Boolean(body[key]);
  const ledgers = set.ledgers || before?.ledgers || [];
  if ((set.reading ?? before?.reading) && !ledgers.length) throw refuse('Link the supplier before switching reading on.');
  if ((set.sendPdf ?? before?.sendPdf) && !ledgers.length) throw refuse('Link the supplier before switching PO PDFs on.');
  // Switched on again after a pause: start from now, not from the backlog.
  if (set.reading && !before?.reading) Object.assign(set, { joinedAt: new Date(), lastTs: null });
  const saved = await WaGroup.findByIdAndUpdate(id, { $set: set }, { upsert: true, new: true }).lean();
  await AuditLog.create({
    action: 'WA_GROUP_CHANGED', entity: 'WA_GROUP', entityId: id, actor: actor?.email || actor?.name || null,
    before: before ? { reading: before.reading, sendPdf: before.sendPdf, ledgers: before.ledgers } : null,
    after: { reading: saved.reading, sendPdf: saved.sendPdf, ledgers: saved.ledgers },
  }).catch((err) => console.warn('[SP][wa] audit of a group change failed:', err.message));
  return toJson(saved);
}

/** The last messages sent, or not sent and why. */
export async function sentLog() {
  const rows = await WaOutbox.find({}).sort({ createdAt: -1 }).limit(50).lean();
  const names = new Map((await WaGroup.find({}).select('name').lean()).map((g) => [g._id, g.name]));
  return rows.map((r) => ({
    id: String(r._id), groupName: names.get(r.groupId) || r.groupId, kind: r.kind, site: r.site, transactionId: r.transactionId,
    voucherNo: r.voucherNo, status: r.status, at: r.sentAt || r.createdAt, lastError: r.lastError || null,
  }));
}

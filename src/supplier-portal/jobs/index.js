/**
 * Background jobs.
 *
 * With SP_WA_ENABLED: every five minutes the suppliers' WhatsApp groups are
 * read for delivery dates, and every minute due PO PDFs are sent
 * (services/delivery-dates).
 *
 * One runs nightly: the delivery-date snapshot. It is deliberately started
 * before the scorecard that consumes
 * it exists: the ERP edits `ExpectedDeliveryDate` in place when a supplier
 * pre-informs a change, so commitment stability can only ever be measured from
 * snapshots taken at the time. Every day without it is data that cannot be
 * recovered afterwards.
 */

import { ensureSupplierPortalReady, DeliveryDateSnapshot } from '../db/mongo.js';
import { SITES } from '../config/constants.js';
import { openLinesForSnapshot } from '../services/erp-po.js';
import { waSettings } from '../services/delivery-dates/whatsapp.js';
import { pollSupplierGroups } from '../services/delivery-dates/read.js';
import { runOutbox } from '../services/delivery-dates/send.js';

/**
 * Snapshot `ExpectedDeliveryDate` on every open PO line.
 *
 * No trigger on `ItemTransactionDetail` — too many concurrent ERP procedures
 * depend on that table for a trigger to be safe. A daily read is enough:
 * commitment stability counts changes, and a change made and reverted within
 * one day is not a commitment anyone relied on.
 */
export async function snapshotDeliveryDates({ sites = SITES } = {}) {
  await ensureSupplierPortalReady();
  const snapshotDate = startOfDay(new Date());
  const summary = {};

  for (const site of sites) {
    try {
      const lines = await openLinesForSnapshot(site);
      if (!lines.length) { summary[site] = { lines: 0 }; continue; }

      const ops = lines.map((line) => ({
        updateOne: {
          filter: { site, transactionDetailId: line.TransactionDetailID, snapshotDate },
          update: {
            $set: {
              site,
              snapshotDate,
              poTransactionId: line.TransactionID,
              poVoucherNo: line.VoucherNo,
              transactionDetailId: line.TransactionDetailID,
              itemId: line.ItemID,
              ledgerId: line.LedgerID,
              expectedDeliveryDate: line.ExpectedDeliveryDate,
              pendingQty: line.PendingQty,
            },
          },
          // Idempotent: running the job twice in a day overwrites rather than
          // duplicating, so a retry after a failure is safe.
          upsert: true,
        },
      }));

      await DeliveryDateSnapshot.bulkWrite(ops, { ordered: false });
      summary[site] = { lines: lines.length };
    } catch (err) {
      console.error(`[SP][jobs] delivery snapshot failed for ${site}:`, err.message);
      summary[site] = { error: err.message };
    }
  }

  return { snapshotDate, summary };
}

/**
 * Commitment stability for a supplier: how often the promised date moved, and
 * by how much in total.
 *
 * Kept separate from on-time percentage on purpose. A supplier who always
 * delivers on the date they most recently promised scores perfectly on
 * on-time and terribly here, and those are two different problems.
 */
export async function commitmentStability(site, { ledgerIds = null, since } = {}) {
  await ensureSupplierPortalReady();
  const filter = { site };
  if (since) filter.snapshotDate = { $gte: since };
  if (ledgerIds?.length) filter.ledgerId = { $in: ledgerIds.map(Number) };

  const rows = await DeliveryDateSnapshot.find(filter)
    .sort({ transactionDetailId: 1, snapshotDate: 1 })
    .lean();

  const byLine = new Map();
  for (const row of rows) {
    const key = row.transactionDetailId;
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push(row);
  }

  const byLedger = new Map();
  for (const [, history] of byLine) {
    let changes = 0;
    let daysSlipped = 0;
    for (let i = 1; i < history.length; i += 1) {
      const prev = history[i - 1].expectedDeliveryDate;
      const curr = history[i].expectedDeliveryDate;
      if (!prev || !curr) continue;
      const delta = Math.round((new Date(curr) - new Date(prev)) / 86400000);
      if (delta === 0) continue;
      changes += 1;
      daysSlipped += delta;
    }
    if (!changes) continue;

    const ledgerId = history[0].ledgerId;
    if (!byLedger.has(ledgerId)) byLedger.set(ledgerId, { ledgerId, lines: 0, changes: 0, daysSlipped: 0 });
    const entry = byLedger.get(ledgerId);
    entry.lines += 1;
    entry.changes += changes;
    entry.daysSlipped += daysSlipped;
  }

  return [...byLedger.values()].sort((a, b) => b.daysSlipped - a.daysSlipped);
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Schedule the snapshot.
 *
 * `setInterval` rather than a cron dependency: this server already runs long
 * and the schedule is "once a day, roughly", not "at 02:00 exactly". The first
 * snapshot runs shortly after boot so a deploy never loses a day.
 */
export function scheduleJobs() {
  if (process.env.SP_DISABLE_JOBS === 'true') {
    console.log('[SP][jobs] disabled by SP_DISABLE_JOBS');
    return null;
  }

  const DAY = 24 * 3600 * 1000;

  const snapshotTimer = setInterval(() => {
    snapshotDeliveryDates().catch((err) => console.error('[SP][jobs] snapshot failed:', err));
  }, DAY);

  // The timer should not keep the process alive on its own.
  snapshotTimer.unref?.();

  // Run the snapshot soon after boot. It is the one job whose data cannot be
  // reconstructed later, so missing a day to a restart matters.
  const initial = setTimeout(() => {
    snapshotDeliveryDates().catch((err) => console.error('[SP][jobs] initial snapshot failed:', err));
  }, 60_000);
  initial.unref?.();

  scheduleWhatsApp();

  console.log('[SP][jobs] scheduled: delivery-date snapshot');
  return { snapshotTimer };
}

/** Supplier WhatsApp groups. Off unless SP_WA_ENABLED=true. */
function scheduleWhatsApp() {
  const settings = waSettings();
  if (!settings.enabled) return;
  const every = (ms, name, job) => setInterval(async () => {
    try {
      await ensureSupplierPortalReady();
      await job();
    } catch (err) { console.error(`[SP][wa] ${name} failed:`, err.message); }
  }, ms).unref?.();
  every(5 * 60_000, 'reading groups', pollSupplierGroups);
  every(60_000, 'sending PO PDFs', runOutbox);
  console.log(`[SP][wa] scheduled: reading supplier groups from ${settings.sharedPhone ? 'the monitor\'s number' : 'their own number'}; sending ${settings.sending ? 'on' : 'off'}, automatic saving ${settings.autoSave ? 'on' : 'off'}`);
}

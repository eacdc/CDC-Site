/**
 * Create PO: the job and client a PO line is for (Manu, 3 Dec 2026: "give
 * option to select a job and client, these are optional, selecting a job will
 * automatically select the client and will be freeze").
 *
 * The ERP keeps both on each PO line, not on the PO (FY 2026-27, Kolkata:
 * 3,005 of 7,583 lines typed without a requisition carry a client, 1,020 a
 * job; 193 of 1,459 multi-line POs mix clients):
 *
 *   ItemTransactionDetail.ClientID                        LedgerMaster, group 1 (Sundry Debtors)
 *   ItemTransactionDetail.RefJobBookingJobCardContentsID  JobBookingJobCardContents id, as text
 *   ItemTransactionDetail.RefJobCardContentNo             its JobCardContentNo, "J09200_26_27[8_8]"
 *
 * A job line's client is the job's (JobBookingJobCard.LedgerID) on 1,028 of
 * 1,029 such lines, so the job sets the client and the client cannot then be
 * changed.
 */

import { query, assertSite, idParam, idSet } from '../db/mssql.js';
import { COMPANY_ID } from '../config/constants.js';

/** LedgerMaster.LedgerGroupID of clients ("Sundry Debtors"; LedgerType "Clients" or "Sundry Debtors"). */
export const CLIENT_LEDGER_GROUP_ID = 1;

const clientCache = new Map();

/** Every active client ledger, by name. Cached for an hour. */
export async function poClients(site, { fresh = false } = {}) {
  assertSite(site);
  const hit = clientCache.get(site);
  if (!fresh && hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.clients;
  const rows = await query(site, `
    SELECT LedgerID, LedgerName, City
    FROM LedgerMaster
    WHERE CompanyID = @companyId
      AND LedgerGroupID = @group
      AND ISNULL(ISLedgerActive,0) = 1
      AND ISNULL(IsDeleted,0) = 0
      AND ISNULL(IsDeletedTransaction,0) = 0
    ORDER BY LedgerName
  `, { companyId: COMPANY_ID, group: CLIENT_LEDGER_GROUP_ID });
  const clients = rows.map((r) => ({
    clientId: Number(r.LedgerID),
    name: String(r.LedgerName || '').trim(),
    city: String(r.City || '').trim() || null,
  }));
  clientCache.set(site, { at: Date.now(), clients });
  return clients;
}

/** Clients by id, for checking a PO: Map(clientId -> client). */
export async function clientsById(site, ids) {
  const wanted = new Set(ids.map(Number).filter((n) => n > 0));
  if (!wanted.size) return new Map();
  let all = await poClients(site);
  // A client made in the last hour is not in the cache yet.
  if ([...wanted].some((id) => !all.some((c) => c.clientId === id))) all = await poClients(site, { fresh: true });
  return new Map(all.filter((c) => wanted.has(c.clientId)).map((c) => [c.clientId, c]));
}

const JOB_COLUMNS = `
  C.JobBookingJobCardContentsID, C.JobCardContentNo, C.PlanContName,
  J.JobBookingID, J.JobBookingNo, J.JobName, J.JobBookingDate, J.LedgerID,
  ISNULL(LM.LedgerName, J.ClientName) AS ClientName,
  ISNULL(J.IsClose,0) AS IsClose, ISNULL(J.IsCancel,0) AS IsCancel`;

const JOB_FROM = `
  FROM JobBookingJobCardContents C
  JOIN JobBookingJobCard J ON J.JobBookingID = C.JobBookingID AND J.CompanyID = C.CompanyID
  LEFT JOIN LedgerMaster LM ON LM.LedgerID = J.LedgerID AND LM.CompanyID = J.CompanyID`;

/** A job card content as the screen shows it. */
export function toJob(r) {
  return {
    jobContentsId: Number(r.JobBookingJobCardContentsID),
    jobRef: String(r.JobCardContentNo || '').trim(),
    jobNo: String(r.JobBookingNo || '').trim(),
    jobName: String(r.JobName || '').trim(),
    contentName: String(r.PlanContName || '').trim() || null,
    jobDate: r.JobBookingDate || null,
    clientId: Number(r.LedgerID) > 0 ? Number(r.LedgerID) : null,
    clientName: String(r.ClientName || '').trim() || null,
  };
}

/**
 * Open jobs (not closed, cancelled or deleted), one row per job card content,
 * newest first, matching every word of `q` in the job number, job name,
 * content name or client. Both plants hold ~19,000 open contents, so the
 * search runs on the server.
 */
export async function searchJobs(site, { q = '', limit = 40 } = {}) {
  assertSite(site);
  const words = String(q || '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  const params = { companyId: COMPANY_ID };
  const match = words.map((w, i) => {
    params[`w${i}`] = `%${w.replace(/[[\]%_]/g, (c) => `[${c}]`)}%`;
    return `AND (C.JobCardContentNo LIKE @w${i} OR J.JobName LIKE @w${i} OR C.PlanContName LIKE @w${i}
                 OR ISNULL(LM.LedgerName, J.ClientName) LIKE @w${i})`;
  }).join('\n      ');
  const rows = await query(site, `
    SELECT TOP (${Math.max(1, Math.min(Number(limit) || 40, 100))}) ${JOB_COLUMNS}
    ${JOB_FROM}
    WHERE J.CompanyID = @companyId
      AND ISNULL(J.IsCancel,0) = 0 AND ISNULL(J.IsClose,0) = 0
      AND ISNULL(J.IsDeletedTransaction,0) = 0 AND ISNULL(C.IsDeletedTransaction,0) = 0
      ${match}
    ORDER BY J.JobBookingDate DESC, C.JobBookingJobCardContentsID DESC
  `, params);
  return rows.map(toJob);
}

/**
 * Job card contents by id, closed ones too (a PO being edited may name one),
 * with whether each can still be ordered for: Map(id -> job).
 */
export async function jobsById(site, ids) {
  assertSite(site);
  const wanted = [...new Set(ids.map(Number).filter((n) => n > 0))];
  if (!wanted.length) return new Map();
  const rows = await query(site, `
    SELECT ${JOB_COLUMNS}, ISNULL(J.IsDeletedTransaction,0) | ISNULL(C.IsDeletedTransaction,0) AS IsDeleted
    ${JOB_FROM}
    WHERE J.CompanyID = @companyId AND C.JobBookingJobCardContentsID IN ${idSet('ids')}
  `, { companyId: COMPANY_ID, ids: idParam(wanted) });
  return new Map(rows.map((r) => [Number(r.JobBookingJobCardContentsID), {
    ...toJob(r),
    open: !Number(r.IsClose) && !Number(r.IsCancel) && !Number(r.IsDeleted),
    deleted: Boolean(Number(r.IsDeleted)),
  }]));
}

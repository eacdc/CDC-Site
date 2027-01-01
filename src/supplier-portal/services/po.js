/**
 * Create PO: the reads.
 *
 * Backs the Create PO tool (eacdc/Create-PO). Everything comes from the ERP:
 * the tool does not use the supplier portal's prices or supplier groups
 * (Manu, 25 Nov 2026: "no connection needed for now, we will re-establish it
 * when needed"). A line's price is checked against the last rate paid to the
 * same supplier for the item (LAST_PAID_CAP_DAYS), and the buyer sees, before
 * ordering, the free stock of the same or a similar item from
 * GetItemDetailsWithBufferTotal_Manu_v6, on the floor and on open POs kept apart.
 *
 * Everything here reads; po-save.js writes.
 */

import { query, assertSite, sql } from '../db/mssql.js';
import { COMPANY_ID, VOUCHER } from '../config/constants.js';
import { getItem, getItems, hsnForItems, lastPaidRates } from './erp-items.js';
import { itemWhere, likeText, ITEM_JOINS } from './item-search.js';
import { supplierLedgers } from './erp-ledgers.js';
import { normaliseGstin } from './supplier-groups.js';
import { PAPER_GROUP_IDS } from './paper/band.js';

/**
 * Where goods are delivered. The text is what the ERP's own POs carry
 * (Kolkata: Panchla on 4,233 POs a year, Tangra on 1,738). Ahmedabad's is the
 * same address with the stored literal "rn" line breaks taken out.
 */
export const DELIVERY_ADDRESSES = {
  KOL: [
    { id: 'panchla', label: 'Panchla (M.J. Industrial Park)',
      address: 'M.J. Industrial Park, Nh-6 Bombay Road Mouza - Satgharia, J.L.No.27, P.O. - Bikihakola, P.S.- Panchla, Dist- Howrah, Pin - 711322' },
    { id: 'tangra', label: 'Tangra',
      address: 'Tangra Industrial Estate - II, 45, Radhanath Chowdhury Road, Kolkata - 700015, India' },
  ],
  AHM: [
    { id: 'dhanvada', label: 'Ahmedabad (Super Industrial Park)',
      address: 'CDC Printers Pvt. Ltd., Super Industrial Park, Plot No. : 46, 47, 52, 53, Village : Dhanvada Taluka : Bavla, Ahmedabad Pin : 382220' },
  ],
};

/**
 * The usual choices, instead of the ERP's free text, which holds about 20
 * spellings of the same terms. Any other number of days is typed as a number
 * (Manu, 29 Dec 2026), so it too is always written "Payment in 21 Days".
 */
export const PAYMENT_TERMS = ['Advance', 'Immediate', 'Payment in 30 Days', 'Payment in 45 Days',
  'Payment in 60 Days', 'Payment in 75 Days', 'Payment in 90 Days', 'Payment in 120 Days'];

/** Days of credit a buyer may type. */
export const PAYMENT_DAYS_MAX = 365;

const paymentInDays = (n) => (n >= 1 && n <= PAYMENT_DAYS_MAX ? `Payment in ${n} Days` : null);

/** One of PAYMENT_TERMS, or "Payment in N Days" for 1 to PAYMENT_DAYS_MAX days, written exactly so. */
export function validPaymentTerms(text) {
  if (PAYMENT_TERMS.includes(text)) return true;
  const m = String(text || '').match(/^Payment in (\d{1,3}) Days$/);
  return Boolean(m) && paymentInDays(Number(m[1])) === text;
}

/**
 * What every new PO starts with, whatever the supplier's last PO said (Manu,
 * 29 Dec 2026). Other terms belong to one PO only: the one they were chosen on.
 */
export const DEFAULT_PAYMENT_TERMS = 'Payment in 90 Days';

/** Every PO this year carries COM and INR. */
export const PURCHASE_DIVISION = 'COM';
export const CURRENCY_CODE = 'INR';

/**
 * The ERP's free-text terms ("Payment in45Days", "IMMIDIATE", "90 DAYS",
 * "Payment in 90 Days\t") in the tool's own wording (validPaymentTerms), or null.
 */
export function normalisePaymentTerms(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return null;
  if (/advance/.test(t)) return 'Advance';
  if (/imm?[ie]d/.test(t)) return 'Immediate';
  const m = t.match(/(\d+)\s*day/);
  return m ? paymentInDays(Number(m[1])) : null;
}

export const TRANSPORT_MODES = ['By Road', 'By Hand', 'Courier', 'By Air'];

/** The standing terms printed on every PO, as on the ERP's own printout. */
export const PO_TERMS = [
  'Quantity - We reserve the right to return excess material beyond the given tolerance.',
  'Quality - As per the company\'s specification, solely and completely as per the competence of the supplier. Quality inspection will be at our site.',
  'Rejection - All rejections shall be returned at the supplier\'s cost.',
  'Invoicing - The invoice shall carry the reference and details given in this PO, accompanied by a packing list and quality certificate.',
  'Confidentiality - The supplier shall keep specifications, drawings and samples confidential and not disclose them to any third party without prior written permission.',
];

// ── reference ───────────────────────────────────────────────────────────────

/** Dropdown lists, the company block for the printout and the next PO number, for one plant. */
export async function poReference(site, { today = new Date() } = {}) {
  assertSite(site);
  const fyYear = financialYearStart(today).getUTCFullYear();
  const [rows, last] = await Promise.all([
    query(site, `
      SELECT TOP 1 CompanyName, Address, City, State, Pincode, GSTIN, CINNo, PAN, MobileNO, Email
      FROM CompanyMaster
      WHERE ISNULL(IsDeletedTransaction,0) = 0
    `),
    // Deleted POs count: the ERP never hands their numbers out again.
    query(site, `
      SELECT MAX(MaxVoucherNo) AS LastNo
      FROM ItemTransactionMain
      WHERE CompanyID = @companyId AND VoucherID = @po AND FYear = @fy
    `, { companyId: COMPANY_ID, po: VOUCHER.PURCHASE_ORDER, fy: `${fyYear}-${fyYear + 1}` }),
  ]);
  const c = rows[0] || {};
  return {
    // A preview, as the ERP shows it. The number is fixed only when the PO is saved.
    nextPoNo: poNumber((Number(last[0]?.LastNo) || 0) + 1, fyYear),
    division: PURCHASE_DIVISION,
    currency: CURRENCY_CODE,
    defaultPaymentTerms: DEFAULT_PAYMENT_TERMS,
    deliveryAddresses: DELIVERY_ADDRESSES[site],
    company: {
      name: c.CompanyName || 'CDC Printers Pvt. Ltd.',
      lines: [c.Address, [c.MobileNO && `Phone ${c.MobileNO}`, c.Email].filter(Boolean).join(' · ')].filter(Boolean),
      state: c.State || null,
      gstin: c.GSTIN || null,
      cin: c.CINNo || null,
      pan: c.PAN || null,
    },
    paymentTerms: PAYMENT_TERMS,
    paymentDaysMax: PAYMENT_DAYS_MAX,
    transportModes: TRANSPORT_MODES,
    terms: PO_TERMS,
  };
}

/** 3999 in the year starting April 2026 -> "PO03999_26_27", the ERP's own format. */
export function poNumber(seq, fyStartYear) {
  const yy = (y) => String(y % 100).padStart(2, '0');
  return `PO${String(seq).padStart(5, '0')}_${yy(fyStartYear)}_${yy(fyStartYear + 1)}`;
}

// ── pending requisitions ──────────────────────────────────────────────────────

/**
 * Purchase requisition lines of this financial year that no PO has picked up.
 *
 * Stores raise indents per job, the buyer groups them into a PREQ, and the
 * PREQ becomes a PO (Kolkata job paper; Ahmedabad raises none). A PO line
 * points back with `RequisitionTransactionID`. A line counts as pending until
 * any PO line for the same requisition and item exists, as on the ERP's own
 * Pending Requisitions screen (about 650 lines in Nov 2026). Subtracting
 * partial quantities instead tripled the list: POs ordered under a substitute
 * item, or in kg without sheets, never "complete" a requisition line.
 *
 * A PREQ line carries no client, so the client is the first job's, from the
 * job number in RefJobCardContentNo.
 */
export async function pendingRequisitions(site, { today = new Date() } = {}) {
  assertSite(site);
  const params = {
    companyId: COMPANY_ID, preq: VOUCHER.PURCHASE_REQUISITION, po: VOUCHER.PURCHASE_ORDER,
    fyStart: { type: sql.Date, value: financialYearStart(today) },
  };
  // Three plain queries joined here: as one statement SQL Server planned the
  // job lookup per row and took 7 s; apart they take about 1.5 s together.
  const [reqs, ordered, jobs] = await Promise.all([
    query(site, `
      SELECT ITM.TransactionID, ITM.VoucherNo, ITM.VoucherDate, ITD.TransID, ITD.ItemID,
             ITD.RequiredQuantity, ITD.StockUnit, ITD.RefJobCardContentNo, ITD.ExpectedDeliveryDate,
             IM.ItemCode, IM.ItemName, G.ItemGroupName, U.UserName AS CreatedByName
      FROM ItemTransactionMain ITM
      JOIN ItemTransactionDetail ITD
        ON ITD.TransactionID = ITM.TransactionID AND ITD.CompanyID = ITM.CompanyID
      JOIN ItemMaster IM ON IM.ItemID = ITD.ItemID AND IM.CompanyID = ITM.CompanyID
      LEFT JOIN ItemGroupMaster G ON G.ItemGroupID = IM.ItemGroupID AND G.CompanyID = IM.CompanyID
      LEFT JOIN UserMaster U ON U.UserID = ITM.CreatedBy
      WHERE ITM.CompanyID = @companyId
        AND ITM.VoucherID = @preq
        AND ITM.VoucherDate >= @fyStart
        AND ISNULL(ITM.IsDeletedTransaction,0) = 0
        AND ISNULL(ITD.IsDeletedTransaction,0) = 0
        AND ISNULL(ITD.IsCancelled,0) = 0
        AND ISNULL(ITD.IsCompleted,0) = 0
        AND ITD.RequiredQuantity > 0
    `, params),
    query(site, `
      SELECT DISTINCT ITD.RequisitionTransactionID, ITD.ItemID
      FROM ItemTransactionDetail ITD
      JOIN ItemTransactionMain ITM
        ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @po
       AND ISNULL(ITM.IsDeletedTransaction,0) = 0
       AND ITM.VoucherDate >= @fyStart
      WHERE ITD.CompanyID = @companyId
        AND ISNULL(ITD.IsDeletedTransaction,0) = 0
        AND ISNULL(ITD.RequisitionTransactionID,0) > 0
    `, params),
    query(site, `
      SELECT J.JobBookingNo, J.LedgerID, ISNULL(LM.LedgerName, J.ClientName) AS ClientName
      FROM JobBookingJobCard J
      LEFT JOIN LedgerMaster LM ON LM.LedgerID = J.LedgerID AND LM.CompanyID = J.CompanyID
      WHERE J.CompanyID = @companyId
        AND J.JobBookingDate >= DATEADD(MONTH, -6, @fyStart)
    `, params),
  ]);

  const done = new Set(ordered.map((o) => `${o.RequisitionTransactionID}:${o.ItemID}`));
  const jobByNo = new Map(jobs.map((j) => [String(j.JobBookingNo).trim().toUpperCase(), j]));

  return reqs
    .filter((r) => !done.has(`${r.TransactionID}:${r.ItemID}`))
    .sort((a, b) => (new Date(b.VoucherDate) - new Date(a.VoucherDate))
      || (Number(b.TransactionID) - Number(a.TransactionID)) || (a.TransID - b.TransID))
    .map((r) => {
      const job = jobByNo.get(firstJobNo(r.RefJobCardContentNo));
      return {
        reqLineId: `${r.TransactionID}:${r.TransID}`,
        requisitionTransactionId: Number(r.TransactionID),
        reqNo: r.VoucherNo,
        reqDate: r.VoucherDate,
        itemId: Number(r.ItemID),
        itemCode: r.ItemCode,
        itemName: r.ItemName,
        groupName: r.ItemGroupName,
        jobRef: r.RefJobCardContentNo,
        clientId: job?.LedgerID != null ? Number(job.LedgerID) : null,
        clientName: job?.ClientName || null,
        reqQty: r.RequiredQuantity,
        pendingQty: r.RequiredQuantity,
        unit: r.StockUnit,
        // The date stores asked for; the ERP's PO screen starts the line with it.
        expectedDate: r.ExpectedDeliveryDate || null,
        createdBy: r.CreatedByName || null,
      };
    });
}

/** "J09030_26_27[1_1],J09031_26_27[1_1]" -> "J09030_26_27". */
export function firstJobNo(ref) {
  const m = String(ref || '').match(/[A-Z]\d+_\d+_\d+/i);
  return m ? m[0].toUpperCase() : null;
}

/** 1 April of the financial year `date` falls in. */
export function financialYearStart(date = new Date()) {
  const d = new Date(date);
  const year = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return new Date(Date.UTC(year, 3, 1));
}

// ── suppliers and items ─────────────────────────────────────────────────────

function toSupplier(ledger) {
  return {
    ledgerId: Number(ledger.LedgerID),
    name: ledger.LedgerName,
    gstin: normaliseGstin(ledger.GSTNo),
    state: ledger.State || null,
    city: ledger.City || null,
  };
}

/**
 * The supplier dropdown: every supplier ordered from since the start of last
 * financial year (about 150 in Kolkata), as the ERP lists them.
 */
export async function poSuppliers(site, { today = new Date() } = {}) {
  assertSite(site);
  const since = financialYearStart(today);
  since.setUTCFullYear(since.getUTCFullYear() - 1);
  const [ledgers, lastPos] = await Promise.all([
    supplierLedgers(site),
    query(site, `
      WITH P AS (
        SELECT ITM.LedgerID, ITM.VoucherDate,
               ROW_NUMBER() OVER (PARTITION BY ITM.LedgerID ORDER BY ITM.VoucherDate DESC, ITM.TransactionID DESC) AS rn
        FROM ItemTransactionMain ITM
        WHERE ITM.CompanyID = @companyId
          AND ITM.VoucherID = @po
          AND ITM.VoucherDate >= @since
          AND ISNULL(ITM.IsDeletedTransaction,0) = 0
      )
      SELECT LedgerID, VoucherDate FROM P WHERE rn = 1
    `, { companyId: COMPANY_ID, po: VOUCHER.PURCHASE_ORDER, since: { type: sql.Date, value: since } }),
  ]);
  const lastPo = new Map(lastPos.map((r) => [Number(r.LedgerID), r]));
  return ledgers
    .filter((l) => lastPo.has(Number(l.LedgerID)))
    .map((l) => {
      const po = lastPo.get(Number(l.LedgerID));
      return {
        ...toSupplier(l),
        lastPoDate: po.VoucherDate || null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The most item-master matches one search sends. */
const ITEM_MATCH_LIMIT = 500;

/**
 * Rows for the "Add item" table: one per item and supplier it was bought
 * from within LAST_PAID_CAP_DAYS, with that supplier's last rate and date.
 * With `supplierLedgerId`, only that supplier's rows unless `allSuppliers`.
 * With search text or item filters (item-search.js), also every active ERP
 * item that matches, on a row with no supplier when no row above holds it,
 * since an item never bought can be ordered too. Rows of the chosen supplier
 * come first, then by item name.
 * Kolkata buys about 4,000 item-supplier pairs a year, more than `limit`:
 * the latest are sent, with `more` true, and searching reaches the rest.
 */
export async function poItems(site, {
  q = '', filters = {}, supplierLedgerId = null, allSuppliers = false, limit = 1500,
} = {}) {
  assertSite(site);
  const { where, params } = itemWhere(q, filters);
  const supplierText = String(filters.supplierName || '').trim().slice(0, 100);
  const wanted = supplierLedgerId != null ? Number(supplierLedgerId) : null;
  const onlyWanted = wanted != null && !allSuppliers;
  const [bought, found] = await Promise.all([
    LAST_PAID_CAP_DAYS > 0 ? query(site, `
      WITH L AS (
        SELECT ITD.ItemID, ITM.LedgerID, ITD.PurchaseRate, ITD.PurchaseUnit, ITM.VoucherDate,
               ROW_NUMBER() OVER (PARTITION BY ITD.ItemID, ITM.LedgerID
                                  ORDER BY ITM.VoucherDate DESC, ITD.TransactionDetailID DESC) AS rn
        FROM ItemTransactionDetail ITD
        JOIN ItemTransactionMain ITM ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @po
        JOIN ItemMaster IM ON IM.ItemID = ITD.ItemID AND IM.CompanyID = ITD.CompanyID
        ${where.length ? ITEM_JOINS : ''}
        WHERE ITD.CompanyID = @companyId AND ITD.PurchaseRate > 0
          AND ITM.VoucherDate >= DATEADD(DAY, -@days, GETDATE())
          AND ISNULL(ITM.IsDeletedTransaction,0) = 0
          AND ISNULL(ITD.IsDeletedTransaction,0) = 0
          AND ISNULL(ITD.IsCancelled,0) = 0
          ${onlyWanted ? 'AND ITM.LedgerID = @ledgerId' : ''}
          ${where.map((w) => `AND ${w}`).join(' ')}
      )
      SELECT TOP (@limit) L.ItemID, L.LedgerID, LM.LedgerName, L.PurchaseRate, L.PurchaseUnit, L.VoucherDate
      FROM L
      LEFT JOIN LedgerMaster LM ON LM.LedgerID = L.LedgerID AND LM.CompanyID = @companyId
      WHERE L.rn = 1
        ${supplierText ? 'AND LM.LedgerName LIKE @supplierText' : ''}
      ORDER BY L.VoucherDate DESC
    `, {
      po: VOUCHER.PURCHASE_ORDER,
      companyId: COMPANY_ID,
      days: { type: sql.Int, value: LAST_PAID_CAP_DAYS },
      ledgerId: { type: sql.BigInt, value: wanted },
      supplierText: likeText(supplierText),
      limit: { type: sql.Int, value: limit + 1 },
      ...params,
    }) : [],
    where.length ? query(site, `
      SELECT TOP (@limit) IM.ItemID
      FROM ItemMaster IM
      ${ITEM_JOINS}
      WHERE IM.CompanyID = @companyId AND ISNULL(IM.IsDeleted,0) = 0 AND IM.ISItemActive = 1
        ${where.map((w) => `AND ${w}`).join(' ')}
      ORDER BY IM.ItemName
    `, { companyId: COMPANY_ID, limit: { type: sql.Int, value: ITEM_MATCH_LIMIT + 1 }, ...params }) : [],
  ]);
  const more = bought.length > limit || found.length > ITEM_MATCH_LIMIT;
  bought.length = Math.min(bought.length, limit);
  found.length = Math.min(found.length, ITEM_MATCH_LIMIT);

  const ids = [...new Set([...bought.map((r) => Number(r.ItemID)), ...found.map((r) => Number(r.ItemID))])];
  if (!ids.length) return { items: [], more: false };
  const [items, hsn] = await Promise.all([getItems(site, ids), hsnForItems(site, ids)]);
  const itemRow = (id) => items.get(id) || items.get(String(id));

  const out = [];
  const withRow = new Set();
  for (const r of bought) {
    const row = itemRow(Number(r.ItemID));
    if (!row) continue;
    withRow.add(Number(r.ItemID));
    out.push({
      ...addItemRow(row, hsn),
      bought: true,
      supplierLedgerId: Number(r.LedgerID),
      supplierName: r.LedgerName || null,
      lastPaidRate: { rate: Math.round(Number(r.PurchaseRate) * 10000) / 10000, unit: String(r.PurchaseUnit || '').trim() },
      lastPaidDate: r.VoucherDate || null,
    });
  }
  for (const r of found) {
    const id = Number(r.ItemID);
    if (withRow.has(id)) continue;
    const row = itemRow(id);
    if (!row) continue;
    withRow.add(id);
    out.push({ ...addItemRow(row, hsn), bought: false, supplierLedgerId: null, supplierName: null, lastPaidRate: null, lastPaidDate: null });
  }
  out.sort((a, b) =>
    (Number(b.supplierLedgerId === wanted && wanted != null) - Number(a.supplierLedgerId === wanted && wanted != null))
    || (Number(b.bought) - Number(a.bought))
    || a.itemName.localeCompare(b.itemName)
    || String(a.supplierName || '').localeCompare(String(b.supplierName || '')));
  return { items: out, more };
}

/** An item for the "Add item" table: what a PO line needs plus its spec columns. */
function addItemRow(row, hsn) {
  return {
    ...toPoItem(row, hsn.get(row.ItemID) || hsn.get(String(row.ItemID))),
    quality: String(row.Quality || '').trim() || null,
    mill: String(row.Manufecturer || '').trim() || null,
  };
}

// ── one line: item, prices, last paid, stock ────────────────────────────────

/** The item as the PO screen needs it: units, sizes, pack, HSN and GST %. */
export function toPoItem(row, hsn) {
  const purchaseUnit = String(row.PurchaseUnit || '').trim() || String(row.StockUnit || '').trim();
  return {
    itemId: Number(row.ItemID),
    itemCode: row.ItemCode,
    itemName: row.ItemName,
    groupId: Number(row.ItemGroupID),
    groupName: row.ItemGroupName || null,
    stockUnit: String(row.StockUnit || '').trim(),
    purchaseUnit,
    gsm: numberOrNull(row.GSM),
    sizeW: numberOrNull(row.SizeW),
    sizeL: numberOrNull(row.SizeL),
    qtyPerPack: numberOrNull(row.UnitPerPacking) || null,
    hsnCode: hsn?.HSNCode || null,
    hsnName: hsn?.ProductHSNName || null,
    gstPct: hsn ? Number(hsn.GSTTaxPercentage) || 0 : null,
  };
}

function numberOrNull(v) {
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) ? null : n;
}

/**
 * Everything one PO line shows: the item, the last rate paid to each
 * supplier for it, the last price paid to anyone, the item master's rate and
 * the buffer stock.
 */
export async function itemContext(site, itemId, { clientId = null } = {}) {
  assertSite(site);
  const id = Number(itemId);
  const row = await getItem(site, id);
  if (!row) return null;

  const [hsn, paid, master, bySupplier] = await Promise.all([
    hsnForItems(site, [id]),
    lastPaidRates(site, [id]),
    // The ERP's PO screen starts the rate here. Few items have it updated
    // (62 of 2,442 bought this year), so it is shown, never trusted as a price.
    query(site, `
      SELECT PurchaseRate FROM ItemMaster WHERE ItemID = @itemId AND CompanyID = @companyId
    `, { itemId: { type: sql.BigInt, value: id }, companyId: COMPANY_ID }),
    supplierLastPaid(site, id),
  ]);
  const item = toPoItem(row, hsn.get(row.ItemID) || hsn.get(String(row.ItemID)));
  const last = paid.get(row.ItemID) || paid.get(String(row.ItemID)) || null;
  const masterRate = Number(master[0]?.PurchaseRate) > 0 ? Number(master[0].PurchaseRate) : null;

  return {
    item,
    masterRate: masterRate != null ? { rate: masterRate, unit: item.purchaseUnit } : null,
    // The most a line may be ordered at from each supplier (LAST_PAID_CAP_DAYS).
    lastPaidBySupplier: bySupplier,
    lastPaid: last ? {
      rate: last.rate, unit: last.uom, supplierName: last.supplierName, poNo: last.voucherNo, poDate: last.date,
    } : null,
    stock: PAPER_GROUP_IDS.includes(item.groupId) ? await bufferStock(site, row, { clientId }) : [],
  };
}

/**
 * A line may be ordered at or below the last rate paid to the same supplier
 * for the item within this many days; above it is a fix the buyer can
 * ignore. An item not bought from the supplier in that time can go at any
 * rate (Manu, 23 and 25 Nov 2026).
 */
export const LAST_PAID_CAP_DAYS = 365;

/**
 * The last rate paid to each supplier for one item, within
 * LAST_PAID_CAP_DAYS: the most a line from that supplier may be ordered at.
 *
 * @returns {Promise<Array<{ledgerId, supplierName, rate, unit, poNo, poDate}>>}
 */
export async function supplierLastPaid(site, itemId, { days = LAST_PAID_CAP_DAYS } = {}) {
  assertSite(site);
  if (!(days > 0)) return [];
  const rows = await query(site, `
    WITH L AS (
      SELECT ITM.LedgerID, ITD.PurchaseRate, ITD.PurchaseUnit, ITM.VoucherNo, ITM.VoucherDate,
             ROW_NUMBER() OVER (PARTITION BY ITM.LedgerID ORDER BY ITM.VoucherDate DESC, ITD.TransactionDetailID DESC) AS rn
      FROM ItemTransactionDetail ITD
      JOIN ItemTransactionMain ITM ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @po
      WHERE ITD.ItemID = @itemId AND ITD.CompanyID = @companyId AND ITD.PurchaseRate > 0
        AND ITM.VoucherDate >= DATEADD(DAY, -@days, GETDATE())
        AND ISNULL(ITM.IsDeletedTransaction,0) = 0
        AND ISNULL(ITD.IsDeletedTransaction,0) = 0
        AND ISNULL(ITD.IsCancelled,0) = 0
    )
    SELECT L.LedgerID, LM.LedgerName, L.PurchaseRate, L.PurchaseUnit, L.VoucherNo, L.VoucherDate
    FROM L
    LEFT JOIN LedgerMaster LM ON LM.LedgerID = L.LedgerID AND LM.CompanyID = @companyId
    WHERE L.rn = 1
  `, {
    itemId: { type: sql.BigInt, value: Number(itemId) },
    companyId: COMPANY_ID,
    po: VOUCHER.PURCHASE_ORDER,
    days: { type: sql.Int, value: days },
  });
  return rows.map((r) => ({
    ledgerId: Number(r.LedgerID),
    supplierName: r.LedgerName || null,
    // PurchaseRate is a `real`: 16.32 comes back as 16.31999969482422.
    rate: Math.round(Number(r.PurchaseRate) * 10000) / 10000,
    unit: String(r.PurchaseUnit || '').trim(),
    poNo: r.VoucherNo,
    poDate: r.VoucherDate,
  }));
}

/**
 * What the PO tool counts as "similar" stock is narrower than the ERP's
 * buffer tolerances (CompanyMaster BufferGSMMinus/Plus, BufferSizeMinus/Plus),
 * which the buffer proc and the Inventory Summary Tool use in full:
 *   GSM   half the ERP's (Manu, 3 Dec 2026: "half of what is in our sql
 *         procedure"): +-10% in both plants becomes +-5%;
 *   size  -1% / +5% of the length and width ordered, in both plants (Manu,
 *         3 Dec 2026, "for this tool only"), against the ERP's -4%/+18%
 *         (Kolkata) and -3%/+10% (Ahmedabad).
 * Paper that has been on the floor for more than OLD_STOCK_DAYS days counts
 * up to OLD_STOCK_PLUS_MM bigger on each side (Manu, 31 Dec 2026), in this
 * tool only; its minus side and its GSM stay as above. A lot's age runs from
 * its GRN date, and only the old lots' kg count at the bigger size.
 * All of it lies inside what GetItemDetailsWithBufferTotal_Manu_v6 returns,
 * so filtering the proc's rows is enough.
 */
export const GSM_TOLERANCE_SHARE = 0.5;
export const SIZE_TOLERANCE_PCT = { minus: 1, plus: 5 };
export const OLD_STOCK_DAYS = 100;
export const OLD_STOCK_PLUS_MM = 100;

/** The tool's tolerances, in %, from the ERP's. */
export function poTolerances(erp) {
  return {
    gsmMinus: (Number(erp?.gsmMinus) || 0) * GSM_TOLERANCE_SHARE,
    gsmPlus: (Number(erp?.gsmPlus) || 0) * GSM_TOLERANCE_SHARE,
    sizeMinus: SIZE_TOLERANCE_PCT.minus,
    sizePlus: SIZE_TOLERANCE_PCT.plus,
  };
}

const toleranceCache = new Map();

/** CompanyMaster's buffer tolerances, in %, as the proc reads them (TOP 1). */
async function bufferTolerances(site) {
  const hit = toleranceCache.get(site);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.tol;
  const [r] = await query(site, `
    SELECT TOP 1 BufferGSMMinus, BufferGSMPlus, BufferSizeMinus, BufferSizePlus FROM CompanyMaster
  `);
  const tol = {
    gsmMinus: Number(r?.BufferGSMMinus) || 0,
    gsmPlus: Number(r?.BufferGSMPlus) || 0,
    sizeMinus: Number(r?.BufferSizeMinus) || 0,
    sizePlus: Number(r?.BufferSizePlus) || 0,
  };
  toleranceCache.set(site, { at: Date.now(), tol });
  return tol;
}

/**
 * Whether a row of the buffer proc is within the tolerances `tol` (in %, as
 * poTolerances gives them) of the item being ordered, by the proc's own
 * matching: GSM in range; a sheet's size either way round; a reel's width at
 * 1, 1/2 or 2 times. The item itself always is. `tol.sizePlusMm` lets the plus
 * side of a size reach that many mm when that is more than `sizePlus` %.
 */
export function withinBuffer(r, ordered, tol) {
  if (Number(r.ItemID) === Number(ordered.ItemID)) return true;
  const eps = 1e-9;
  const inRange = (value, centre, minusPct, plusPct, plusMm = 0) => {
    const v = Number(value) || 0;
    const plus = Math.max((centre * plusPct) / 100, centre > 0 ? plusMm : 0);
    return v >= centre - (centre * minusPct) / 100 - eps && v <= centre + plus + eps;
  };
  const gsm = Math.round(Number(ordered.GSM) || 0);
  if (!inRange(r.GSM, gsm, tol.gsmMinus, tol.gsmPlus)) return false;
  const w = Number(ordered.SizeW) || 0;
  const l = Number(ordered.SizeL) || 0;
  if (w === 0 && l === 0) return true;
  const size = (value, centre) => inRange(value, centre, tol.sizeMinus, tol.sizePlus, tol.sizePlusMm);
  if (Number(r.ItemGroupID) === 2) {
    return size(r.SizeW, w) || size(r.SizeW, w / 2) || size(r.SizeW, w * 2);
  }
  return (size(r.SizeW, w) && size(r.SizeL, l)) || (size(r.SizeL, w) && size(r.SizeW, l));
}

/**
 * The proc's rows that count as this or a similar item, as the page wants
 * them. A floor row beyond the usual size but within the old-stock one counts
 * for its old lots only. Bookings are per item and tag, not per lot, so they
 * are taken from the newer lots first: whatever is free, up to the old kg.
 */
export function similarStock(rows, ordered, tol) {
  const oldTol = { ...tol, sizePlusMm: OLD_STOCK_PLUS_MM };
  return rows.flatMap((r) => {
    if (withinBuffer(r, ordered, tol)) return [toStockRow(r)];
    const oldKg = Number(r.OldStockKG) || 0;
    if (r.Section !== 'ON FLOOR' || !(oldKg > 0) || !withinBuffer(r, ordered, oldTol)) return [];
    const row = toStockRow(r);
    const freeKg = Math.min(Number(row.freeKg) || 0, oldKg);
    return [{
      ...row,
      stockType: freeKg > 0 ? row.stockType : 'Fully Booked',
      stockKg: oldKg,
      bookedKg: Math.round((oldKg - freeKg) * 100) / 100,
      freeKg,
      oldStock: true,
      ageDays: r.OldestDays ?? null,
    }];
  });
}

/**
 * Free stock of this or a similar paper item, from the buffer proc, as the
 * page wants it: one row per item and client tag on the floor, one row per
 * open PO on order. Only rows within the tool's tolerances (similarStock):
 * what the page shows is also what decides approval.
 */
export async function bufferStock(site, row, { clientId = null } = {}) {
  assertSite(site);
  const tol = poTolerances(await bufferTolerances(site));
  const rows = await query(site, `
    EXEC dbo.GetItemDetailsWithBufferTotal_Manu_v6
      @Quality = @quality, @GSM = @gsm, @SizeW = @sizeW, @SizeL = @sizeL,
      @CompanyID = @companyId, @ItemID = @itemId, @ClientID = @clientId,
      @OldDays = @oldDays, @OldSizePlusMM = @oldPlusMm
  `, {
    quality: { type: sql.NVarChar(255), value: String(row.Quality || '').trim() },
    gsm: { type: sql.Int, value: Math.round(Number(row.GSM) || 0) },
    sizeW: { type: sql.Float, value: Number(row.SizeW) || 0 },
    sizeL: { type: sql.Float, value: Number(row.SizeL) || 0 },
    companyId: COMPANY_ID,
    itemId: { type: sql.BigInt, value: Number(row.ItemID) },
    clientId: { type: sql.BigInt, value: clientId != null && clientId !== '' ? Number(clientId) : null },
    oldDays: OLD_STOCK_DAYS,
    oldPlusMm: { type: sql.Float, value: OLD_STOCK_PLUS_MM },
  });
  return similarStock(rows, row, tol);
}

export function toStockRow(r) {
  return {
    section: r.Section,
    stockType: r.StockType,
    matchType: r.MatchType,
    itemId: Number(r.ItemID),
    itemName: r.ItemName,
    gsmDiff: r.GSMDiff,
    sizeWDiff: r.SizeWDiff,
    sizeLDiff: r.SizeLDiff,
    stockKg: r.StockKG,
    bookedKg: r.BookedKG,
    freeKg: r.FreeKG,
    clientTag: r.ClientTag,
    clientTagName: r.ClientTagName || null,
    refNo: r.RefNo || null,
    poDate: r.PODate || null,
    supplierName: r.SupplierName || null,
    expectedDeliveryDate: r.ExpectedDeliveryDate || null,
    daysLate: r.DaysLate,
  };
}


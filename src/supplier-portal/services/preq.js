/**
 * Create PO: purchase requisitions made from indents, the start of the
 * Indent -> PREQ -> PO chain (Manu, 2 Dec 2026).
 *
 * Stores raise an indent (VoucherID -8, one line, one job component short of
 * paper). The buyer groups indents into a purchase requisition (-9, PREQ);
 * the PO is then made from the PREQ. Kolkata only: Ahmedabad raises no
 * indents.
 *
 * What the ERP's own Purchase Requisition screen writes, studied on
 * PREQ00668_26_27 (6 lines from 6 indents of J09452_26_27) and the 1,885
 * PREQ lines of FY 2026-27:
 *
 *   ItemTransactionMain    1 row, VoucherID -9, LedgerID 0, TotalQuantity =
 *                          the lines' quantities, amounts 0, text columns ' '
 *   ItemTransactionDetail  1 per item: the selected indents of one item become
 *                          one line (240 lines merge several), RequiredQuantity
 *                          = their total unless the buyer changes it (8 lines),
 *                          RefJobBookingJobCardContentsID = the job component
 *                          IDs glued with no separator and RefJobCardContentNo
 *                          = their numbers joined by commas, as on PO lines;
 *                          CurrentStockInStockUnit = ItemMaster.PhysicalStock
 *                          and the same in the purchase unit; approved by Admin
 *                          and audit-approved at save (all 1,885 lines)
 *   the indent lines       RequisitionTransactionID = the PREQ and
 *                          RequisitionItemID = the item; nothing else on them
 *                          changes, not even ModifiedDate
 *
 * The ERP's screen also lets a line be typed with no indent (171 of the
 * year's lines); this tool makes requisitions from indents only.
 *
 * In one transaction, with the number allocated under a lock (erp-voucher.js)
 * and the indents claimed only if no requisition took them meanwhile.
 */

import PoMath from '../lib/po-math.cjs';
import { query, assertSite, sql, idParam, idSet, withTransaction, txQuery } from '../db/mssql.js';
import { ensureSupplierPortalReady, AuditLog } from '../db/mongo.js';
import { COMPANY_ID, VOUCHER, VOUCHER_PREFIX } from '../config/constants.js';
import { allocateVoucherNo, financialYearFor } from './erp-voucher.js';
import { erpNow, erpToday } from '../lib/erp-time.js';
import { erpWritesEnabled } from './erp-receiving.js';
import { financialYearStart } from './po.js';

const M = PoMath;

/** The ERP stamps every requisition line approved by Admin (UserID 2) at save. */
const ERP_APPROVER_USER_ID = 2;

/** nvarchar(512) holds 256 characters. */
const REF_MAX = 256;

/** The most lines one requisition takes from the tool (the largest this year had 14). */
const MAX_LINES = 50;

export class PreqRejected extends Error {
  constructor(problems) {
    super(problems.length === 1 ? problems[0] : `${problems.length} things stop this requisition: ${problems.join(' ')}`);
    this.status = 422;
    this.problems = problems;
  }
}

// ── reading ─────────────────────────────────────────────────────────────────

const INDENT_SQL = (where) => `
  SELECT ITD.TransactionDetailID, ITM.TransactionID, ITM.VoucherNo, ITM.VoucherDate,
         ITD.ItemID, ITD.RequiredQuantity, ITD.StockUnit, ITD.JobBookingJobCardContentsID,
         IM.ItemCode, IM.ItemName, IM.ItemGroupID, IM.StockUnit AS ItemStockUnit, IM.PurchaseUnit,
         IM.SizeL, IM.SizeW, IM.GSM, IM.PhysicalStock, G.ItemGroupName,
         C.JobCardContentNo, J.JobBookingNo, J.JobName, ISNULL(LM.LedgerName, J.ClientName) AS ClientName,
         U.UserName AS CreatedByName
  FROM ItemTransactionDetail ITD
  JOIN ItemTransactionMain ITM ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @indent
  JOIN ItemMaster IM ON IM.ItemID = ITD.ItemID AND IM.CompanyID = ITD.CompanyID
  LEFT JOIN ItemGroupMaster G ON G.ItemGroupID = IM.ItemGroupID AND G.CompanyID = IM.CompanyID
  LEFT JOIN JobBookingJobCardContents C
    ON C.JobBookingJobCardContentsID = ITD.JobBookingJobCardContentsID AND C.CompanyID = ITD.CompanyID
  LEFT JOIN JobBookingJobCard J ON J.JobBookingID = C.JobBookingID AND J.CompanyID = C.CompanyID
  LEFT JOIN LedgerMaster LM ON LM.LedgerID = J.LedgerID AND LM.CompanyID = J.CompanyID
  LEFT JOIN UserMaster U ON U.UserID = ITM.CreatedBy
  WHERE ITD.CompanyID = @companyId
    AND ISNULL(ITM.IsDeletedTransaction,0) = 0
    AND ISNULL(ITD.IsDeletedTransaction,0) = 0
    AND ISNULL(ITD.IsCancelled,0) = 0
    AND ISNULL(ITD.IsCompleted,0) = 0
    AND ISNULL(ITD.RequisitionTransactionID,0) = 0
    ${where}
`;

function toIndent(r) {
  return {
    indentLineId: String(r.TransactionDetailID),
    indentNo: r.VoucherNo,
    indentDate: r.VoucherDate,
    itemId: Number(r.ItemID),
    itemCode: r.ItemCode,
    itemName: r.ItemName,
    groupName: r.ItemGroupName || null,
    qty: Number(r.RequiredQuantity) || 0,
    unit: String(r.StockUnit || r.ItemStockUnit || '').trim(),
    jobContentsId: r.JobBookingJobCardContentsID != null ? String(r.JobBookingJobCardContentsID) : null,
    jobRef: r.JobCardContentNo || null,
    jobName: r.JobName || null,
    clientName: r.ClientName || null,
    // The ERP's own figure, which its screen shows and copies onto the requisition.
    stock: Number(r.PhysicalStock) || 0,
    createdBy: r.CreatedByName || null,
  };
}

/**
 * Indent lines of this financial year that no requisition has taken: the
 * ERP's "Indent List" (57 lines in Kolkata on 2 Dec 2026, all paper, each for
 * a job), with each item's last PO date.
 */
export async function pendingIndents(site, { today = new Date() } = {}) {
  assertSite(site);
  const params = {
    companyId: COMPANY_ID, indent: VOUCHER.INDENT, po: VOUCHER.PURCHASE_ORDER,
    fyStart: { type: sql.Date, value: financialYearStart(today) },
  };
  const rows = await query(site, INDENT_SQL('AND ITM.VoucherDate >= @fyStart'), params);
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((r) => Number(r.ItemID)))];
  const lastPos = await query(site, `
    SELECT ITD.ItemID, MAX(ITM.VoucherDate) AS LastPoDate
    FROM ItemTransactionDetail ITD
    JOIN ItemTransactionMain ITM ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @po
    WHERE ITD.CompanyID = @companyId AND ITD.ItemID IN ${idSet('itemIds')}
      AND ISNULL(ITM.IsDeletedTransaction,0) = 0 AND ISNULL(ITD.IsDeletedTransaction,0) = 0
    GROUP BY ITD.ItemID
  `, { ...params, itemIds: idParam(ids) });
  const lastPo = new Map(lastPos.map((r) => [Number(r.ItemID), r.LastPoDate]));
  return rows
    .map((r) => ({ ...toIndent(r), lastPoDate: lastPo.get(Number(r.ItemID)) || null }))
    .sort((a, b) => a.itemName.localeCompare(b.itemName) || (new Date(a.indentDate) - new Date(b.indentDate)));
}

// ── working a requisition out ───────────────────────────────────────────────

/**
 * The requisition as it would be written, from the screen's body:
 *
 *   { lines: [{ itemId, indentLineIds: ['131024', ...], qty, expectedDate }], remark }
 *
 * Every indent is read again: it must still be waiting, for that item, and
 * used once. Lines of the same item are merged. Throws PreqRejected.
 */
export async function preparePreq(site, body, { today = erpToday() } = {}) {
  assertSite(site);
  const problems = [];
  const input = Array.isArray(body?.lines) ? body.lines : [];
  if (!input.length) throw new PreqRejected(['Pick at least one indent.']);

  const wanted = input.flatMap((l) => (Array.isArray(l.indentLineIds) ? l.indentLineIds : []).map(String));
  if (!wanted.length) throw new PreqRejected(['Pick at least one indent.']);
  if (new Set(wanted).size !== wanted.length) problems.push('An indent is on two lines.');

  const rows = await query(site, INDENT_SQL(`AND ITD.TransactionDetailID IN ${idSet('ids')}`), {
    companyId: COMPANY_ID, indent: VOUCHER.INDENT,
    ids: idParam(wanted.map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  });
  const byId = new Map(rows.map((r) => [String(r.TransactionDetailID), r]));

  const todayIso = today.toISOString().slice(0, 10);
  const merged = new Map();
  for (const l of input) {
    const itemId = Number(l.itemId);
    const indents = [];
    for (const id of (l.indentLineIds || []).map(String)) {
      const r = byId.get(id);
      if (!r) { problems.push(`Indent line ${id} is no longer waiting: a requisition took it, or it was closed or deleted.`); continue; }
      if (Number(r.ItemID) !== itemId) { problems.push(`${r.VoucherNo} is for ${r.ItemCode}, not the line's item.`); continue; }
      indents.push(r);
    }
    if (!indents.length) continue;
    const label = indents[0].ItemCode;
    const indentQty = M.round(indents.reduce((s, r) => s + (Number(r.RequiredQuantity) || 0), 0), 3);
    const qty = l.qty == null || l.qty === '' ? indentQty : Number(l.qty);
    if (!(qty > 0)) problems.push(`${label}: enter a quantity.`);
    const expected = /^\d{4}-\d{2}-\d{2}$/.test(String(l.expectedDate || '')) ? l.expectedDate : todayIso;
    if (expected < todayIso) problems.push(`${label}: the expected date is in the past.`);

    const line = merged.get(itemId);
    if (line) {
      line.indents.push(...indents);
      line.indentQty = M.round(line.indentQty + indentQty, 3);
      line.qty = M.round(line.qty + qty, 3);
      if (expected < line.expectedDate) line.expectedDate = expected;
    } else {
      merged.set(itemId, { itemId, indents, indentQty, qty: M.round(qty, 3), expectedDate: expected });
    }
  }
  const lines = [...merged.values()];
  if (!lines.length && !problems.length) problems.push('Pick at least one indent.');
  if (lines.length > MAX_LINES) problems.push(`A requisition takes at most ${MAX_LINES} items.`);
  if (problems.length) throw new PreqRejected(problems);

  return {
    remark: String(body?.remark || '').trim().slice(0, 500),
    lines: lines.map((l) => {
      const r = l.indents[0];
      const item = {
        stockUnit: String(r.ItemStockUnit || r.StockUnit || '').trim(),
        purchaseUnit: String(r.PurchaseUnit || '').trim() || String(r.ItemStockUnit || '').trim(),
        sizeL: r.SizeL, sizeW: r.SizeW, gsm: r.GSM,
      };
      const stock = Number(r.PhysicalStock) || 0;
      return {
        itemId: l.itemId,
        itemGroupId: Number(r.ItemGroupID),
        itemCode: r.ItemCode,
        itemName: r.ItemName,
        stockUnit: String(r.StockUnit || item.stockUnit).trim(),
        qty: l.qty,
        indentQty: l.indentQty,
        expectedDate: l.expectedDate,
        stock,
        stockInPurchaseUnit: stockInPurchaseUnit(stock, item),
        indents: l.indents.map((x) => ({
          indentLineId: String(x.TransactionDetailID),
          indentNo: x.VoucherNo,
          jobContentsId: x.JobBookingJobCardContentsID != null ? String(x.JobBookingJobCardContentsID) : '',
          jobRef: x.JobCardContentNo || '',
          qty: Number(x.RequiredQuantity) || 0,
        })),
      };
    }),
  };
}

/** As the ERP copies stock onto a requisition line: sheets in kg to 3 places, else the same figure. */
export function stockInPurchaseUnit(stock, item) {
  if (!M.isSheetByKg(item)) return stock;
  return M.round((Number(stock) || 0) * Number(item.sizeL) * Number(item.sizeW) * Number(item.gsm) / 1e9, 3);
}

// ── writing ─────────────────────────────────────────────────────────────────

/**
 * The rows a prepared requisition becomes, without the numbers the
 * transaction assigns. Pure, so the shape can be tested and previewed.
 */
export function preqRows(prepared, { userId, voucherDate, fYear, now }) {
  const common = {
    CompanyID: COMPANY_ID, BranchID: 0, UserID: userId, FYear: fYear,
    CreatedBy: userId, CreatedDate: now, ModifiedBy: userId, ModifiedDate: now,
    IsDeleted: 0, IsBlocked: 0, IsLocked: 0, DeletedBy: 0, IsDeletedTransaction: 0,
  };
  const header = {
    VoucherPrefix: VOUCHER_PREFIX[VOUCHER.PURCHASE_REQUISITION],
    VoucherID: VOUCHER.PURCHASE_REQUISITION,
    VoucherDate: voucherDate,
    LedgerID: 0, DealerID: 0, DepartmentID: 0, JobBookingID: 0, JobBookingJobCardContentsID: 0,
    MachineID: 0, OperationID: 0, ContactPersonID: 0, SourceWarehouseID: 0, DestinationWarehouseID: 0,
    TotalQuantity: M.round(prepared.lines.reduce((s, l) => s + l.qty, 0), 3),
    TotalBasicAmount: 0, TotalDiscountAmount: 0, TotalCGSTTaxAmount: 0, TotalSGSTTaxAmount: 0,
    TotalIGSTTaxAmount: 0, TotalTaxAmount: 0, NetAmount: 0, TotalOverheadAmount: 0,
    Particular: ' ', DeliveryNoteNo: ' ', Transporter: ' ', GateEntryNo: ' ', LRNoVehicleNo: ' ',
    AmountInWords: ' ', CurrencyCode: ' ', ConversionRate: 0, PurchaseDivision: ' ', ModeOfTransport: ' ',
    PurchaseReferenceRemark: ' ', DeliveryAddress: ' ', TermsOfPayment: ' ', TermsOfDelivery: ' ',
    ReceivedBy: 0,
    // The screen's Remark box (empty on every requisition this year).
    Narration: prepared.remark || '',
    IsPurchaseInvoiceCreated: 0, VoucherApprovalByEmployeeID: 0, IsPostedInTally: 0, IsMailSent: 0,
    IsIntegrated: 0, ProductionUnitID: 0, GateEntryTransactionID: 0,
    ...common,
  };
  const details = prepared.lines.map((l, i) => ({
    ParentTransactionID: 0,
    TransID: i + 1,
    ItemGroupID: l.itemGroupId,
    ItemID: l.itemId,
    JobBookingID: 0, JobBookingJobCardContentsID: 0, MachineID: 0, DepartmentID: 0, ProcessID: 0,
    RequiredNoOfPacks: 0, QuantityPerPack: 0,
    RequiredQuantity: l.qty,
    PurchaseOrderQuantity: 0,
    PurchaseUnit: ' ',
    ChallanQuantity: 0, ReceiptQuantity: 0, IssueQuantity: 0, ApprovedQuantity: 0, RejectedQuantity: 0,
    QCApprovalNo: ' ', OldStockQuantity: 0, NewStockQuantity: 0, ChallanWeight: 0,
    BatchNo: ' ', BatchID: 0, SupplierBatchNo: '', PurchaseRate: 0, PalletNo: ' ',
    StockUnit: l.stockUnit,
    PurchaseTolerance: 0, GrossAmount: 0, DiscountPercentage: 0, DiscountAmount: 0, BasicAmount: 0,
    TaxableAmount: 0, GSTPercentage: 0, CGSTPercentage: 0, SGSTPercentage: 0, IGSTPercentage: 0,
    CGSTAmount: 0, SGSTAmount: 0, IGSTAmount: 0, NetAmount: 0, LandedRate: 0,
    ItemNarration: ' ',
    WarehouseID: 0, FloorWarehouseID: 0, DestinationWarehouseID: 0,
    RequisitionItemID: 0, RequisitionTransactionID: 0, PurchaseTransactionID: 0,
    PicklistTransactionID: 0, IssueTransactionID: 0, PicklistReleaseTransactionID: 0,
    IsVoucherItemApproved: 1,
    VoucherItemApprovedBy: ERP_APPROVER_USER_ID,
    VoucherItemApprovedDate: now,
    ReceiptWtPerPacking: 0,
    // Several jobs on one line: the IDs glued with no separator, the numbers with commas.
    RefJobBookingJobCardContentsID: l.indents.map((x) => x.jobContentsId).join('').slice(0, REF_MAX),
    RefJobCardContentNo: l.indents.map((x) => x.jobRef).filter(Boolean).join(',').slice(0, REF_MAX),
    CurrentStockInStockUnit: l.stock,
    CurrentStockInPurchaseUnit: l.stockInPurchaseUnit,
    IsReleased: 0, ReleasedBy: 0, IsCompleted: 0, CompletedBy: 0, IsCancelled: 0, CancelledBy: 0,
    IsAuditApproved: 1, AuditApprovedBy: 0, IsAuditCancelled: 0, AuditCancelledBy: 0,
    QtyInKg: 0, WoTransactionID: 0, WoIdentityID: 0, JumboRollSlittingTransactionID: 0, InvoiceTransactionID: 0,
    ExpectedDeliveryDate: new Date(`${l.expectedDate}T00:00:00Z`),
    ProductHSNID: 0,
    RefBatchNo: '',
    ProductionUnitID: 0,
    ...common,
  }));
  return { header, details };
}

/** SQL type per value, as po-save.js. */
function sqlParam(value) {
  if (value === null || value === undefined) return { type: sql.NVarChar, value: null };
  if (value instanceof Date) return { type: sql.DateTime, value };
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 2 ** 31
    ? { type: sql.Int, value } : { type: sql.Float, value };
  return { type: sql.NVarChar, value: String(value) };
}

async function insertRow(tx, table, row, outputColumn = null) {
  const cols = Object.keys(row);
  const params = Object.fromEntries(cols.map((c, i) => [`p${i}`, sqlParam(row[c])]));
  const out = await txQuery(tx, `
    INSERT INTO ${table} (${cols.join(', ')})
    ${outputColumn ? `OUTPUT INSERTED.${outputColumn}` : ''}
    VALUES (${cols.map((_, i) => `@p${i}`).join(', ')})
  `, params);
  if (!outputColumn) return null;
  const id = Number(out[0]?.[outputColumn]);
  if (!id) throw new Error(`${table} insert returned no ${outputColumn}.`);
  return id;
}

/**
 * Write a prepared requisition to the ERP and mark its indents as taken.
 * Returns { transactionId, voucherNo, voucherDate }.
 */
export async function writePreqToErp(site, prepared, { userId }) {
  assertSite(site);
  if (!erpWritesEnabled()) {
    throw Object.assign(new Error('Saving to the ERP is switched off on this server (SP_ENABLE_ERP_WRITES).'), { status: 403 });
  }
  if (!(Number(userId) > 0)) {
    throw Object.assign(new Error('No ERP user on this session. Sign out and sign in again with your ERP user name.'), { status: 400 });
  }
  const voucherDate = erpToday();
  const { fYear, suffix } = financialYearFor(voucherDate);
  const rows = preqRows(prepared, { userId: Number(userId), voucherDate, fYear, now: erpNow() });

  return withTransaction(site, async (tx) => {
    const { maxVoucherNo, voucherNo } = await allocateVoucherNo(tx, {
      voucherId: VOUCHER.PURCHASE_REQUISITION, fYear, suffix, table: 'ItemTransactionMain',
    });
    const transactionId = await insertRow(tx, 'ItemTransactionMain',
      { ...rows.header, MaxVoucherNo: maxVoucherNo, VoucherNo: voucherNo }, 'TransactionID');
    for (const d of rows.details) {
      await insertRow(tx, 'ItemTransactionDetail', { ...d, TransactionID: transactionId });
    }
    // Claim the indents, only those still free; any other count undoes it all.
    // Counted with a SELECT: ITD has an UPDATE trigger (its history), which
    // rules out OUTPUT without INTO.
    for (const l of prepared.lines) {
      const ids = l.indents.map((x) => Number(x.indentLineId));
      const params = {
        tid: { type: sql.BigInt, value: transactionId },
        itemId: { type: sql.BigInt, value: l.itemId },
        indent: VOUCHER.INDENT, companyId: COMPANY_ID, ids: idParam(ids),
      };
      await txQuery(tx, `
        UPDATE ITD SET RequisitionTransactionID = @tid, RequisitionItemID = @itemId
        FROM ItemTransactionDetail ITD
        JOIN ItemTransactionMain ITM ON ITM.TransactionID = ITD.TransactionID AND ITM.VoucherID = @indent
        WHERE ITD.CompanyID = @companyId AND ITD.ItemID = @itemId
          AND ITD.TransactionDetailID IN ${idSet('ids')}
          AND ISNULL(ITD.RequisitionTransactionID,0) = 0
          AND ISNULL(ITD.IsDeletedTransaction,0) = 0 AND ISNULL(ITD.IsCancelled,0) = 0
      `, params);
      const [claimed] = await txQuery(tx, `
        SELECT COUNT(*) AS n FROM ItemTransactionDetail
        WHERE TransactionDetailID IN ${idSet('ids')} AND RequisitionTransactionID = @tid AND ItemID = @itemId
      `, params);
      if (Number(claimed?.n) !== ids.length) {
        throw new PreqRejected([`${l.itemCode}: an indent was taken by another requisition while this one was being made. Refresh and try again.`]);
      }
    }
    return { transactionId, voucherNo, voucherDate };
  }, { deadlockRetries: 3 });
}

/** Check, write, and record who did it. With dryRun, the rows it would write. */
export async function createPreq(site, body, actor) {
  const prepared = await preparePreq(site, body);
  if (body?.dryRun) {
    const voucherDate = erpToday();
    return { dryRun: true, prepared, rows: preqRows(prepared, { userId: actor?.erpUserId || 0, voucherDate, fYear: financialYearFor(voucherDate).fYear, now: erpNow() }) };
  }
  const written = await writePreqToErp(site, prepared, { userId: actor?.erpUserId });
  try {
    await ensureSupplierPortalReady();
    await AuditLog.create({
      action: 'PREQ_CREATED', entity: 'PREQ', entityId: `${site}:${written.transactionId}`, site,
      actor: actor?.email || actor?.name || null,
      after: {
        voucherNo: written.voucherNo,
        lines: prepared.lines.map((l) => ({ itemCode: l.itemCode, qty: l.qty, indents: l.indents.map((x) => x.indentNo) })),
      },
      meta: { erpUserId: actor?.erpUserId ?? null },
    });
  } catch (err) {
    console.warn('[SP][preq] audit log not written:', err.message);
  }
  return {
    transactionId: written.transactionId,
    voucherNo: written.voucherNo,
    voucherDate: written.voucherDate,
    lines: prepared.lines.map((l, i) => ({
      reqLineId: `${written.transactionId}:${i + 1}`, itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName,
      qty: l.qty, unit: l.stockUnit, indents: l.indents.map((x) => x.indentNo),
    })),
  };
}

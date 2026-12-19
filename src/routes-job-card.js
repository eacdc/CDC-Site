/**
 * Job Card API: packaging job card from ProductionWorkOrderPrint + ItemDetails, OperationDetails, AllocateMaterial, ToolAllocation, PaperFlow, RawMaterialQC.
 * rawMaterialQCDetails: array from GetRawMaterialQC_ByJobBooking; each row has transactionDetailId, itemName, voucherNo, auditDate, remarks, overallStatus, qaStatus (OK if all OK/NA per transactionDetailId else Not OK), qaDate. Render below Paper Flow on print.
 */
import { Router } from 'express';
import { getPool } from './db.js';
import sql from 'mssql';
import {
  JobCardMainDetailsQuery,
  ItemDetailsQuery,
  OperationDetailsQuery,
  AllocateMaterialDetailsQuery,
  ToolAllocationDetailsQuery,
  CorrugationDetailsQuery,
  GangJobsQuery,
  GangJobPaperDetailsQuery,
  JobCardSearchQuery,
  DeliveryBreakdownQuery,
  SalesPersonsFilterQuery,
  ClientNamesFilterQuery,
  BookSizesFilterQuery,
  JobProductionSummaryQuery,
  JobComponentPaperQuery,
  JobBookingBatchDetailsQuery
} from './job-card-queries.js';

const router = Router();
const COMPANY_ID = '2';

/** Tedious merges duplicate column names into arrays; normalize to a scalar. */
function normalizeCell(val) {
  if (val == null) return val;
  if (Array.isArray(val)) return val.length ? normalizeCell(val[0]) : undefined;
  if (Buffer.isBuffer(val)) return val.toString('utf8');
  return val;
}

function get(row, key) {
  if (row == null || typeof row !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(row, key)) return normalizeCell(row[key]);
  const lower = key.toLowerCase();
  const keys = Object.keys(row);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) return normalizeCell(row[keys[i]]);
  }
  const own = Object.getOwnPropertyNames(row);
  for (let j = 0; j < own.length; j++) {
    if (own[j].toLowerCase() === lower) return normalizeCell(row[own[j]]);
  }
  return undefined;
}

/** First non-empty string match (after normalize). */
function pickCol(row, ...keys) {
  for (const key of keys) {
    const v = get(row, key);
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return undefined;
}

/** Prefer first recordset that has rows (multi-statement batches). */
function rowsFromQueryResult(result) {
  const sets = result?.recordsets;
  if (Array.isArray(sets) && sets.length) {
    for (let i = 0; i < sets.length; i++) {
      const rs = sets[i];
      if (Array.isArray(rs) && rs.length) return rs;
    }
    const last = sets[sets.length - 1];
    if (Array.isArray(last)) return last;
  }
  const rs = result?.recordset;
  return Array.isArray(rs) ? rs : [];
}

function deriveBookingStatusFromFlags(isClose, isCancel) {
  if (Number(isCancel) === 1) return 'Cancelled';
  if (Number(isClose) === 1) return 'Closed';
  return 'Pending';
}

function str(val) {
  return val != null && val !== '' ? String(val).trim() : '';
}

function formatIndianDateTime(val) {
  if (val == null || val === '') return '';
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return str(val);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(d);
}

/** Query param jobStatus=pending|completed|cancelled vs SQL Status Pending|Closed|Cancelled */
function matchesJobStatusFilter(sqlStatus, filterLower) {
  if (!filterLower) return true;
  const s = str(sqlStatus).toLowerCase();
  if (filterLower === 'cancelled') return s === 'cancelled';
  if (filterLower === 'completed') return s === 'closed';
  if (filterLower === 'pending') return s === 'pending';
  return false;
}

/** If size string is repeated twice (e.g. "L:210,H:297,Pages:32,L:210,H:297,Pages:32"), return single occurrence. */
function dedupeSizeString(s) {
  if (s == null || typeof s !== 'string') return s;
  const t = s.replace(/\s+/g, '').trim();
  if (t.length < 2) return s;
  const half = Math.floor(t.length / 2);
  if (t.substring(0, half) === t.substring(half)) return t.substring(0, half).trim();
  const commaL = t.indexOf(',L:');
  if (commaL !== -1) {
    const first = t.substring(0, commaL).trim();
    const rest = t.substring(commaL + 3).trim();
    if (rest && (first === 'L:' + rest || first === rest)) return first;
  }
  return s;
}

function componentTypeFromPlanContName(planContName, contentName) {
  const name = str(planContName || contentName).toLowerCase();
  if (name.includes('col pgs')) return 'Text';
  if (name.includes('cover')) return 'Cover';
  return null;
}

/** One row per component from ProductionWorkOrderPrint recordset. */
function extractComponentsFromRecordset(recordset) {
  const seenIds = new Set();
  return (recordset || [])
    .map((r, idx) => ({
      JobBookingJobCardContentsID: get(r, 'JobBookingJobCardContentsID'),
      PlanContName: str(get(r, 'PlanContName')) || str(get(r, 'ContentName')) || str(get(r, 'JobCardContentNo')) || ('Component ' + (idx + 1))
    }))
    .filter(c => {
      if (c.JobBookingJobCardContentsID == null) return false;
      if (seenIds.has(c.JobBookingJobCardContentsID)) return false;
      seenIds.add(c.JobBookingJobCardContentsID);
      return true;
    });
}

function mapJobInfoFromProcRow(procRow) {
  return {
    jobName: str(get(procRow, 'JobName')),
    clientName: str(get(procRow, 'LedgerName')),
    consignee: str(get(procRow, 'ConsigneeName')),
    coordinator: str(get(procRow, 'JobCoordinatorName')),
    category: str(get(procRow, 'CategoryName')) || str(get(procRow, 'Category')),
    contentName: str(get(procRow, 'ContentName')),
    jobSizeMm: dedupeSizeString(str(get(procRow, 'JobCloseSize'))),
    salesPerson: str(get(procRow, 'salespersonname')) || str(get(procRow, 'Salespersonname')),
    poNo: str(get(procRow, 'PONo')),
    poDate: str(get(procRow, 'PODate')),
    jobPriority: str(get(procRow, 'JobPriority')),
    jobType: str(get(procRow, 'JobType')),
    plateType: str(get(procRow, 'PlanType')) || str(get(procRow, 'PlateType')),
    productCode: str(get(procRow, 'ProductCode')),
    pcCode: str(get(procRow, 'ProductMasterCode')),
    ProductHSNName: str(get(procRow, 'ProductHSNName')),
    refPcCode: str(get(procRow, 'RefProductMasterCode')) || str(get(procRow, 'RefProductMasterCode1')),
    finishedFormat: str(get(procRow, 'FormprintStyle')) || '',
    ups: str(get(procRow, 'TotalUps')),
    paperBy: str(get(procRow, 'PaperBy')),
    actualSheets: str(get(procRow, 'ActualSheets')),
    processWaste: str(get(procRow, 'WastageSheets')),
    makeReadyWaste: str(get(procRow, 'MakeReadyWastageSheet')),
    totalReqSheets: str(get(procRow, 'TotalSheets'))
  };
}

/** Packaging header: Job No. shows JobCardContentNo (e.g. J08289_25_26[1_2]). */
function mapPackagingComponentHeader(baseHeader, compRow, jobNoFallback) {
  const jobCardContentNo = str(get(compRow, 'JobCardContentNo')) || jobNoFallback;
  return {
    ...baseHeader,
    jobNo: jobCardContentNo
  };
}

function mapPrintDetailsFromProcRow(procRow) {
  return {
    machineName: str(get(procRow, 'MachineName')),
    printingStyle: str(get(procRow, 'PrintingStyle')),
    plateQty: str(get(procRow, 'PlateQty')),
    frontColor: str(get(procRow, 'FrontColor')) || str(get(procRow, 'FrontColorName')),
    spFrontColor: str(get(procRow, 'SpecialFrontColor')),
    soiRemark: '',
    remark: str(get(procRow, 'Remark')) || str(get(procRow, 'JobCardRemark')),
    specialInstr: str(get(procRow, 'SpecialInstructions')),
    jobReference: str(get(procRow, 'JobReference')),
    processSize: str(get(procRow, 'JobProcessSize')),
    reverseTuckIn: str(get(procRow, 'Orientation')) || str(get(procRow, 'ContentName')),
    onlineCoating: str(get(procRow, 'OnlineCoating')),
    gripperMm: str(get(procRow, 'GRIPPERREMARK')) || str(get(procRow, 'Gripper')),
    backColor: str(get(procRow, 'BackColor')) || str(get(procRow, 'BackColorName')),
    spBackColor: str(get(procRow, 'SpecialBackColor')),
    impressions: str(get(procRow, 'ImpressionsToBeCharged')) || str(get(procRow, 'totalimpressionsnew')) || str(get(procRow, 'PrintingImpressions'))
  };
}

async function fetchPaperDetailsForComponent(pool, companyId, jobBookingId, contentsId, compRow) {
  let paperDetails = [];
  const procPaper = str(get(compRow, 'Paper'));
  const procPaperSize = str(get(compRow, 'PaperSizeinMM'));
  const procTotalSheets = str(get(compRow, 'TotalSheets'));
  const procCutSize = str(get(compRow, 'CutSize'));
  const procCuts = str(get(compRow, 'Cuts'));
  const procWeight = str(get(compRow, 'TotalRequiredWt')) || str(get(compRow, 'ActualWt'));
  const procItemCode = str(get(compRow, 'PaperCode'));
  if (procItemCode || procPaper) {
    paperDetails.push({
      itemCode: procItemCode || '-',
      itemName: procPaper || '-',
      paperSize: procPaperSize || procCutSize || '-',
      totalSheets: procTotalSheets || '-',
      cutSize: procCutSize || '-',
      cuts: procCuts || '-',
      finalQty: procTotalSheets || '-',
      itemWeight: procWeight || '-'
    });
  }

  if (!jobBookingId || contentsId == null) return paperDetails;

  try {
    const request = pool.request();
    request.input('CompanyID', sql.NVarChar(10), companyId);
    request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
    request.input('JobBookingJobCardContentsID', sql.BigInt, contentsId);
    const itemRes = await request.query(ItemDetailsQuery);
    const itemRows = itemRes.recordset || [];
    if (itemRows.length > 0) {
      paperDetails = itemRows.map(r => ({
        itemCode: str(get(r, 'ItemCode')) || '-',
        itemName: str(get(r, 'ItemName')) || '-',
        paperSize: str(get(r, 'PaperSize')) || '-',
        totalSheets: str(get(r, 'TotalSheets')) || '-',
        cutSize: str(get(r, 'CutSize')) || '-',
        cuts: str(get(r, 'Cuts')) ?? '-',
        finalQty: str(get(r, 'Final_Quantity')) || str(get(r, 'TotalSheets')) || '-',
        itemWeight: str(get(r, 'ItemWeight')) || '-'
      }));
    }
  } catch (e) {
    console.warn('[job-card] ItemDetails query failed:', e.message);
  }

  return paperDetails;
}

async function fetchOperationDetailsForComponent(pool, companyId, jobBookingId, contentsId) {
  const toolBySeq = {};
  let operationDetails = [];
  try {
    let request = pool.request();
    request.input('CompanyID', sql.NVarChar(10), companyId);
    request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
    request.input('JobBookingJobCardContentsID', sql.BigInt, contentsId);
    const opRes = await request.query(OperationDetailsQuery);
    const opRows = opRes.recordset || [];
    request = pool.request();
    request.input('CompanyID', sql.NVarChar(10), companyId);
    request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
    request.input('JobBookingJobCardContentsID', sql.BigInt, contentsId);
    const toolRes = await request.query(ToolAllocationDetailsQuery);
    (toolRes.recordset || []).forEach(r => {
      const seq = get(r, 'SequenceNo');
      if (seq != null) toolBySeq[String(seq)] = { toolCode: str(get(r, 'ToolCode')), refNo: str(get(r, 'ToolRefCode')) };
    });
    operationDetails = opRows.map((r, i) => {
      const seq = get(r, 'SequenceNo');
      const tool = seq != null ? toolBySeq[String(seq)] : null;
      return {
        sn: i + 1,
        operationName: str(get(r, 'ProcessName')) || '-',
        scheduleMachineName: str(get(r, 'ScheduledMachineName')) || '-',
        scheduleQty: str(get(r, 'ToBeProduceQty')) || '0',
        employeeName: str(get(r, 'EmployeeName')) || '-',
        proMachineName: str(get(r, 'ProductionMachineName')) || '-',
        proQty: str(get(r, 'ReadyQty')) || str(get(r, 'ProductionQuantity')) || '0',
        date: str(get(r, 'FromTime')) || '',
        status: str(get(r, 'Status')) || '-',
        remark: str(get(r, 'Remarks')) || '',
        toolCode: tool ? tool.toolCode : '',
        refNo: tool ? tool.refNo : ''
      };
    });
    const opsWithoutTool = operationDetails.filter(op => !op.toolCode && !op.refNo);
    const opsWithTool = operationDetails.filter(op => op.toolCode || op.refNo);
    operationDetails = [...opsWithoutTool, ...opsWithTool];
    operationDetails.forEach((op, idx) => { op.sn = idx + 1; });
  } catch (e) {
    console.warn('[job-card] OperationDetails/Tool query failed:', e.message);
  }
  return operationDetails;
}

async function fetchAllocatedMaterialsForComponent(pool, companyId, jobBookingId, contentsId) {
  try {
    const request = pool.request();
    request.input('CompanyID', sql.NVarChar(10), companyId);
    request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
    request.input('JobBookingJobCardContentsID', sql.BigInt, contentsId);
    const allocRes = await request.query(AllocateMaterialDetailsQuery);
    return (allocRes.recordset || []).map(r => ({
      operationName: str(get(r, 'OperationName')) || '-',
      material: str(get(r, 'Material')) || '-',
      qty: str(get(r, 'Qty')) || '0',
      unit: str(get(r, 'Unit')) || '-'
    }));
  } catch (e) {
    console.warn('[job-card] AllocateMaterialDetails query failed:', e.message);
    return [];
  }
}

async function fetchPrepressDatesByJob(pool, jobBookingNo) {
  const request = pool.request();
  request.input('PWONO', sql.NVarChar(100), jobBookingNo);
  const result = await request.query('EXEC dbo.GetArtworkApprovalDatesByPWONO @PWONO');
  const row = (result.recordset || [])[0];

  if (!row) {
    return {
      jobName: null,
      fileReceivedDate: null,
      softCopyApprovalSentDate: null,
      finalApprovalDate: null,
      finallyApproved: null
    };
  }

  return {
    jobName: str(pickCol(row, 'JobName')) || null,
    fileReceivedDate: pickCol(row, 'FileReceivedDate') ?? null,
    softCopyApprovalSentDate: pickCol(row, 'SoftApprovalSentActDate') ?? null,
    finalApprovalDate: pickCol(row, 'FinallyApprovedDate') ?? null,
    finallyApproved: pickCol(row, 'FinallyApproved') ?? null
  };
}

async function fetchComponentPaperFallback(pool, companyId, jobBookingId, contentsId) {
  if (contentsId == null || !jobBookingId) return { paperQuality: null, paperGsm: null };

  const request = pool.request();
  request.input('CompanyID', sql.NVarChar(10), companyId);
  request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
  request.input('JobBookingJobCardContentsID', sql.BigInt, contentsId);
  const itemRes = await request.query(ItemDetailsQuery);
  const first = (itemRes.recordset || [])[0];
  if (!first) return { paperQuality: null, paperGsm: null };

  return {
    paperQuality: str(get(first, 'ItemName')) || null,
    paperGsm: null
  };
}

function parseJobBookingNos(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => str(item)).filter(Boolean))];
  }
  if (typeof value === 'string') {
    return [...new Set(value.split(/[\n,;]+/).map((item) => str(item)).filter(Boolean))];
  }
  return [];
}

function normalizeDatabase(value) {
  const db = (str(value) || 'KOL').toUpperCase();
  if (db !== 'KOL' && db !== 'AHM') return null;
  return db;
}

async function fetchProductionSummaryForJob(pool, jobNo) {
  const summaryRequest = pool.request();
  summaryRequest.input('CompanyID', sql.NVarChar(10), COMPANY_ID);
  summaryRequest.input('JobBookingNo', sql.NVarChar(100), jobNo);
  const summaryRes = await summaryRequest.query(JobProductionSummaryQuery);
  const summary = (summaryRes.recordset || [])[0];
  if (!summary) {
    return { ok: false, jobBookingNo: jobNo, error: 'Job not found' };
  }

  const procRequest = pool.request();
  procRequest.input('JobNumber', sql.NVarChar(100), jobNo);
  const procResult = await procRequest.query("EXEC dbo.ProductionWorkOrderPrint 1, @JobNumber, '2'");
  const procRows = procResult.recordset || [];
  if (!procRows.length) {
    return { ok: false, jobBookingNo: jobNo, error: 'Job not found in ProductionWorkOrderPrint' };
  }

  const firstRow = procRows[0];
  const jobBookingId = str(get(firstRow, 'JobBookingID'))?.split(',')[0]?.trim() || null;
  let closeSize = dedupeSizeString(str(get(firstRow, 'JobCloseSize')) || '');

  let textColor = null;
  let textContentsId = null;
  let coverContentsId = null;

  for (const row of procRows) {
    const compType = componentTypeFromPlanContName(get(row, 'PlanContName'), get(row, 'ContentName'));
    const contentsId = get(row, 'JobBookingJobCardContentsID');
    if (compType === 'Text') {
      textContentsId = contentsId;
      textColor = str(get(row, 'FrontColor')) || str(get(row, 'FrontColorName')) || textColor;
      if (!closeSize) {
        closeSize = dedupeSizeString(str(get(row, 'JobCloseSize')) || str(get(row, 'CloseSize')) || '');
      }
    } else if (compType === 'Cover') {
      coverContentsId = contentsId;
    }
  }

  const paperRequest = pool.request();
  paperRequest.input('CompanyID', sql.NVarChar(10), COMPANY_ID);
  paperRequest.input('JobBookingNo', sql.NVarChar(100), jobNo);
  const paperRes = await paperRequest.query(JobComponentPaperQuery);
  const paperRows = paperRes.recordset || [];

  let textPaper = { gsm: null, paperQuality: null };
  let coverPaper = { gsm: null, paperQuality: null };

  for (const row of paperRows) {
    const compType = str(get(row, 'CompType'));
    const target = compType === 'Text' ? textPaper : compType === 'Cover' ? coverPaper : null;
    if (!target) continue;
    target.gsm = get(row, 'PaperGSM') ?? null;
    target.paperQuality = str(get(row, 'PaperQuality')) || null;
  }

  if (!textPaper.paperQuality && textContentsId != null) {
    const fallback = await fetchComponentPaperFallback(pool, COMPANY_ID, jobBookingId, textContentsId);
    textPaper.paperQuality = fallback.paperQuality;
    textPaper.gsm = fallback.paperGsm;
  }
  if (!coverPaper.paperQuality && coverContentsId != null) {
    const fallback = await fetchComponentPaperFallback(pool, COMPANY_ID, jobBookingId, coverContentsId);
    coverPaper.paperQuality = fallback.paperQuality;
    coverPaper.gsm = fallback.paperGsm;
  }

  const prepress = await fetchPrepressDatesByJob(pool, jobNo);

  return {
    ok: true,
    data: {
      jobBookingNo: get(summary, 'JobBookingNo') || jobNo,
      jobName: prepress.jobName || str(get(firstRow, 'JobName')) || null,
      textPages: get(summary, 'TextPages') ?? null,
      totalOrderQty: get(summary, 'TotalOrderQty') ?? null,
      textColor: textColor || null,
      textPaper,
      coverPaper,
      closeSize: closeSize || null,
      bindingStyle: str(get(summary, 'BindingStyle')) || null,
      fileReceivedDate: prepress.fileReceivedDate,
      softCopyApprovalSentDate: prepress.softCopyApprovalSentDate,
      finalApprovalDate: prepress.finalApprovalDate,
      finallyApproved: prepress.finallyApproved,
      textPrintingEndDate: get(summary, 'TextPrintingEndDate') ?? null,
      textPrintingCompletionPct: get(summary, 'TextPrintCompletionPct') ?? null,
      coverPrintingEndDate: get(summary, 'CoverPrintingEndDate') ?? null,
      coverPrintingCompletionPct: get(summary, 'CoverPrintCompletionPct') ?? null,
      bindingEndDate: get(summary, 'BindingEndDate') ?? null,
      lastGpnDate: get(summary, 'LastGpnDate') ?? null
    }
  };
}

async function fetchProductionSummaryBulk(pool, jobBookingNos) {
  const results = [];
  for (const jobNo of jobBookingNos) {
    try {
      const result = await fetchProductionSummaryForJob(pool, jobNo);
      if (result.ok) {
        results.push(result.data);
      } else {
        results.push({
          jobBookingNo: result.jobBookingNo,
          error: result.error
        });
      }
    } catch (e) {
      results.push({
        jobBookingNo: jobNo,
        error: e.message || 'Failed to load production summary'
      });
    }
  }
  return results;
}

/**
 * GET /api/job-card/production-summary?jobBookingNo=J01359/26-27&database=KOL
 * Single job lookup (backward compatible).
 */
router.get('/job-card/production-summary', async (req, res) => {
  const { jobBookingNo, database } = req.query || {};
  const jobNo = str(jobBookingNo);
  const db = normalizeDatabase(database);

  if (!jobNo) {
    return res.status(400).json({ error: 'jobBookingNo is required' });
  }
  if (!db) {
    return res.status(400).json({ error: 'database must be KOL or AHM' });
  }

  try {
    const pool = await getPool(db);
    const result = await fetchProductionSummaryForJob(pool, jobNo);
    if (!result.ok) {
      return res.status(404).json({ error: result.error, jobBookingNo: result.jobBookingNo });
    }
    return res.json(result.data);
  } catch (e) {
    console.error('[job-card] production-summary failed:', e);
    return res.status(500).json({ error: e.message || 'Failed to load production summary' });
  }
});

/**
 * POST /api/job-card/production-summary
 * Bulk lookup for one database.
 * Body: { "database": "KOL", "jobBookingNos": ["J01359/26-27", "J01234/26-27"] }
 */
router.post('/job-card/production-summary', async (req, res) => {
  const { database, jobBookingNos, jobBookingNo } = req.body || {};
  const db = normalizeDatabase(database);
  const jobs = parseJobBookingNos(jobBookingNos ?? jobBookingNo);

  if (!db) {
    return res.status(400).json({ error: 'database must be KOL or AHM' });
  }
  if (!jobs.length) {
    return res.status(400).json({ error: 'jobBookingNos must be a non-empty array of job numbers' });
  }

  try {
    const pool = await getPool(db);
    const results = await fetchProductionSummaryBulk(pool, jobs);
    const successCount = results.filter((row) => !row.error).length;
    const errorCount = results.length - successCount;

    return res.json({
      database: db,
      count: results.length,
      successCount,
      errorCount,
      results
    });
  } catch (e) {
    console.error('[job-card] production-summary bulk failed:', e);
    return res.status(500).json({ error: e.message || 'Failed to load production summaries' });
  }
});

/**
 * GET /api/job-card/filters/sales-persons?database=KOL
 */
router.get('/job-card/filters/sales-persons', async (req, res) => {
  const { database } = req.query || {};
  const db = (str(database) || 'KOL').toUpperCase();
  if (db !== 'KOL' && db !== 'AHM') return res.status(400).json({ error: 'database must be KOL or AHM' });
  try {
    const pool = await getPool(db);
    const result = await pool.request().query(SalesPersonsFilterQuery);
    const rows = (result.recordset || []).map(r => ({
      ledgerName: str(get(r, 'LedgerName')),
      ledgerID: get(r, 'LedgerID')
    }));
    return res.json(rows);
  } catch (e) {
    console.error('[job-card] sales-persons filter failed:', e);
    return res.status(500).json({ error: e.message || 'Failed' });
  }
});

/** GET /api/job-card/filters/client-names?database=KOL */
router.get('/job-card/filters/client-names', async (req, res) => {
  const { database } = req.query || {};
  const db = (str(database) || 'KOL').toUpperCase();
  if (db !== 'KOL' && db !== 'AHM') return res.status(400).json({ error: 'database must be KOL or AHM' });
  try {
    const pool = await getPool(db);
    const request = pool.request();
    request.input('CompanyID', sql.NVarChar(10), COMPANY_ID);
    const result = await request.query(ClientNamesFilterQuery);
    const rows = (result.recordset || []).map(r => str(get(r, 'LedgerName'))).filter(Boolean);
    return res.json(rows);
  } catch (e) {
    console.error('[job-card] client-names filter failed:', e);
    return res.status(500).json({ error: e.message || 'Failed' });
  }
});

/** GET /api/job-card/filters/book-sizes?database=KOL → [{ bookSize: '210 x 148', jobCount: 812 }, ...] */
router.get('/job-card/filters/book-sizes', async (req, res) => {
  const { database } = req.query || {};
  const db = (str(database) || 'KOL').toUpperCase();
  if (db !== 'KOL' && db !== 'AHM') return res.status(400).json({ error: 'database must be KOL or AHM' });
  try {
    const pool = await getPool(db);
    const result = await pool.request().query(BookSizesFilterQuery);
    const rows = (result.recordset || [])
      .map(r => ({ bookSize: str(get(r, 'BookSize')), jobCount: Number(get(r, 'JobCount')) || 0 }))
      .filter(r => r.bookSize);
    return res.json(rows);
  } catch (e) {
    console.error('[job-card] book-sizes filter failed:', e);
    return res.status(500).json({ error: e.message || 'Failed' });
  }
});

/** Whole number >= 0 from a query value, or null when blank / invalid. */
function toCountOrNull(v) {
  const s = str(v);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Percentage > 0 from a query value (decimals allowed), or null when blank / invalid. */
function toPctOrNull(v) {
  const s = str(v);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 && n <= 100000 ? Math.round(n * 100) / 100 : null;
}

/** Bind the search query's optional filters: book (pages, size, forms) and
 *  gpnBelowPct (GPN Qty below this % of Binding Production Qty); null = not filtered. */
function bindBookFilters(request, { minPages, maxPages, bookSize, minForms, maxForms, gpnBelowPct } = {}) {
  request.input('MinPages', sql.Int, toCountOrNull(minPages));
  request.input('MaxPages', sql.Int, toCountOrNull(maxPages));
  request.input('BookSize', sql.VarChar(50), str(bookSize) || null);
  request.input('MinForms', sql.Int, toCountOrNull(minForms));
  request.input('MaxForms', sql.Int, toCountOrNull(maxForms));
  request.input('GpnBelowPct', sql.Decimal(9, 2), toPctOrNull(gpnBelowPct));
}

/** GET /api/job-card/search?jobBookingNo=&clientName=&salesPersonID=&fromJobDate=&toJobDate=&jobStatus=
 *    &minPages=&maxPages=&bookSize=&minForms=&maxForms=&gpnBelowPct=&database=KOL
 *  jobStatus filter: pending | completed | cancelled — matches SQL status Pending | Closed | Cancelled
 *  Pages / book size / forms are those of the job's main text component (most pages).
 *  gpnBelowPct=90 keeps jobs whose GPN Qty is below 90% of Binding Production Qty
 *  (jobs with no binding production are left out). */
router.get('/job-card/search', async (req, res) => {
  const { jobBookingNo, clientName, salesPersonID, fromJobDate, toJobDate, jobStatus, database } = req.query || {};
  const db = (str(database) || 'KOL').toUpperCase();
  const normalizedJobStatus = str(jobStatus).toLowerCase();
  if (normalizedJobStatus && !['pending', 'completed', 'cancelled'].includes(normalizedJobStatus)) {
    return res.status(400).json({ error: 'jobStatus must be pending, completed (Closed), or cancelled' });
  }
  if (db !== 'KOL' && db !== 'AHM') return res.status(400).json({ error: 'database must be KOL or AHM' });
  try {
    const pool = await getPool(db);
    const request = pool.request();
    request.input('JobBookingNo', sql.NVarChar(50), str(jobBookingNo) || null);
    request.input('ClientName', sql.NVarChar(200), str(clientName) || null);
    request.input('SalesPersonID', sql.Int, salesPersonID === '' || salesPersonID == null ? null : parseInt(salesPersonID, 10));
    const fromDate = str(fromJobDate) ? new Date(fromJobDate) : null;
    const toDate = str(toJobDate) ? new Date(toJobDate) : null;
    request.input('FromJobDate', sql.Date, fromDate && !isNaN(fromDate.getTime()) ? fromDate : null);
    request.input('ToJobDate', sql.Date, toDate && !isNaN(toDate.getTime()) ? toDate : null);
    bindBookFilters(request, req.query || {});
    const result = await request.query(JobCardSearchQuery);
    console.log('[PENDING] result:', JSON.stringify(result.recordset));
    const rawRows = rowsFromQueryResult(result);
    const rows = rawRows.map((r) => {
      const statusFromSql = pickCol(
        r,
        'JC_Search_Status'
      );
      const reasonFromSql = pickCol(
        r,
        'JC_Search_StatusReason'
      );
      const status =
        str(statusFromSql) ||
        deriveBookingStatusFromFlags(get(r, 'IsClose'), get(r, 'IsCancel'));
      const statusReason = str(reasonFromSql);
      console.log('[PENDING] status, statusReason:', status, statusReason);
      return {
        salesOrderNo: get(r, 'SalesOrderNo'),
        poNo: get(r, 'PONo'),
        poDate: get(r, 'PODate'),
        jobBookingNo: get(r, 'JobBookingNo'),
        jobBookingDate: get(r, 'JobBookingDate'),
        categoryName: get(r, 'CategoryName'),
        segmentName: get(r, 'SegmentName'),
        clientName: get(r, 'ClientName'),
        salesPersonName: get(r, 'SalesPersonName'),
        jobName: get(r, 'JobName'),
        jobType: get(r, 'JobType'),
        orderQuantity: get(r, 'OrderQuantity'),
        gpnQty: get(r, 'GpnQty'),
        deliveredQty: get(r, 'DeliveredQty'),
        bindingProdQty: get(r, 'BindingProdQty'),
        gpnPct: get(r, 'GpnPct'),
        printCompletionPct: get(r, 'PrintCompletion%') ?? get(r, 'PrintCompletionPct'),
        printByComponent: get(r, 'PrintCompletion_ComponentWise') ?? get(r, 'PrintByComponent'),
        printStatus: get(r, 'PrintStatus'),
        printEnd: get(r, 'PrintEnd'),
        isCompletePacked: get(r, 'IsCompletePacked'),
        isClose: get(r, 'IsClose'),
        isCancel: get(r, 'IsCancel'),
        status,
        statusReason,
        coordinatorName: get(r, 'CoordinatorName'),
        deliveryDate: get(r, 'DeliveryDate'),
        productCode: get(r, 'ProductCode'),
        refProductMasterCode: get(r, 'RefProductMasterCode'),
        noOfPages: get(r, 'NoOfPages'),
        bookSize: get(r, 'BookSize'),
        noOfForms: get(r, 'NoOfForms')
      };
    });
    const filteredRows = normalizedJobStatus
      ? rows.filter((r) => matchesJobStatusFilter(r.status, normalizedJobStatus))
      : rows;
    // truncated: the query's TOP 1000 was reached, so there may be more matching jobs
    return res.json({ results: filteredRows, truncated: rawRows.length >= 1000 });
  } catch (e) {
    console.error('[job-card] search failed:', e);
    return res.status(500).json({ error: e.message || 'Search failed' });
  }
});

/** GET /api/job-card?jobNumber=&type=packaging|commercial&database=KOL&report=1
 *  report=1 is for the detailed report, which loads many jobs at a time:
 *  - reads the main details with JobCardMainDetailsQuery instead of ProductionWorkOrderPrint,
 *    which cannot run twice at the same time (see the query's comment);
 *  - leaves out the slow search query that only fills GPN / delivered qty in deliveryDetails. */
router.get('/job-card', async (req, res) => {
  const { jobNumber, type, database, report } = req.query || {};
  const forReport = str(report) === '1';
  const jobNo = str(jobNumber);
  const cardType = (str(type) || '').toLowerCase();
  const db = (str(database) || 'KOL').toUpperCase();

  if (!jobNo) return res.status(400).json({ error: 'jobNumber is required' });
  if (cardType !== 'packaging' && cardType !== 'commercial') return res.status(400).json({ error: 'type must be packaging or commercial' });
  if (db !== 'KOL' && db !== 'AHM') return res.status(400).json({ error: 'database must be KOL or AHM' });

  try {
    if (cardType === 'packaging' || cardType === 'commercial') {
      const pool = await getPool(db);
      let request = pool.request();
      request.input('JobNumber', sql.NVarChar(100), jobNo);
      console.log('########[PENDING] jobNo:', jobNo);
      request.input('CompanyID', sql.Int, parseInt(COMPANY_ID, 10));
      const procResult = await request.query(
        forReport ? JobCardMainDetailsQuery : "EXEC dbo.ProductionWorkOrderPrint 1, @JobNumber, '2'"
      );
      const row = (procResult.recordset && procResult.recordset[0]) || null;
      if (!row) return res.status(404).json({ error: 'Job not found' });
      // console.log("####",row);

      const raw = str(get(row, 'JobBookingID')) || str(get(row, 'BookingID'));
      const jobBookingId = raw.includes(',') ? raw.split(',')[0].trim() : raw;
      console.log("####",jobBookingId);
      const companyId = COMPANY_ID;

      // ---- Header ----
      const header = {
        jobNo: str(get(row, 'JobBookingNo')) || jobNo,
        soNo: str(get(row, 'OrderBookingNo')),
        jobDate: str(get(row, 'BookingDate')),
        estNo: '',
        delDate: str(get(row, 'DeliveryDate')),
        quantity: str(get(row, 'OrderQuantity')),
        refProductMasterCode: str(get(row, 'RefProductMasterCode')) || '',
        soQuantity: str(get(row, 'OrderQuantity'))
      };

      const recordset = procResult.recordset || [];

      // ---- Job Info (first component row; packaging PDF uses per-component jobInfo) ----
      const jobInfo = mapJobInfoFromProcRow(row);

      // ---- Paper Details: first component fallback for commercial ----
      let paperDetails = await fetchPaperDetailsForComponent(
        pool,
        companyId,
        jobBookingId,
        get(row, 'JobBookingJobCardContentsID'),
        row
      );

      // ---- Gang Jobs Paper Details: supplementary section (only for packaging cards) ----
      let gangPaperDetails = [];
      if (cardType === 'packaging' && jobBookingId) {
        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          const gpRes = await request.query(GangJobPaperDetailsQuery);
          const gpRows = gpRes.recordset || [];
          if (gpRows.length > 0) {
            gangPaperDetails = gpRows.map(r => ({
              itemCode: str(pickCol(r, 'ItemCode', 'Item Code')) ,
              itemName: str(pickCol(r, 'ItemName', 'Item Name')) ,
              paperSize: str(pickCol(r, 'PaperSize', 'Paper Size')) ,
              totalSheets: str(pickCol(r, 'TotalSheets', 'Total Sheets')) ,
              cutSize: str(pickCol(r, 'CutSize', 'Cut Size')) ,
              cuts: str(get(r, 'Cuts')) ?? '-',
              finalQty: str(pickCol(r, 'Final_Quantity', 'FinalQty', 'Final Qty')) || str(pickCol(r, 'TotalSheets', 'Total Sheets')) ,
              itemWeight: str(pickCol(r, 'ItemWeight', 'Item Weight')) 
            }));
          }
        } catch (e) {
          console.warn('[job-card] GangJobPaperDetailsQuery failed:', e.message);
        }
      }

      // ---- Gang Jobs: for the "GANG JOBS" QR table (only for packaging cards) ----
      let gangJobs = [];
      if (jobBookingId) {
        try {
          request = pool.request();
          request.input('PrimaryJobBookingNo', sql.NVarChar(100), header.jobNo || jobNo);
          console.log('[PENDING] primaryjobbookingno:', header.jobNo);
          const gangRes = await request.query(GangJobsQuery);
          console.log('[PENDING] gangRes:', gangRes);
          const gangRows = gangRes.recordset || [];
          gangJobs = gangRows.map(r => ({
            jobBookingNo: str(get(r, 'JobBookingNo')) || '-',
            quantity: str(get(r, 'OrderOty')) || '-',
            gangUps: str(get(r, 'GangUps')) || '-',
            jobCardContentNo: str(get(r, 'JobCardContentNo')) || '-',
            primaryjobbookingno: str(get(r, 'primaryjobbookingno')) || ''
          }));
        } catch (e) {
          console.warn('[job-card] GangJobs query failed:', e.message);
        }
      }

      // ---- Print Details from procedure (first row; packaging PDF uses per-component printDetails) ----
      const printDetails = mapPrintDetailsFromProcRow(row);

      // ---- Packaging: per-component blocks + job-level batch/corrugation ----
      let packagingComponents = [];
      let operationDetails = [];
      let allocatedMaterials = [];
      let corrugationDetails = [];
      let batchDetails = [];
      if (jobBookingId && cardType === 'packaging') {
        const componentList = extractComponentsFromRecordset(recordset);
        for (const comp of componentList) {
          const contentsId = comp.JobBookingJobCardContentsID;
          const compRow = recordset.find(r => get(r, 'JobBookingJobCardContentsID') === contentsId) || row;
          const jobCardContentNo = str(get(compRow, 'JobCardContentNo')) || jobNo;
          packagingComponents.push({
            partName: comp.PlanContName,
            jobCardContentNo,
            qrCode: jobCardContentNo,
            header: mapPackagingComponentHeader(header, compRow, jobNo),
            jobInfo: mapJobInfoFromProcRow(compRow),
            paperDetails: await fetchPaperDetailsForComponent(pool, companyId, jobBookingId, contentsId, compRow),
            printDetails: mapPrintDetailsFromProcRow(compRow),
            operationDetails: await fetchOperationDetailsForComponent(pool, companyId, jobBookingId, contentsId),
            allocatedMaterials: await fetchAllocatedMaterialsForComponent(pool, companyId, jobBookingId, contentsId)
          });
        }

        if (packagingComponents.length === 0) {
          const contentsId = get(row, 'JobBookingJobCardContentsID');
          const jobCardContentNo = str(get(row, 'JobCardContentNo')) || jobNo;
          packagingComponents.push({
            partName: jobInfo.contentName || 'Main',
            jobCardContentNo,
            qrCode: jobCardContentNo,
            header: mapPackagingComponentHeader(header, row, jobNo),
            jobInfo,
            paperDetails,
            printDetails,
            operationDetails: await fetchOperationDetailsForComponent(pool, companyId, jobBookingId, contentsId),
            allocatedMaterials: await fetchAllocatedMaterialsForComponent(pool, companyId, jobBookingId, contentsId)
          });
        }

        const firstComp = packagingComponents[0];
        operationDetails = firstComp.operationDetails;
        allocatedMaterials = firstComp.allocatedMaterials;
        paperDetails = firstComp.paperDetails;

        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          const corrRes = await request.query(CorrugationDetailsQuery);
          const corrRows = corrRes.recordset || [];
          corrugationDetails = corrRows.map(r => ({
            plyNo: str(get(r, 'PlyNo')) ?? '',
            flute: str(get(r, 'Flute')) || 'None',
            itemCode: str(get(r, 'ItemCode')) || '',
            itemDetails: str(get(r, 'ItemDetails')) || '',
            dechleSize: str(get(r, 'DechleSize')) || '',
            cutSize: str(get(r, 'CutSize')) || '',
            weightGm: str(get(r, 'WeightGm')) ?? '',
            sheets: str(get(r, 'Sheets')) ?? ''
          }));
        } catch (e) {
          console.warn('[job-card] CorrugationDetails query failed:', e.message);
        }
        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          const batchRes = await request.query(JobBookingBatchDetailsQuery);
          batchDetails = (batchRes.recordset || []).map(r => ({
            quantity: str(get(r, 'Quantity')) ?? '',
            batchNo: str(get(r, 'BatchNo')) || '',
            mfgDate: str(get(r, 'MfgDate')) || '',
            expDate: str(get(r, 'ExpDate')) || ''
          }));
        } catch (e) {
          console.warn('[job-card] JobBookingBatchDetails query failed:', e.message);
        }
      }

      // ---- Paper Flow: from procedure GetPaperFlowForJob (and header rows from procedure row) ----
      let paperFlow = [];
      const paperFlowHeaderRows = [
        { operation: 'Printing Front Side', description: str(get(row, 'Paper')) || '', qty: str(get(row, 'TotalSheets')) || '', unit: 'Sheet' },
        { operation: 'Printing Front Side', description: str(get(row, 'FrontColorName')) || str(get(row, 'FrontColor')) || '', qty: '', unit: 'Kg' }
      ];
      try {
        request = pool.request();
        request.input('ContID', sql.NVarChar(100), jobNo);
        const flowResult = await request.query('EXEC dbo.GetPaperFlowForJob @ContID');
        const flowRows = flowResult.recordset || [];
        paperFlow = flowRows.map(r => ({
          jobNo: str(get(r, 'JobNo')) || jobNo,
          compName: str(get(r, 'CompName')) || str(get(r, 'ComponentName')) || str(get(r, 'PlanContName')) || '',
          componentName: str(get(r, 'ComponentName')) || str(get(r, 'CompName')) || str(get(r, 'PlanContName')) || '',
          stage: str(get(r, 'Stage')) || str(get(r, 'MaterialStatus')) || '',
          voucherNo: str(get(r, 'VoucherNo')) || '',
          voucherDate: str(get(r, 'VoucherDate')) || '',
          itemCode: str(get(r, 'ItemCode')) || '',
          itemName: str(get(r, 'ItemName')) || '',
          qty: str(get(r, 'Qty')) || ''
        }));
      } catch (e) {
        console.warn('[job-card] GetPaperFlowForJob failed:', e.message);
      }

      // ---- Delivery Details: shown below Paper Flow in packaging PDF ----
      let deliveryDetails = {
        orderQty: str(pickCol(row, 'OrderQuantity', 'orderqty')) || '-',
        gpnQty: str(pickCol(row, 'GpnQty', 'gpnqty')) || '-',
        deliveredQty: str(pickCol(row, 'DeliveredQty', 'deliveredqty')) || '-',
        deliveryDate: formatIndianDateTime(pickCol(row, 'DeliveryDate', 'deliverydate')) || '-'
      };
      const jbIdInt = jobBookingId ? parseInt(String(jobBookingId).replace(/,.*/, ''), 10) : null;
      if (!forReport) try {
        request = pool.request();
        request.input('JobBookingNo', sql.NVarChar(50), jobNo);
        request.input('ClientName', sql.NVarChar(200), null);
        request.input('SalesPersonID', sql.Int, null);
        request.input('FromJobDate', sql.Date, null);
        request.input('ToJobDate', sql.Date, null);
        bindBookFilters(request);
        const searchRes = await request.query(JobCardSearchQuery);
        const searchRows = rowsFromQueryResult(searchRes);
        const searchRow = searchRows.find(r => str(get(r, 'JobBookingNo')) === jobNo) || searchRows[0];
        if (searchRow) {
          deliveryDetails = {
            orderQty: str(pickCol(searchRow, 'OrderQuantity')) || deliveryDetails.orderQty,
            gpnQty: str(pickCol(searchRow, 'GpnQty')) || deliveryDetails.gpnQty,
            deliveredQty: str(pickCol(searchRow, 'DeliveredQty')) || deliveryDetails.deliveredQty,
            deliveryDate: formatIndianDateTime(pickCol(searchRow, 'DeliveryDate')) || deliveryDetails.deliveryDate
          };
        }
      } catch (e) {
        console.warn('[job-card] DeliveryDetails via JobCardSearchQuery failed:', e.message);
      }

      // ---- Delivery Breakdown: voucher-wise dispatch qty/date ----
      let deliveryBreakdown = [];
      if (jbIdInt != null && !Number.isNaN(jbIdInt)) {
        try {
          request = pool.request();
          request.input('JobBookingID', sql.Int, jbIdInt);
          const breakdownRes = await request.query(DeliveryBreakdownQuery);
          const breakdownRows = breakdownRes.recordset || [];
          deliveryBreakdown = breakdownRows.map(r => ({
            voucherNo: str(get(r, 'VoucherNo')) || '-',
            dispatchQty: str(get(r, 'DispatchQty')) || '0',
            deliverydate: formatIndianDateTime(get(r, 'deliverydate')) || '-'
          }));
        } catch (e) {
          console.warn('[job-card] DeliveryBreakdownQuery failed:', e.message);
        }
      }

      // ---- Raw Material QC Details: from procedure GetRawMaterialQC_ByJobBooking ----
      let rawMaterialQCDetails = [];
      if (jbIdInt != null && !Number.isNaN(jbIdInt)) {
        try {
          request = pool.request();
          request.input('JobBookingID', sql.Int, jbIdInt);
          const qcResult = await request.query('EXEC dbo.GetRawMaterialQC_ByJobBooking @JobBookingID');
          const qcRows = qcResult.recordset || [];
          // Procedure may return two columns named TransactionDetailID → driver gives array; use first element
          const toTdId = (v) => {
            if (v == null) return null;
            if (Array.isArray(v)) return v.length > 0 ? v[0] : null;
            return v;
          };
          // Per TransactionDetailID: if all OverallStatus are OK or NA then QA status OK, else Not OK
          const statusByTdId = {};
          for (const r of qcRows) {
            const tdId = toTdId(get(r, 'TransactionDetailID'));
            if (tdId == null) continue;
            const key = String(tdId);
            if (!statusByTdId[key]) statusByTdId[key] = [];
            const os = (get(r, 'OverallStatus') != null ? String(get(r, 'OverallStatus')).trim().toUpperCase() : '');
            statusByTdId[key].push(os === 'OK' || os === 'NA');
          }
          const qaStatusByTdId = {};
          for (const [key, arr] of Object.entries(statusByTdId)) {
            qaStatusByTdId[key] = arr.every(Boolean) ? 'OK' : 'Not OK';
          }
          const fmtDate = (v) => {
            if (v == null) return '';
            const d = typeof v === 'string' ? new Date(v) : v;
            return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 19).replace('T', ' ');
          };
          rawMaterialQCDetails = qcRows.map(r => {
            const tdId = toTdId(get(r, 'TransactionDetailID'));
            const key = tdId != null ? String(tdId) : '';
            const createdAt = get(r, 'CreatedAt');
            return {
              transactionDetailId: tdId,
              itemName: str(get(r, 'ItemName')) || '-',
              voucherNo: str(get(r, 'VoucherNo')) || '-',
              auditDate: fmtDate(createdAt),
              remarks: str(get(r, 'Remarks')) || '',
              overallStatus: str(get(r, 'OverallStatus')) || '-',
              qaStatus: qaStatusByTdId[key] || '-',
              qaDate: fmtDate(createdAt)
            };
          });
        } catch (e) {
          console.warn('[job-card] GetRawMaterialQC_ByJobBooking failed:', e.message);
        }
      }

      // ---- Footer from procedure ----
      const footer = {
        preparedBy: str(get(row, 'UserName')) || str(get(row, 'PrintedBy')),
        checkedBy: '',
        approved: str(get(row, 'ApprovalBy')) || '',
        printDateAndTime: str(get(row, 'PrintedDate')) || '',
        modifiedDate: str(get(row, 'LastModifiedDate')) || ''
      };

      const packaging = {
        type: 'packaging',
        jobNumber: jobNo,
        displayId: packagingComponents[0]?.jobCardContentNo || str(get(row, 'JobCardContentNo')) || jobNo,
        qrCode: packagingComponents[0]?.jobCardContentNo || str(get(row, 'JobCardContentNo')) || jobNo,
        header,
        jobInfo,
        components: packagingComponents,
        paperDetails,
        gangJobs,
        gangPaperDetails,
        printDetails,
        operationDetails,
        allocatedMaterials,
        batchDetails,
        corrugationDetails,
        paperFlow,
        deliveryDetails,
        deliveryBreakdown,
        paperFlowHeaderRows,
        rawMaterialQCDetails,
        footer
      };

      if (cardType === 'packaging') {
        return res.json(packaging);
      }

      // Commercial / book job card: get components from JobBookingJobCardContents, then run operations/allocations per component
      const bookHeader = {
        jobDocketNo: header.jobNo || jobNo,
        jobDocketDate: header.jobDate || '',
        orderQty: (header.quantity != null && header.quantity !== '') ? header.quantity + ' PCS' : '',
        jobQty: (header.soQuantity != null && header.soQuantity !== '') ? header.soQuantity + ' PCS' : header.quantity || '',
        deliveryDate: header.delDate || ''
      };
      const generalInfo = {
        clientName: jobInfo.clientName || '-',
        jobPriority: jobInfo.jobPriority || '-',
        quotationNo: str(get(row, 'BookingNo')) || '',
        jobName: jobInfo.jobName || '-',
        poNo: jobInfo.poNo || '-',
        poDate: jobInfo.poDate || '-',
        closeSize: jobInfo.jobSizeMm || '-',
        itemType: jobInfo.ProductHSNName,
        executive: jobInfo.coordinator || '-',
        erpCode: '',
        salesPerson: jobInfo.salesPerson || '-',
        jobCardRemarks: str(get(row, 'Remark')) || str(get(row, 'JobCardRemark')) || '',
        salesOrderRemarks: str(get(row, 'JobBookingRemark')) || ''
      };

      console.log("#############4",JSON.stringify(jobInfo));

      // Components from ProductionWorkOrderPrint procedure recordset (one row per component with JobBookingJobCardContentsID)
      const components = extractComponentsFromRecordset(recordset);
      console.log('[job-card] Components from procedure:', components);

      const parts = [];
      const contentIdType = sql.BigInt;
      // console.log("#############2",components);
      for (const comp of components) {
        const contentsId = comp.JobBookingJobCardContentsID;
        // if (contentsId == null) continue;
        const partName = comp.PlanContName ;

        // Find the component-specific row(s) from procedure output
        const compRows = recordset.filter(r => get(r, 'JobBookingJobCardContentsID') === contentsId);
        // console.log("#############3",compRows);
        const compRow = compRows[0] || row; // fallback to first row if not found

        let compOperations = [];
        let compMaterials = [];
        let compPaperRows = [];

        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          request.input('JobBookingJobCardContentsID', contentIdType, contentsId);
          const opRes = await request.query(OperationDetailsQuery);
          const opRows = opRes.recordset || [];
          const toolBySeq = {};
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          request.input('JobBookingJobCardContentsID', contentIdType, contentsId);
          const toolRes = await request.query(ToolAllocationDetailsQuery);
          (toolRes.recordset || []).forEach(r => {
            const seq = get(r, 'SequenceNo');
            if (seq != null) toolBySeq[String(seq)] = { toolCode: str(get(r, 'ToolCode')), refNo: str(get(r, 'ToolRefCode')) };
          });
          compOperations = opRows.map((r, i) => {
            const seq = get(r, 'SequenceNo');
            const tool = seq != null ? toolBySeq[String(seq)] : null;
            return {
              sn: i + 1,
              operationName: str(get(r, 'ProcessName')) || '-',
              scheduleMachineName: str(get(r, 'ScheduledMachineName')) || '-',
              scheduleQty: str(get(r, 'ToBeProduceQty')) || '0',
              employeeName: str(get(r, 'EmployeeName')) || '-',
              proMachineName: str(get(r, 'ProductionMachineName')) || '-',
              proQty: str(get(r, 'ReadyQty')) || str(get(r, 'ProductionQuantity')) || '0',
              date: str(get(r, 'FromTime')) || '',
              status: str(get(r, 'Status')) || '-',
              remark: str(get(r, 'Remark')) || '',
              toolCode: tool ? tool.toolCode : '',
              refNo: tool ? tool.refNo : ''
            };
          });
          const opsWithoutTool = compOperations.filter(op => !op.toolCode && !op.refNo);
          const opsWithTool = compOperations.filter(op => op.toolCode || op.refNo);
          compOperations = [...opsWithoutTool, ...opsWithTool];
          compOperations.forEach((op, idx) => { op.sn = idx + 1; });
        } catch (e) {
          console.warn('[job-card] Commercial component op/tool failed for', contentsId, e.message);
        }

        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          request.input('JobBookingJobCardContentsID', contentIdType, contentsId);
          const allocRes = await request.query(AllocateMaterialDetailsQuery);
          const allocRows = allocRes.recordset || [];
          compMaterials = allocRows.map(r => ({
            processName: str(get(r, 'OperationName')) || '-',
            itemName: str(get(r, 'Material')) || '-',
            reqQty: str(get(r, 'Qty')) || '0',
            unit: str(get(r, 'Unit')) || '-'
          }));
        } catch (e) {
          console.warn('[job-card] Commercial component alloc failed for', contentsId, e.message);
        }

        try {
          request = pool.request();
          request.input('CompanyID', sql.NVarChar(10), companyId);
          request.input('JobBookingID', sql.NVarChar(50), jobBookingId);
          request.input('JobBookingJobCardContentsID', contentIdType, contentsId);
          const itemRes = await request.query(ItemDetailsQuery);
          compPaperRows = itemRes.recordset || [];
        } catch (e) {
          console.warn('[job-card] Commercial component ItemDetails failed for', contentsId, e.message);
        }

        // Component-specific details from procedure row
        const compJobCardContentNo = str(get(compRow, 'JobCardContentNo')) || '';
        const compCloseSize = dedupeSizeString(str(get(compRow, 'JobCloseSize')) || str(get(compRow, 'CloseSize')) || '-');
        const compColour = str(get(compRow, 'FrontColor')) || str(get(compRow, 'FrontColorName')) || '-';
        const compQuantity = str(get(compRow, 'OrderQuantity')) || str(get(compRow, 'Quantity')) || '-';
        const compPaper = str(get(compRow, 'Paper')) || '-';
        const compPaperSize = str(get(compRow, 'PaperSizeinMM')) || str(get(compRow, 'PaperSize')) || '-';
        const compTotalSheets = str(get(compRow, 'TotalSheets')) || str(get(compRow, 'ActualSheets')) || '-';
        const compWeight = str(get(compRow, 'TotalRequiredWt')) || str(get(compRow, 'ActualWt')) || '-';
        const compPaperBy = str(get(compRow, 'PaperBy')) || '-';
        const compCutSize = str(get(compRow, 'CutSize')) || '-';
        const compMachine = str(get(compRow, 'MachineName')) || '-';
        const compUps = str(get(compRow, 'TotalUps')) || str(get(compRow, 'Ups')) || '-';
        const compPrintingStyle = str(get(compRow, 'PrintingStyle')) || '';
        const compImpressions = str(get(compRow, 'ImpressionsToBeCharged')) || '';

        const firstPaper = compPaperRows[0];
        parts.push({
          partName,
          qrCode: compJobCardContentNo,
          closeSize: compCloseSize,
          colour: compColour,
          quantity: compQuantity ? (compQuantity.includes('PCS') ? compQuantity : compQuantity + ' PCS') : '-',
          paperType: firstPaper ? str(get(firstPaper, 'ItemName')) : compPaper,
          sheetsFull: firstPaper ? str(get(firstPaper, 'TotalSheets')) : compTotalSheets,
          kgs: compWeight,
          paperBy: compPaperBy,
          cutSize: firstPaper ? str(get(firstPaper, 'CutSize')) : compCutSize,
          sheetsCut: firstPaper ? str(get(firstPaper, 'TotalSheets')) : compTotalSheets,
          machine: compMachine,
          ups: compUps,
          printingImpressions: compPrintingStyle ? `Form Details:${compPrintingStyle} & Impressions:${compImpressions}` : (compImpressions ? `Impressions:${compImpressions}` : '-'),
          operations: compOperations.map((op, i) => ({
            sn: op.sn != null ? op.sn : i + 1,
            operationName: op.operationName,
            scheduleMachineName: op.scheduleMachineName,
            scheduleQty: op.scheduleQty,
            employeeName: op.employeeName != null ? String(op.employeeName) : '-',
            proMachineName: op.proMachineName,
            proQty: op.proQty,
            date: op.date || '-',
            status: op.status,
            remark: op.remark || ''
          })),
          processMaterials: compMaterials
        });
      }

      if (parts.length === 0) {
        const firstPaper = paperDetails && paperDetails[0];
        parts.push({
          partName: jobInfo.contentName || 'Main',
          qrCode: str(get(row, 'JobCardContentNo')) || jobNo,
          closeSize: jobInfo.jobSizeMm || '-',
          colour: printDetails.frontColor || '-',
          quantity: (header.quantity != null && header.quantity !== '') ? header.quantity + ' PCS' : '-',
          paperType: firstPaper ? firstPaper.itemName : '-',
          sheetsFull: firstPaper ? firstPaper.totalSheets : jobInfo.totalReqSheets || '-',
          kgs: firstPaper ? firstPaper.itemWeight : '-',
          paperBy: jobInfo.paperBy || '-',
          cutSize: firstPaper ? firstPaper.cutSize : str(get(row, 'CutSize')) || '-',
          sheetsCut: firstPaper ? firstPaper.totalSheets : jobInfo.totalReqSheets || '-',
          machine: printDetails.machineName || '-',
          ups: jobInfo.ups || '-',
          printingImpressions: (printDetails.printingStyle || printDetails.frontColor) ? `Form Details:${printDetails.printingStyle || ''} & Impressions:${jobInfo.totalReqSheets || ''}` : '-',
          operations: [],
          processMaterials: []
        });
      }

      const commercial = {
        type: 'commercial',
        jobNumber: jobNo,
        displayId: str(get(row, 'JobCardContentNo')) || jobNo,
        header: bookHeader,
        generalInfo,
        gangJobs,
        parts,
        paperFlow: paperFlow || [],
        deliveryDetails,
        deliveryBreakdown,
        rawMaterialQCDetails,
        footer
      };
      return res.json(commercial);
    }
  } catch (err) {
    console.error('[job-card] Error:', err);
    return res.status(500).json({ error: 'Failed to load job card', message: err.message || String(err) });
  }
});

export default router;

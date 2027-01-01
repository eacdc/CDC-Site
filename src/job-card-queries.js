/**
 * Parameterized queries for Job Card data.
 * Use @CompanyID, @JobBookingID, @JobBookingJobCardContentsID (optional, for component-wise commercial).
 * Component list comes from ProductionWorkOrderPrint procedure recordset (JobBookingJobCardContentsID per row).
 */
export const ItemDetailsQuery = `
SELECT
  IM.ItemCode,
  CONCAT(Nullif(IM.ItemName,''), '-', Nullif(IM.ManufecturerItemCode,'')) AS ItemName,
  ISNULL(IM.ItemSize, IM.SizeW) AS PaperSize,
  (ISNULL(JC.ActualSheets, 0) + ISNULL(JC.WastageSheets, 0) + ISNULL(JC.MakeReadyWastageSheet, 0)) AS TotalSheets,
  JC.CutSize,
  (ISNULL(JC.CutL, 0) * ISNULL(JC.CutW, 0) + ISNULL(JC.CutLH, 0) * ISNULL(JC.CutHL, 0)) AS Cuts,
  (ISNULL(JC.CutL, 0) * ISNULL(JC.CutW, 0) + ISNULL(JC.CutLH, 0) * ISNULL(JC.CutHL, 0)) * JC.FullSheets AS Final_Quantity,
  JC.TotalPaperWeightInKg AS ItemWeight,
  JC.PlanContName,
  JC.JobCardContentNo
FROM JobBookingJobCard J
INNER JOIN JobBookingJobCardContents JC ON J.JobBookingID = JC.JobBookingID AND J.CompanyID = JC.CompanyID
INNER JOIN JobBookingJobCardProcessMaterialRequirement JM ON JC.JobBookingJobCardContentsID = JM.JobBookingJobCardContentsID AND JC.CompanyID = JM.CompanyID AND ISNULL(JM.IsDeletedTransaction, 0) = 0
INNER JOIN ItemMaster IM ON JM.ItemID = IM.ItemID AND JC.CompanyID = IM.CompanyID
INNER JOIN ItemGroupMaster IGM ON IGM.ItemGroupID = IM.ItemGroupID AND IGM.CompanyID = IM.CompanyID AND IGM.ItemGroupNameID IN (-1, -2, -14)
WHERE J.CompanyID = @CompanyID AND J.JobBookingID = @JobBookingID
  AND (@JobBookingJobCardContentsID IS NULL OR JC.JobBookingJobCardContentsID = @JobBookingJobCardContentsID)
GROUP BY IM.ItemCode, IM.ItemName, IM.ManufecturerItemCode, IM.ItemSize, IM.SizeW, JC.ActualSheets, JC.WastageSheets, JC.MakeReadyWastageSheet, JC.CutSize, JC.CutL, JC.CutW, JC.CutLH, JC.CutHL, JC.FullSheets, JC.TotalPaperWeightInKg, JC.PlanContName, JC.JobCardContentNo, JM.SequenceNo, JM.JobBookingJobCardContentsID, JM.JobBookingID
ORDER BY JM.SequenceNo
`;

export const OperationDetailsQuery = `

SELECT DISTINCT
    JP.SequenceNo,
    JP.Remarks,

    CASE 
        WHEN ISNULL(JP.RateFactor, '') = '' 
        THEN PM.ProcessName 
        ELSE PM.ProcessName + ' - (' + JP.RateFactor + ')' 
    END AS ProcessName,

    /* ===============================
       Scheduled Machine (JSR → JP fallback)
       =============================== */
    CASE
        WHEN ISNULL(MCH_JSR.MachineName, '') <> '' 
            THEN MCH_JSR.MachineName
        ELSE ISNULL(MCH_JP.MachineName, '-')
    END AS ScheduledMachineName,

    /* ===============================
       Production Machine
       =============================== */
    ISNULL(MCH_PROD.MachineName, '-')           AS ProductionMachineName,

    /* ===============================
       Quantities
       =============================== */
    ISNULL(OPS.ScheduledQty, JP.ToBeProduceQty) AS ToBeProduceQty,
    ISNULL(OPS.ProducedQty, 0)                  AS ReadyQty,
    ISNULL(OPS.ProducedQty, 0)                  AS ProductionQuantity,

    /* ===============================
       Operator + Time
       UserMaster first, LedgerMaster fallback
       =============================== */
    ISNULL(UM.UserName, ISNULL(LM.LedgerName, '-')) AS EmployeeName,
    FORMAT(OPS.LastToTime, 'dd-MMM-yyyy')            AS FromTime,

    JP.Status,
    ISNULL(NULLIF(PE.Remark, ''), '-')          AS Remark

FROM JobBookingJobCard J

INNER JOIN JobBookingJobCardContents JJ
    ON J.JobBookingID   = JJ.JobBookingID
   AND J.CompanyID      = JJ.CompanyID

INNER JOIN JobBookingJobCardProcess JP
    ON JJ.JobBookingJobCardContentsID       = JP.JobBookingJobCardContentsID
   AND JJ.CompanyID                         = JP.CompanyID
   AND ISNULL(JP.IsDeletedTransaction, 0)   = 0

INNER JOIN ProcessMaster PM
    ON PM.ProcessID  = JP.ProcessID
   AND PM.CompanyID  = JP.CompanyID

/* ===============================
   OPS: aggregate JSR and PE separately to avoid cartesian fan-out
   =============================== */
LEFT JOIN (
    SELECT
        JP2.JobBookingJobCardContentsID,
        JP2.ProcessID,
        CASE 
            WHEN ISNULL(JSR_AGG.ScheduleQty, 0) > 0
                THEN JSR_AGG.ScheduleQty
            ELSE ISNULL(JP2.ToBeProduceQty, 0)
        END                                     AS ScheduledQty,
        ISNULL(PE_AGG.ProducedQty, 0)           AS ProducedQty,
        JSR_AGG.ScheduledMachineID              AS ScheduledMachineID,
        PE_AGG.ProductionMachineID              AS ProductionMachineID,
        PE_AGG.LastToTime                       AS LastToTime
    FROM JobBookingJobCardProcess JP2
    LEFT JOIN (
        SELECT
            JSR2.JobBookingID,
            JSR2.JobBookingJobCardContentsID,
            JSR2.ProcessID,
            JSR2.CompanyID,
            SUM(ISNULL(JSR2.ScheduleQty, 0))    AS ScheduleQty,
            MAX(JSR2.MachineID)                 AS ScheduledMachineID
        FROM JobScheduleRelease JSR2
        WHERE JSR2.JobBookingID                   = @JobBookingID
          AND JSR2.CompanyID                      = @CompanyID
          AND ISNULL(JSR2.IsDeletedTransaction,0) = 0
          AND ISNULL(JSR2.IsOnlineProcess,0)      = 0
        GROUP BY
            JSR2.JobBookingID,
            JSR2.JobBookingJobCardContentsID,
            JSR2.ProcessID,
            JSR2.CompanyID
    ) JSR_AGG
        ON JSR_AGG.JobBookingID                  = JP2.JobBookingID
       AND JSR_AGG.JobBookingJobCardContentsID    = JP2.JobBookingJobCardContentsID
       AND JSR_AGG.ProcessID                      = JP2.ProcessID
       AND JSR_AGG.CompanyID                      = JP2.CompanyID
    LEFT JOIN (
        SELECT
            PE2.JobBookingJobCardContentsID,
            PE2.ProcessID,
            SUM(ISNULL(PE2.ProductionQuantity,0)) AS ProducedQty,
            MAX(PE2.MachineID)                    AS ProductionMachineID,
            MAX(PE2.ToTime)                       AS LastToTime
        FROM ProductionEntry PE2
        GROUP BY
            PE2.JobBookingJobCardContentsID,
            PE2.ProcessID
    ) PE_AGG
        ON PE_AGG.JobBookingJobCardContentsID    = JP2.JobBookingJobCardContentsID
       AND PE_AGG.ProcessID                      = JP2.ProcessID
    WHERE JP2.JobBookingID = @JobBookingID
      AND JP2.CompanyID    = @CompanyID
) OPS
    ON OPS.JobBookingJobCardContentsID = JP.JobBookingJobCardContentsID
   AND OPS.ProcessID                   = JP.ProcessID

LEFT JOIN MachineMaster MCH_JSR
    ON MCH_JSR.MachineId = OPS.ScheduledMachineID
   AND MCH_JSR.CompanyID  = JP.CompanyID

LEFT JOIN MachineMaster MCH_JP
    ON MCH_JP.MachineId  = JP.MachineID
   AND MCH_JP.CompanyID   = JP.CompanyID

LEFT JOIN MachineMaster MCH_PROD
    ON MCH_PROD.MachineId = OPS.ProductionMachineID
   AND MCH_PROD.CompanyID  = JP.CompanyID

LEFT JOIN ProductionEntry PE
    ON PE.JobBookingJobCardContentsID = OPS.JobBookingJobCardContentsID
   AND PE.ProcessID                   = OPS.ProcessID
   AND PE.ToTime                      = OPS.LastToTime

LEFT JOIN UserMaster UM
    ON UM.UserID   = PE.EmployeeID

LEFT JOIN LedgerMaster LM
    ON LM.LedgerID  = PE.EmployeeID
   AND LM.CompanyID = JP.CompanyID
   AND UM.UserID IS NULL

WHERE J.CompanyID    = @CompanyID
  AND J.JobBookingID = @JobBookingID
  AND (
        @JobBookingJobCardContentsID IS NULL
        OR JJ.JobBookingJobCardContentsID = @JobBookingJobCardContentsID
      )

ORDER BY JP.SequenceNo;



`;

// export const AllocateMaterialDetailsQuery = `
// SELECT
//   PM.ProcessName AS OperationName,
//   IM.ItemName AS Material,
//   ISNULL(ISS.IssueQuantity, JBMR.EstimatedQuantity) AS Qty,
//   IM.StockUnit AS Unit
// FROM JobBookingJobCard JB
// INNER JOIN JobBookingJobCardContents JBC ON JBC.JobBookingID = JB.JobBookingID AND JBC.CompanyID = JB.CompanyID AND ISNULL(JB.IsDeletedTransaction, 0) = 0 AND ISNULL(JBC.IsDeletedTransaction, 0) = 0
// INNER JOIN JobBookingJobCardProcess JCP ON JCP.JobBookingJobCardContentsID = JBC.JobBookingJobCardContentsID AND JCP.CompanyID = JBC.CompanyID AND ISNULL(JCP.IsDeletedTransaction, 0) = 0
// INNER JOIN JobBookingJobCardProcessMaterialRequirement JBMR ON JBMR.JobBookingID = JCP.JobBookingID AND JBMR.JobBookingJobCardContentsID = JCP.JobBookingJobCardContentsID AND JBMR.ProcessID = JCP.ProcessID AND JBMR.MachineID = JCP.MachineID AND JBMR.CompanyID = JCP.CompanyID AND ISNULL(JBMR.IsDeletedTransaction, 0) = 0
// INNER JOIN ItemMaster IM ON JBMR.ItemID = IM.ItemID AND JBMR.CompanyID = IM.CompanyID
// INNER JOIN ItemGroupMaster IGM ON IGM.ItemGroupID = IM.ItemGroupID AND IGM.CompanyID = IM.CompanyID
// LEFT JOIN ProcessMaster PM ON PM.ProcessID = JBMR.ProcessID AND PM.CompanyID = JBMR.CompanyID
// LEFT JOIN (SELECT IA.JobBookingJobcardContentsID, II.IssueQuantity FROM ItemAllocationPending IA LEFT JOIN ItemIssuePending II ON IA.JobBookingJobcardContentsID = II.JobBookingJobcardContentsID) AS ISS ON ISS.JobBookingJobcardContentsID = JBMR.JobBookingJobcardContentsID
// WHERE JB.CompanyID = @CompanyID AND JB.JobBookingID = @JobBookingID
// `;

export const AllocateMaterialDetailsQuery = `
SELECT
  PM.ProcessName AS OperationName,
  IM.ItemName AS Material,
  JBMR.RequiredQuantityInStockUnit as Qty,
  IM.StockUnit AS Unit
FROM JobBookingJobCard JB
INNER JOIN JobBookingJobCardContents JBC ON JBC.JobBookingID = JB.JobBookingID AND JBC.CompanyID = JB.CompanyID AND ISNULL(JB.IsDeletedTransaction, 0) = 0 AND ISNULL(JBC.IsDeletedTransaction, 0) = 0
INNER JOIN JobBookingJobCardProcess JCP ON JCP.JobBookingJobCardContentsID = JBC.JobBookingJobCardContentsID AND JCP.CompanyID = JBC.CompanyID AND ISNULL(JCP.IsDeletedTransaction, 0) = 0
INNER JOIN JobBookingJobCardProcessMaterialRequirement JBMR ON JBMR.JobBookingID = JCP.JobBookingID AND JBMR.JobBookingJobCardContentsID = JCP.JobBookingJobCardContentsID AND JBMR.ProcessID = JCP.ProcessID AND JBMR.MachineID = JCP.MachineID AND JBMR.CompanyID = JCP.CompanyID AND ISNULL(JBMR.IsDeletedTransaction, 0) = 0
INNER JOIN ItemMaster IM ON JBMR.ItemID = IM.ItemID AND JBMR.CompanyID = IM.CompanyID
INNER JOIN ItemGroupMaster IGM ON IGM.ItemGroupID = IM.ItemGroupID AND IGM.CompanyID = IM.CompanyID
LEFT JOIN ProcessMaster PM ON PM.ProcessID = JBMR.ProcessID AND PM.CompanyID = JBMR.CompanyID
WHERE JB.CompanyID = @CompanyID AND JB.JobBookingID = @JobBookingID
  AND (@JobBookingJobCardContentsID IS NULL OR JBC.JobBookingJobCardContentsID = @JobBookingJobCardContentsID)
`;


export const ToolAllocationDetailsQuery = `
SELECT DISTINCT
  JP.SequenceNo,
  ISNULL(TM.ToolCode, '-') AS ToolCode,
  ISNULL(TM.ToolRefCode, '') AS ToolRefCode
FROM JobBookingJobCard J
INNER JOIN JobBookingJobCardContents JJ ON J.JobBookingID = JJ.JobBookingID AND J.CompanyID = JJ.CompanyID
INNER JOIN JobBookingJobCardProcess JP ON JJ.JobBookingJobCardContentsID = JP.JobBookingJobCardContentsID AND JJ.CompanyID = JP.CompanyID
INNER JOIN ProcessMaster PM ON PM.ProcessID = JP.ProcessID AND JP.CompanyID = PM.CompanyID
LEFT JOIN JobBookingJobCardProcessToolAllocation JJPTA ON JJPTA.JobBookingID = J.JobBookingID AND JJPTA.JobBookingJobCardContentsID = JJ.JobBookingJobCardContentsID AND ISNULL(JJPTA.IsDeletedTransaction, 0) = 0
LEFT JOIN ToolMaster TM ON TM.ToolID = JJPTA.ToolID AND PM.ProcessID = JJPTA.ProcessID AND ISNULL(TM.IsDeletedTransaction, 0) = 0
WHERE ISNULL(TM.ToolCode, '') <> '' AND J.CompanyID = @CompanyID AND JJ.JobBookingID = @JobBookingID
  AND (@JobBookingJobCardContentsID IS NULL OR JJ.JobBookingJobCardContentsID = @JobBookingJobCardContentsID)
ORDER BY JP.SequenceNo
`;

/**
 * Corrugation details for packaging job card (JobBookingJobCardCorrugation + ItemMaster + JobBookingJobCardContents).
 * Uses Cutting→CutSize, Deckle→DechleSize; excludes PlyNo = 1. Output: PlyNo, Flute, ItemCode, ItemDetails, DechleSize, CutSize, Weight(Gm), Sheets.
 */
export const CorrugationDetailsQuery = `
SELECT
  JBC.PlyNo,
  ISNULL(JBC.FluteName, 'None') AS Flute,
  IM.ItemCode,
  ISNULL(JBC.ItemDetails, '') AS ItemDetails,
  JBC.Deckle AS DechleSize,
  JBC.Cutting AS CutSize,
  JBC.Weight AS WeightGm,
  JBC.Sheets
FROM JobBookingJobCardCorrugation AS JBC
INNER JOIN ItemMaster AS IM
  ON JBC.ItemID = IM.ItemID
 AND JBC.CompanyID = IM.CompanyID
 AND ISNULL(IM.IsDeletedTransaction, 0) = 0
INNER JOIN JobBookingJobCardContents AS JJ
  ON JJ.JobBookingJobCardContentsID = JBC.JobBookingJobCardContentsID
WHERE JBC.JobBookingID = @JobBookingID
  AND JBC.CompanyID = @CompanyID
  AND ISNULL(JBC.IsDeletedTransaction, 0) = 0
  AND JBC.PlyNo <> 1
ORDER BY JBC.PlyNo ASC
`;

/**
 * CTEs that give one row per JobBookingID with the job's main text component:
 * NoOfPages (JobNoOfPages), BookSize ("H x L" in mm, from SizeHeight / SizeLength)
 * and NoOfForms (form-wise rows). Values are read from ContentSizeValues, e.g.
 * "SizeHeight=210AndOrSizeLength=148AndOr...AndOrJobNoOfPages=96AndOr...".
 * Only components with pages > 0 count, so cartons etc. get no row.
 * Ends without a trailing comma; the last CTE is named BookDetails.
 * contentFilter: extra condition on JobBookingJobCardContents C, to read only some jobs.
 */
const bookDetailsCtes = (contentFilter = '') => `
ContentSizeParsed AS (
    SELECT
        C.JobBookingID,
        C.JobBookingJobCardContentsID,
        CASE WHEN P.PagesAt > 0 THEN TRY_CONVERT(FLOAT,
            SUBSTRING(S.Txt, P.PagesAt + 13, CHARINDEX('AndOr', S.Txt, P.PagesAt + 13) - P.PagesAt - 13)) END AS Pages,
        CASE WHEN P.HeightAt > 0 THEN TRY_CONVERT(FLOAT,
            SUBSTRING(S.Txt, P.HeightAt + 11, CHARINDEX('AndOr', S.Txt, P.HeightAt + 11) - P.HeightAt - 11)) END AS SizeH,
        CASE WHEN P.LengthAt > 0 THEN TRY_CONVERT(FLOAT,
            SUBSTRING(S.Txt, P.LengthAt + 11, CHARINDEX('AndOr', S.Txt, P.LengthAt + 11) - P.LengthAt - 11)) END AS SizeL
    FROM dbo.JobBookingJobCardContents C
    CROSS APPLY (SELECT CAST(ISNULL(C.ContentSizeValues, '') AS NVARCHAR(MAX)) + N'AndOr' AS Txt) S
    CROSS APPLY (SELECT
        CHARINDEX('JobNoOfPages=', S.Txt) AS PagesAt,
        CHARINDEX('SizeHeight=',   S.Txt) AS HeightAt,
        CHARINDEX('SizeLength=',   S.Txt) AS LengthAt) P
    WHERE ISNULL(C.IsDeletedTransaction, 0) = 0
      ${contentFilter}
),

MainTextContent AS (
    SELECT
        CSP.*,
        ROW_NUMBER() OVER (PARTITION BY CSP.JobBookingID
                           ORDER BY CSP.Pages DESC, CSP.JobBookingJobCardContentsID) AS Rn
    FROM ContentSizeParsed CSP
    WHERE CSP.Pages > 0
),

FormsByContent AS (
    SELECT F.JobBookingJobCardContentsID, COUNT(*) AS Forms
    FROM dbo.JobBookingJobCardFormWiseDetails F
    WHERE ISNULL(F.IsDeletedTransaction, 0) = 0
    GROUP BY F.JobBookingJobCardContentsID
),

BookDetails AS (
    SELECT
        MTC.JobBookingID,
        CAST(ROUND(MTC.Pages, 0) AS INT) AS NoOfPages,
        CASE WHEN ISNULL(MTC.SizeH, 0) > 0 AND ISNULL(MTC.SizeL, 0) > 0 THEN
            CASE WHEN ROUND(MTC.SizeH, 1) = ROUND(MTC.SizeH, 0)
                 THEN CAST(CAST(ROUND(MTC.SizeH, 0) AS INT) AS VARCHAR(20))
                 ELSE CAST(CAST(ROUND(MTC.SizeH, 1) AS DECIMAL(10, 1)) AS VARCHAR(20)) END
            + ' x ' +
            CASE WHEN ROUND(MTC.SizeL, 1) = ROUND(MTC.SizeL, 0)
                 THEN CAST(CAST(ROUND(MTC.SizeL, 0) AS INT) AS VARCHAR(20))
                 ELSE CAST(CAST(ROUND(MTC.SizeL, 1) AS DECIMAL(10, 1)) AS VARCHAR(20)) END
        END AS BookSize,
        ISNULL(FBC.Forms, 0) AS NoOfForms
    FROM MainTextContent MTC
    LEFT JOIN FormsByContent FBC
        ON FBC.JobBookingJobCardContentsID = MTC.JobBookingJobCardContentsID
    WHERE MTC.Rn = 1
)`;

/** Book size filter: distinct main-text-component sizes with how many jobs use each (most used first). */
export const BookSizesFilterQuery = `
WITH ${bookDetailsCtes()}
SELECT BD.BookSize, COUNT(*) AS JobCount
FROM BookDetails BD
JOIN dbo.JobBookingJobCard JB
    ON JB.JobBookingID = BD.JobBookingID
WHERE BD.BookSize IS NOT NULL
  AND ISNULL(JB.IsDeletedTransaction, 0) = 0
GROUP BY BD.BookSize
ORDER BY COUNT(*) DESC, BD.BookSize;
`;

const IN_JOBS = 'IN (SELECT J.JobBookingID FROM #Jobs J)';
const JOBS_BOOK_DETAILS_CTES = bookDetailsCtes(`AND C.JobBookingID ${IN_JOBS}`);

/** Binding production and GPN per job, only for the jobs in #Jobs. */
const JOBS_BINDING_GPN_CTES = `
-- ============================================================
-- Binding Production Qty
-- ============================================================
BindingAgg AS (
    SELECT
        PE.JobBookingID,
        SUM(ISNULL(PE.ProductionQuantity, 0)) AS BindingQty
    FROM dbo.ProductionEntry PE
    WHERE PE.ProcessID IN (
        SELECT ProcessID
        FROM dbo.ProcessMaster
        WHERE ProcessName LIKE '%perfect%'
           OR ProcessName LIKE '%stitch%'
           OR ProcessName LIKE '%past%'
    )
      AND PE.JobBookingID ${IN_JOBS}
    GROUP BY PE.JobBookingID
),

-- ============================================================
-- GPN Qty (voucherid = -50)
-- ============================================================
GPNAgg AS (
    SELECT
        fgd.JobBookingID,
        SUM(
            CAST(ISNULL(fgd.ReceiptQuantity, 0) AS INT)
        ) AS GpnUnits
    FROM dbo.FinishGoodsTransactionMain fgm
    JOIN dbo.FinishGoodsTransactionDetail fgd
        ON fgd.FGTransactionID = fgm.FGtransactionID
    WHERE fgm.voucherid = -50
      AND ISNULL(fgm.IsDeletedTransaction, 0) = 0
      AND ISNULL(fgd.IsDeletedTransaction, 0) = 0
      AND fgd.JobBookingID ${IN_JOBS}
    GROUP BY fgd.JobBookingID
)`;

/**
 * Job card search for UI: the latest 1000 jobs that match the filters (NULL = filter not used).
 *
 * Works in steps, because totalling printing, binding, packing and dispatch for every job in the
 * ERP and filtering afterwards took KOL from 20 seconds to over 2 minutes:
 *   1. #Jobs = jobs matching the plain filters (job no, client, sales person, date);
 *   2. drop those that fail the book / GPN filters, only when such a filter is used;
 *   3. keep the latest 1000;
 *   4. total those jobs only, each total once into its own temp table. Joining the totals as CTEs
 *      made SQL Server work them out again and again when few jobs matched;
 *   5. return the rows.
 * The # tables are local temp tables: private to this call and gone when it ends.
 */
export const JobCardSearchQuery = `
SET NOCOUNT ON;

CREATE TABLE #Jobs (JobBookingID BIGINT NOT NULL PRIMARY KEY, JobBookingDate DATETIME NULL);

DECLARE @HasBookFilter BIT = CASE WHEN @MinPages IS NOT NULL OR @MaxPages IS NOT NULL
    OR ISNULL(@BookSize, '') <> '' OR @MinForms IS NOT NULL OR @MaxForms IS NOT NULL THEN 1 ELSE 0 END;

INSERT INTO #Jobs (JobBookingID, JobBookingDate)
SELECT JB.JobBookingID, JB.JobBookingDate
FROM dbo.JobBookingJobCard JB
LEFT JOIN dbo.JobOrderBooking JOB
    ON JB.OrderBookingID = JOB.OrderBookingID
LEFT JOIN dbo.LedgerMaster LM_CLIENT
    ON JOB.LedgerID = LM_CLIENT.LedgerID
WHERE ( @JobBookingNo IS NULL OR JB.JobBookingNo LIKE '%' + @JobBookingNo + '%' )
  AND ( @ClientName IS NULL OR @ClientName = ''
        OR ISNULL(JB.ClientName, LM_CLIENT.LedgerName) LIKE '%' + @ClientName + '%' )
  AND ( @SalesPersonID IS NULL OR JB.SalesEmployeeID = @SalesPersonID )
  AND ( @FromJobDate IS NULL OR JB.JobBookingDate >= @FromJobDate )
  AND ( @ToJobDate   IS NULL OR JB.JobBookingDate < DATEADD(DAY, 1, @ToJobDate) )
  AND ISNULL(JB.IsDeletedTransaction, 0) = 0
OPTION (RECOMPILE);

IF @HasBookFilter = 1
BEGIN
    WITH ${JOBS_BOOK_DETAILS_CTES}
    DELETE J
    FROM #Jobs J
    LEFT JOIN BookDetails BD
        ON BD.JobBookingID = J.JobBookingID
    WHERE NOT EXISTS (
        SELECT 1
        WHERE ( @MinPages IS NULL OR BD.NoOfPages >= @MinPages )
          AND ( @MaxPages IS NULL OR BD.NoOfPages <= @MaxPages )
          AND ( @BookSize IS NULL OR @BookSize = '' OR BD.BookSize = @BookSize )
          AND ( @MinForms IS NULL OR BD.NoOfForms >= @MinForms )
          AND ( @MaxForms IS NULL OR BD.NoOfForms <= @MaxForms )
    )
    OPTION (RECOMPILE);
END;

IF @GpnBelowPct IS NOT NULL
BEGIN
    WITH ${JOBS_BINDING_GPN_CTES}
    DELETE J
    FROM #Jobs J
    LEFT JOIN BindingAgg BA
        ON BA.JobBookingID = J.JobBookingID
    LEFT JOIN GPNAgg GPN
        ON GPN.JobBookingID = J.JobBookingID
    WHERE NOT ( ISNULL(BA.BindingQty, 0) > 0
                AND ISNULL(GPN.GpnUnits, 0) < BA.BindingQty * @GpnBelowPct / 100.0 )
    OPTION (RECOMPILE);
END;

WITH Ranked AS (
    SELECT ROW_NUMBER() OVER (ORDER BY JobBookingDate DESC, JobBookingID DESC) AS Rn
    FROM #Jobs
)
DELETE FROM Ranked WHERE Rn > 1000;

-- ============================================================
-- Supporting CTEs for PrintStatus & PrintEnd
-- ============================================================
WITH PrintingProcs AS (
    SELECT PM.ProcessID
    FROM dbo.ProcessMaster PM
    WHERE PM.ProcessName LIKE '%Printing%'
),

PrintingAgg AS (
    SELECT
        JSR.JobBookingJobCardContentsID,
        SUM(ISNULL(JSR.ScheduleQty, 0)) AS PrintPlanQty,
        ISNULL((
            SELECT SUM(ISNULL(PE.ProductionQuantity, 0))
            FROM dbo.ProductionEntry PE
            WHERE PE.JobBookingJobCardContentsID = JSR.JobBookingJobCardContentsID
              AND PE.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
        ), 0) AS PrintDoneQty,
        (
            SELECT MAX(JSS.PlannedEndTime)
            FROM dbo.JobScheduleRelease JSS
            WHERE JSS.JobBookingJobCardContentsID = JSR.JobBookingJobCardContentsID
              AND JSS.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
        ) AS LastPrintPlanEnd,
        (
            SELECT MAX(TRY_CONVERT(datetime, PE.ToTime))
            FROM dbo.ProductionEntry PE
            WHERE PE.JobBookingJobCardContentsID = JSR.JobBookingJobCardContentsID
              AND PE.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
        ) AS LastPrintActualEnd
    FROM dbo.JobScheduleRelease JSR
    WHERE JSR.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
      AND JSR.JobBookingJobCardContentsID IN (
            SELECT C.JobBookingJobCardContentsID
            FROM dbo.JobBookingJobCardContents C
            WHERE C.JobBookingID ${IN_JOBS}
      )
      AND ISNULL(JSR.IsDeletedTransaction, 0) = 0
      AND ISNULL(JSR.IsOnlineProcess, 0) = 0
    GROUP BY JSR.JobBookingJobCardContentsID
),

PrintingByJob AS (
    SELECT
        JEJC.JobBookingID,
        SUM(ISNULL(PA.PrintPlanQty, 0))  AS JobPrintPlanQty,
        SUM(ISNULL(PA.PrintDoneQty, 0))  AS JobPrintDoneQty,
        MAX(PA.LastPrintPlanEnd)          AS JobLastPrintPlanEnd,
        MAX(PA.LastPrintActualEnd)        AS JobLastPrintActualEnd,

        -- NEW: component-wise print %, e.g. "Text 90%, Book Cover 80%"
        STRING_AGG(
            CAST(JEJC.PlanContName AS NVARCHAR(MAX)) + ' ' +
            CASE
                WHEN ISNULL(PA.PrintPlanQty, 0) = 0 THEN '-'
                ELSE CAST(CAST(ROUND(100.0 * ISNULL(PA.PrintDoneQty, 0)
                                     / PA.PrintPlanQty, 0) AS INT) AS VARCHAR(10)) + '%'
            END,
            ', '
        ) WITHIN GROUP (ORDER BY JEJC.JobBookingJobCardContentsID) AS PrintByComponent
    FROM dbo.JobBookingJobCardContents JEJC
    LEFT JOIN PrintingAgg PA
           ON PA.JobBookingJobCardContentsID = JEJC.JobBookingJobCardContentsID
    WHERE JEJC.JobBookingID ${IN_JOBS}
    GROUP BY JEJC.JobBookingID
)
SELECT * INTO #Printing FROM PrintingByJob OPTION (RECOMPILE);

WITH ${JOBS_BINDING_GPN_CTES}
SELECT J.JobBookingID, BA.BindingQty, GPN.GpnUnits
INTO #BindingGpn
FROM #Jobs J
LEFT JOIN BindingAgg BA
    ON BA.JobBookingID = J.JobBookingID
LEFT JOIN GPNAgg GPN
    ON GPN.JobBookingID = J.JobBookingID
OPTION (RECOMPILE);

-- ============================================================
-- Dispatch / Delivered Qty (voucherid = -51, VoucherPrefix = 'DN')
-- ============================================================
WITH DispatchAgg AS (
    SELECT
        fgd.JobBookingID,
        SUM(
            ISNULL(fgd.innercarton, 0)
            * ISNULL(fgd.quantityperpack, 0)
        ) AS DispatchQty,
        MAX(fgd.CreatedDate)             AS LastDeliveryDate
    FROM dbo.FinishGoodsTransactionMain fgm
    JOIN dbo.FinishGoodsTransactionDetail fgd
        ON fgd.FGTransactionID = fgm.FGtransactionID
    WHERE fgm.voucherid = -51
      AND fgm.VoucherPrefix = 'DN'
      AND ISNULL(fgm.IsDeletedTransaction, 0) = 0
      AND ISNULL(fgd.IsDeletedTransaction, 0) = 0
      AND fgd.JobBookingID ${IN_JOBS}
    GROUP BY fgd.JobBookingID
)
SELECT * INTO #Dispatch FROM DispatchAgg OPTION (RECOMPILE);

-- ============================================================
-- Book details: pages, size (H x L mm) and forms of the main
-- text component = the component with the most pages
-- ============================================================
WITH ${JOBS_BOOK_DETAILS_CTES}
SELECT * INTO #Books FROM BookDetails OPTION (RECOMPILE);

-- ============================================================
-- Main Query
-- ============================================================
SELECT TOP 1000
    JOB.SalesOrderNo,
    JB.PONo,
    JB.PODate,
    JB.JobBookingNo,
    JB.JobBookingDate,
    CM.CategoryName,
    SM.SegmentName,

    ISNULL(JB.ClientName, LM_CLIENT.LedgerName)        AS ClientName,
    LM.LedgerName                                       AS SalesPersonName,
    JB.JobName,
    JJC_MAX.JobType,
    JB.OrderQuantity,

    -- GPN & Delivered Qty
    ISNULL(BG.GpnUnits, 0)                            AS GpnQty,
    ISNULL(DISP.DispatchQty, 0)                        AS DeliveredQty,

    -- Binding Production Qty
    ISNULL(BG.BindingQty, 0)                           AS BindingProdQty,

    -- GPN as % of Binding Production Qty (NULL when nothing produced)
    CASE
        WHEN ISNULL(BG.BindingQty, 0) = 0 THEN NULL
        ELSE CAST(ROUND(100.0 * ISNULL(BG.GpnUnits, 0) / BG.BindingQty, 1) AS DECIMAL(9,1))
    END                                                 AS GpnPct,

    -- Print Completion % (same as portal_order_processes Printing row)
    CASE
        WHEN ISNULL(PBJ.JobPrintPlanQty, 0) = 0 THEN NULL
        ELSE CAST(ROUND(100.0 * ISNULL(PBJ.JobPrintDoneQty, 0)
                        / NULLIF(PBJ.JobPrintPlanQty, 0), 1) AS DECIMAL(6,1))
    END                                                 AS [PrintCompletion%],

    -- NEW: Print Completion % per component
    PBJ.PrintByComponent                                AS [PrintCompletion_ComponentWise],

    -- Print Status
    CASE
        WHEN ISNULL(PBJ.JobPrintPlanQty, 0) = 0
         AND ISNULL(PBJ.JobPrintDoneQty, 0) = 0
            THEN 'Not Planned'
        WHEN (
                (   ISNULL(PBJ.JobPrintDoneQty, 0)
                    >= ISNULL(PBJ.JobPrintPlanQty, 0) * 0.55
                    AND ISNULL(PBJ.JobPrintPlanQty, 0) > 0
                )
             OR (   ISNULL(PBJ.JobPrintDoneQty, 0) > 0
                    AND ABS(ISNULL(PBJ.JobPrintPlanQty, 0)
                            - ISNULL(PBJ.JobPrintDoneQty, 0)) < 250
                )
             )
            THEN 'Complete'
        WHEN ISNULL(PBJ.JobPrintDoneQty, 0) = 0
         AND ISNULL(PBJ.JobPrintPlanQty, 0) > 0
            THEN 'Pending'
        ELSE 'Incomplete'
    END                                                 AS PrintStatus,

    CASE
        WHEN ISNULL(JB.IsCancel, 0) = 1                                         THEN 'Cancelled'
        WHEN ISNULL(JB.IsClose, 0) = 1                                          THEN 'Closed'
        WHEN ISNULL(DISP.DispatchQty, 0) >= 0.9 * ISNULL(JB.OrderQuantity, 0)
             AND ISNULL(JB.OrderQuantity, 0) > 0                                THEN 'Closed'
        ELSE 'Pending'
    END                                                                      AS [JC_Search_Status],

    CASE
        WHEN ISNULL(JB.IsCancel, 0) = 1
            THEN 'Cancelled'
        WHEN ISNULL(JB.IsClose, 0) = 1
            THEN 'Manually Closed'
        WHEN ISNULL(DISP.DispatchQty, 0) >= 0.9 * ISNULL(JB.OrderQuantity, 0)
             AND ISNULL(JB.OrderQuantity, 0) > 0
            THEN 'Delivered >= 90% of Order Qty'
        WHEN ISNULL(DISP.DispatchQty, 0) > 0
            THEN 'Partially Delivered ('
                 + CAST(ISNULL(DISP.DispatchQty, 0) AS VARCHAR(50))
                 + ' of '
                 + CAST(ISNULL(JB.OrderQuantity, 0) AS VARCHAR(50))
                 + ')'
        WHEN ISNULL(BG.GpnUnits, 0) > 0
            THEN 'Packed, Awaiting Dispatch'
        WHEN ISNULL(BG.BindingQty, 0) > 0
            THEN 'In Binding / Finishing'
        WHEN ISNULL(PBJ.JobPrintDoneQty, 0) > 0
            THEN 'Printing In Progress'
        WHEN ISNULL(PBJ.JobPrintPlanQty, 0) > 0
            THEN 'Planned, Not Yet Started'
        ELSE 'Not Planned'
    END                                                                      AS [JC_Search_StatusReason],

    -- Print End
    CASE
        WHEN ISNULL(PBJ.JobPrintDoneQty, 0)
             >= ISNULL(PBJ.JobPrintPlanQty, 0) * 0.5
          AND ISNULL(PBJ.JobPrintPlanQty, 0) > 0
            THEN PBJ.JobLastPrintActualEnd
        ELSE PBJ.JobLastPrintPlanEnd
    END                                                 AS PrintEnd,

    JB.IsCompletePacked,
    ISNULL(JB.IsClose, 0)                              AS IsClose,
    ISNULL(JB.IsCancel, 0)                             AS IsCancel,
    LM2.LedgerName                                      AS CoordinatorName,
    DISP.LastDeliveryDate                               AS DeliveryDate,
    JB.ProductCode,
    JB.RefProductMasterCode,

    -- Book details (NULL for jobs without a page count, e.g. cartons)
    BD.NoOfPages,
    BD.BookSize,
    BD.NoOfForms

FROM #Jobs JL

JOIN JobBookingJobCard JB
    ON JB.JobBookingID = JL.JobBookingID

LEFT JOIN JobOrderBooking JOB
    ON JB.OrderBookingID = JOB.OrderBookingID

LEFT JOIN CategoryMaster CM
    ON JB.CategoryID = CM.CategoryID

LEFT JOIN SegmentMaster SM
    ON CM.SegmentID = SM.SegmentID

LEFT JOIN LedgerMaster LM
    ON JB.SalesEmployeeID = LM.LedgerID

LEFT JOIN LedgerMaster LM_CLIENT
    ON JOB.LedgerID = LM_CLIENT.LedgerID

LEFT JOIN (
    SELECT
        JobBookingID,
        MAX(JobType)              AS JobType,
        MAX(CoordinatorLedgerID)  AS CoordinatorLedgerID
    FROM JobBookingJobCardContents
    WHERE JobBookingID ${IN_JOBS}
    GROUP BY JobBookingID
) JJC_MAX
    ON JB.JobBookingID = JJC_MAX.JobBookingID

LEFT JOIN LedgerMaster LM2
    ON JJC_MAX.CoordinatorLedgerID = LM2.LedgerID

LEFT JOIN #BindingGpn BG
    ON BG.JobBookingID = JB.JobBookingID

LEFT JOIN #Dispatch DISP
    ON DISP.JobBookingID = JB.JobBookingID

LEFT JOIN #Printing PBJ
    ON PBJ.JobBookingID = JB.JobBookingID

LEFT JOIN #Books BD
    ON BD.JobBookingID = JB.JobBookingID

ORDER BY JB.JobBookingDate DESC, JB.JobBookingID DESC
OPTION (RECOMPILE);

`;


/**
 * Job card main details, one row per component: the columns of dbo.ProductionWorkOrderPrint (@Ind = 1)
 * that the job card API uses, with the same joins and expressions.
 *
 * Why not the procedure: it drops and recreates a global temp table (##DynamicFieldData) on every
 * run, so two runs at the same time fail, including job cards being printed from the ERP itself.
 * This query has no shared table, so the detailed report can load many jobs safely.
 * If the vendor changes the procedure, compare the two again.
 */
export const JobCardMainDetailsQuery = `
SELECT
    A.JobBookingID, B.BookingID, A.JobBookingNo, B.JobCardContentNo, B.JobBookingJobCardContentsID,
    J.SalesOrderNo AS OrderBookingNo,
    REPLACE(CONVERT(NVARCHAR(20), A.JobBookingDate, 106), ' ', '-') AS BookingDate,
    REPLACE(CONVERT(NVARCHAR(20), A.DeliveryDate, 106), ' ', '-') AS DeliveryDate,
    CONCAT(A.OrderQuantity, ' ', A.EstimationUnit) AS OrderQuantity,
    JE.BookingNo,
    A.JobName, A.ProductCode, PM.ProductMasterCode,
    A.RefProductMasterCode, PM.RefProductMasterCode AS RefProductMasterCode1,
    L.LedgerName,
    CASE WHEN ISNULL(A.ConsigneeID, 0) > 0 THEN CM.LedgerName ELSE L.LedgerName END AS ConsigneeName,
    E.LedgerName AS JobCoordinatorName,
    EM.LedgerName AS SalesPersonName,
    C.CategoryName, PS.ProductHSNName,
    J.PONo, REPLACE(CONVERT(NVARCHAR(20), J.PODate, 106), ' ', '-') AS PODate,
    B.JobPriority, B.JobType, B.JobReference, B.PlanType,
    B.PlanContName AS ContentName, B.PlanContentType AS Orientation,
    JJC.JobPreplan AS JobCloseSize,
    ISNULL(JJC.JobProcessSize, '') AS JobProcessSize,
    JBF.PrintingStyle AS FormprintStyle,
    CASE WHEN ISNULL(JBF.PrintingStyle, '') <> '' THEN JBF.PrintingStyle ELSE B.PrintingStyle END AS PrintingStyle,
    B.MachineName, B.PlateQty, B.TotalUps,
    CASE WHEN JJC.ChkPaperByClient = 'false' THEN 'Self' ELSE 'Client' END AS PaperBy,
    B.ActualSheets, B.WastageSheets, B.MakeReadyWastageSheet, SH.TotalSheets,
    ISNULL(B.ImpressionsToBeCharged, B.PrintingImpressions) AS ImpressionsToBeCharged,
    B.CutSize, ((B.CutL * B.CutW) + (ISNULL(B.CutLH, 0) * ISNULL(B.CutHL, 0))) AS Cuts,

    CASE WHEN ISNULL(JJC.PlanFColor, 0) > 0 THEN CAST(ISNULL(JJC.PlanFColor, 0) AS NVARCHAR(50)) + ' F-' + ISNULL(CS.Front, '') ELSE '' END AS FrontColor,
    CASE WHEN ISNULL(JJC.PlanBColor, 0) > 0 THEN CAST(ISNULL(JJC.PlanBColor, 0) AS NVARCHAR(50)) + ' B-' + ISNULL(CS.Back, '') ELSE '' END AS BackColor,
    CASE WHEN ISNULL(JJC.PlanSpeFColor, 0) > 0 THEN CAST(ISNULL(JJC.PlanSpeFColor, 0) AS NVARCHAR(50)) + ' SF-'
         + ISNULL(dbo.ColorStringFullName(B.JobBookingJobCardContentsID, 'Sp. Front', @CompanyID), '') ELSE '' END AS SpecialFrontColor,
    CASE WHEN ISNULL(JJC.PlanSpeBColor, 0) > 0 THEN CAST(ISNULL(JJC.PlanSpeBColor, 0) AS NVARCHAR(50)) + ' SB-'
         + ISNULL(dbo.ColorStringFullName(B.JobBookingJobCardContentsID, 'Sp. Back', @CompanyID), '') ELSE '' END AS SpecialBackColor,
    CS.Front AS FrontColorName, CS.Back AS BackColorName,

    IM.ItemCode AS PaperCode,
    CASE WHEN ISNULL(B.PlanType, 'Sheet Planning') = 'Sheet Planning'
         THEN JJC.ItemPlanQuality + ', ' + CAST(JJC.ItemPlanGSM AS NVARCHAR(50)) + ' GSM, ' + JJC.ItemPlanFinish + ', ' + JJC.ItemPlanMiLL + ' ,'
              + CAST(ISNULL(IM.SizeW, 0) AS NVARCHAR(50)) + 'x' + CAST(ISNULL(IM.SizeL, 0) AS NVARCHAR(50))
         ELSE IM.Quality + ', ' + CAST(IM.GSM AS NVARCHAR(50)) + ' GSM, ' + ISNULL(IM.Finish, '') + ', ' + ISNULL(IM.Mill, '') + ' ,'
              + CAST(ISNULL(IM.SizeW, 0) AS NVARCHAR(50)) END AS Paper,
    CASE WHEN ISNULL(B.PlanType, 'Sheet Planning') = 'Sheet Planning'
         THEN CAST(IM.SizeW AS NVARCHAR(50)) + 'x' + CAST(IM.SizeL AS NVARCHAR(50))
         ELSE CAST(IM.SizeW AS NVARCHAR(50)) END AS PaperSizeinMM,
    -- sheet weight (3 decimals) x sheets
    CASE WHEN B.PlanType <> 'Flexo Planning' AND B.PlanType <> 'Roto Gravure Planning' THEN
        CASE WHEN CHARINDEX('x', B.CutSize) > 0 THEN
            ROUND((ROUND(CAST(LEFT(B.CutSize, CHARINDEX('x', B.CutSize) - 1) AS FLOAT), 2)
                 * ROUND(CAST(RIGHT(B.CutSize, LEN(B.CutSize) - CHARINDEX('x', B.CutSize)) AS FLOAT), 2) * IM.GSM) / 1000000000, 3)
            * SH.TotalSheets
        ELSE 0 END
    END AS TotalRequiredWt,

    CASE WHEN ISNULL(JJC.PlanOnlineCoating, 'null') = 'null' THEN '' ELSE ISNULL(JJC.PlanOnlineCoating, '') END AS OnlineCoating,
    CASE WHEN B.PrintingStyle = 'FB-Perfection' OR B.PrintingStyle = 'Work & Tumble'
         THEN CONVERT(NVARCHAR(20), G.Gripper / 2) + ' X 2 - Both Side'
         ELSE CONVERT(NVARCHAR(20), G.Gripper) + '- Single Side' END AS GRIPPERREMARK,
    B.JobDetailsRemark AS Remark, A.Remark AS JobCardRemark,
    CASE WHEN ISNULL(B.SpecialInstructions, 'undefined') = 'undefined' THEN '' ELSE B.SpecialInstructions END AS SpecialInstructions,
    CASE WHEN ISNULL(JOB.ProductRemark, 'undefined') IN ('undefined', '-', '') THEN '' ELSE JOB.ProductRemark END AS JobBookingRemark,
    UM.UserName, GETDATE() AS PrintedDate,
    REPLACE(CONVERT(VARCHAR(11), B.ModifiedDate, 106), ' ', '-') + ' ' + FORMAT(B.ModifiedDate, 'hh:mm:ss tt') AS LastModifiedDate
FROM dbo.JobBookingJobCard A
INNER JOIN dbo.JobBookingJobCardContents B
    ON B.JobBookingID = A.JobBookingID AND B.CompanyID = A.CompanyID AND B.IsDeletedTransaction = 0
INNER JOIN dbo.JobBookingJobCardContentsSpecification JJC
    ON JJC.JobBookingJobCardContentsID = B.JobBookingJobCardContentsID AND JJC.CompanyID = B.CompanyID
INNER JOIN dbo.JobOrderBooking J
    ON J.OrderBookingID = A.OrderBookingID AND J.CompanyID = A.CompanyID AND ISNULL(J.IsDeletedTransaction, 0) = 0
INNER JOIN dbo.JobOrderBookingDetails JOB
    ON JOB.OrderBookingID = J.OrderBookingID AND JOB.OrderBookingDetailsID = A.OrderBookingDetailsID
   AND JOB.CompanyID = J.CompanyID AND ISNULL(JOB.IsDeletedTransaction, 0) = 0
INNER JOIN dbo.ProductHSNMaster PS ON PS.ProductHSNID = JOB.ProductHSNID
INNER JOIN dbo.LedgerMaster L ON L.LedgerID = J.LedgerID AND L.CompanyID = J.CompanyID
INNER JOIN dbo.CategoryMaster C ON C.CategoryID = A.CategoryID AND C.CompanyID = A.CompanyID
INNER JOIN dbo.LedgerMaster E ON E.LedgerID = B.CoordinatorLedgerID AND E.CompanyID = B.CompanyID
LEFT JOIN dbo.MachineMaster MM
    ON MM.MachineId = B.MachineID AND MM.CompanyID = B.CompanyID AND ISNULL(MM.IsDeletedTransaction, 0) = 0
LEFT JOIN dbo.ProductMaster PM
    ON PM.ProductMasterID = B.ProductMasterID AND PM.CompanyID = B.CompanyID AND ISNULL(PM.IsDeletedTransaction, 0) = 0
LEFT JOIN dbo.JobBooking JE ON JE.BookingID = A.BookingID AND JE.CompanyID = A.CompanyID
LEFT JOIN dbo.LedgerMaster CM ON CM.LedgerID = ISNULL(A.ConsigneeID, 0) AND CM.CompanyID = A.CompanyID
LEFT JOIN dbo.LedgerMaster EM ON EM.LedgerID = ISNULL(A.SalesEmployeeID, 0) AND EM.CompanyID = A.CompanyID
LEFT JOIN dbo.UserMaster UM ON UM.UserID = A.CreatedBy AND UM.CompanyID = A.CompanyID
CROSS APPLY (SELECT ISNULL(B.ActualSheets, 0) + ISNULL(B.WastageSheets, 0) + ISNULL(B.MakeReadyWastageSheet, 0) AS TotalSheets) SH
CROSS APPLY (SELECT CASE WHEN ISNULL(B.Gripper, 0) = 0 THEN ISNULL(MM.Gripper, 0) ELSE ISNULL(B.Gripper, 0) END AS Gripper) G
CROSS APPLY (SELECT dbo.ColorStringFullName(B.JobBookingJobCardContentsID, 'Front', @CompanyID) AS Front,
                    dbo.ColorStringFullName(B.JobBookingJobCardContentsID, 'Back', @CompanyID) AS Back) CS
OUTER APPLY (
    SELECT STRING_AGG(CONCAT(
               CASE WHEN F.FormPlanType = 'Front & Back' THEN 'FB'
                    WHEN F.FormPlanType = 'Work & Turn' THEN 'W/T'
                    WHEN F.FormPlanType = 'Work & Tumble' THEN 'W/TM'
                    WHEN F.FormPlanType = 'Single Side' THEN 'Sin'
                    WHEN ISNULL(F.FormPlanType, '') = '' THEN
                         CASE FC.PrintingStyle WHEN 'Front & Back' THEN 'FB' WHEN 'Work & Turn' THEN 'W/T'
                                               WHEN 'Work & Tumble' THEN 'W/TM' ELSE FC.PrintingStyle END
                    ELSE F.FormPlanType END, ' - ', F.Forms), ', ') AS PrintingStyle
    FROM dbo.JobBookingJobCardContentBookForms F
    INNER JOIN dbo.JobBookingJobCardContents FC ON FC.JobBookingJobCardContentsID = F.JobBookingJobCardContentsID
    WHERE F.JobBookingJobCardContentsID = B.JobBookingJobCardContentsID
) JBF
OUTER APPLY (
    SELECT I.ItemCode,
           MAX(CASE WHEN D.FieldName = 'Quality'    THEN NULLIF(D.FieldValue, '') END) AS Quality,
           MAX(CASE WHEN D.FieldName = 'GSM'        THEN NULLIF(D.FieldValue, '') END) AS GSM,
           MAX(CASE WHEN D.FieldName = 'Manufecturer' THEN NULLIF(D.FieldValue, '') END) AS Mill,
           MAX(CASE WHEN D.FieldName = 'Finish'     THEN NULLIF(D.FieldValue, '') END) AS Finish,
           MAX(CASE WHEN D.FieldName = 'SizeW'      THEN NULLIF(D.FieldValue, '') END) AS SizeW,
           MAX(CASE WHEN D.FieldName = 'SizeL'      THEN NULLIF(D.FieldValue, '') END) AS SizeL
    FROM dbo.ItemMaster I
    INNER JOIN dbo.ItemMasterDetails D ON D.ItemID = I.ItemID AND D.CompanyID = I.CompanyID
    WHERE I.ItemID = B.PaperID AND I.CompanyID = B.CompanyID AND ISNULL(I.IsDeletedTransaction, 0) <> 1
    GROUP BY I.ItemCode
) IM
WHERE A.JobBookingNo = @JobNumber
  AND A.CompanyID = @CompanyID
  AND ISNULL(A.IsDeletedTransaction, 0) = 0
ORDER BY B.SequenceNo, B.JobBookingJobCardContentsID;
`;

/** Sales person filter: LedgerName, LedgerID for Designation = 'Sales Executive' */
export const SalesPersonsFilterQuery = `
SELECT LedgerName, LedgerID
FROM LedgerMaster
WHERE Designation = 'Sales Executive'
ORDER BY LedgerName
`;

/** Client name filter: distinct ClientName from JobBookingJobCard */
export const ClientNamesFilterQuery = `
SELECT DISTINCT 
    j.LedgerID,
    lm.LedgerName as LedgerName
FROM JobBookingJobCard j
LEFT JOIN LedgerMaster lm 
    ON j.LedgerID = lm.LedgerID
ORDER BY lm.LedgerName;
`;

/** Delivery breakdown rows (Dispatch Note level) for a job. */
export const DeliveryBreakdownQuery = `
SELECT
    fgm.VoucherNo,
    SUM(ISNULL(fgd.innercarton, 0) * ISNULL(fgd.quantityperpack, 0)) AS DispatchQty,
    MAX(fgd.CreatedDate) AS deliverydate
FROM dbo.FinishGoodsTransactionMain fgm
JOIN dbo.FinishGoodsTransactionDetail fgd
    ON fgd.FGTransactionID = fgm.FGtransactionID
WHERE fgm.voucherid = -51
  AND fgm.VoucherPrefix = 'DN'
  AND ISNULL(fgm.IsDeletedTransaction, 0) = 0
  AND ISNULL(fgd.IsDeletedTransaction, 0) = 0
  AND fgd.jobbookingid = @JobBookingID
GROUP BY fgd.JobBookingID, fgm.VoucherNo
ORDER BY MAX(fgd.CreatedDate), fgm.VoucherNo;
`;

/**
 * Gang Jobs: every member of the gang(s) a job is in, the primary first. Param: @JobBookingID.
 *
 * JobBookingJobCardGang stores only the secondary jobs; the primary is just named on their rows.
 * So the members come from JobBookingJobcardGangView, which the ERP's own gang print uses: it adds
 * the primary and leaves out deleted gangs. The view repeats the primary when its secondaries have
 * different sheets or clients, hence the GROUP BY.
 * Works from the card of the primary or of a secondary. A job can be in more than one gang.
 */
export const GangJobsQuery = `
SELECT
  GV.GangWorkOrderNo,
  GV.GangJobType,
  GV.JobBookingNo,
  GV.OrderQuantity,
  MAX(GV.GangUps) AS GangUps,
  GV.JobCardContentNo
FROM dbo.JobBookingJobcardGangView GV
WHERE GV.GangWorkOrderNo IN (
  SELECT G.GangWorkOrderNo
  FROM dbo.JobBookingJobCardGang G
  WHERE ISNULL(G.IsDeletedTransaction, 0) = 0
    AND ( G.PrimaryJobBookingID = @JobBookingID OR G.JobBookingID = @JobBookingID )
)
GROUP BY GV.GangWorkOrderNo, GV.GangJobType, GV.JobBookingNo, GV.OrderQuantity,
         GV.JobCardContentNo, GV.JobBookingJobCardContentsID
ORDER BY GV.GangWorkOrderNo, GV.GangJobType, GV.JobBookingJobCardContentsID;
`;

/**
 * Gang Job Paper Details (supplementary section).
 *
 * Returns rows ONLY when the job is part of a gang (as primary).
 * Parameters: @JobBookingID, @CompanyID
 */
export const GangJobPaperDetailsQuery = `
/* ============================================================
   Gang Job Paper Details — supplementary section
   ============================================================ */

;WITH MyGang AS
(
    SELECT
        GV.GangWorkOrderNo,
        GV.GangJobType,
        GV.JobBookingID
    FROM dbo.JobBookingJobcardGangView GV
    WHERE GV.JobBookingID = @JobBookingID
),

/* Find the primary's content row for this gang */
GangPrimary AS
(
    SELECT
        GVP.JobBookingJobCardContentsID,
        GVP.JobBookingID,
        GVP.GangWorkOrderNo,
        GVP.GangWorkOrderID
    FROM MyGang MG
    JOIN dbo.JobBookingJobcardGangView GVP
      ON GVP.GangWorkOrderNo = MG.GangWorkOrderNo
     AND GVP.GangJobType = 'Primary'
),

/* All members of this gang */
GangAllMembers AS
(
    SELECT GV.JobBookingJobCardContentsID, GV.JobBookingNo, GV.GangJobType
    FROM MyGang MG
    JOIN dbo.JobBookingJobcardGangView GV
      ON GV.GangWorkOrderNo = MG.GangWorkOrderNo
),

/* Primary's MakeReadyWastageSheet (taken once) */
PrimaryMakeReady AS
(
    SELECT
        GP.GangWorkOrderNo,
        ISNULL(JC.MakeReadyWastageSheet, 0) AS MakeReadySheets
    FROM GangPrimary GP
    JOIN dbo.JobBookingJobCardContents JC
      ON JC.JobBookingJobCardContentsID = GP.JobBookingJobCardContentsID
     AND ISNULL(JC.IsDeletedTransaction, 0) = 0
),

/* Sum of ALL members' WastageSheets */
AllWastage AS
(
    SELECT
        SUM(ISNULL(JC.WastageSheets, 0)) AS TotalWastageSheets
    FROM GangAllMembers GAM
    JOIN dbo.JobBookingJobCardContents JC
      ON JC.JobBookingJobCardContentsID = GAM.JobBookingJobCardContentsID
     AND ISNULL(JC.IsDeletedTransaction, 0) = 0
),

/* RequiredSheets from gang table */
GangSheets AS
(
    SELECT
        MAX(GT.TotalRequiredCutSheets) AS RequiredSheets
    FROM GangPrimary GP
    JOIN dbo.JobBookingJobCardGang GT
      ON GT.GangWorkOrderID = GP.GangWorkOrderID
     AND ISNULL(GT.IsDeletedTransaction, 0) = 0
),

/* Combined total sheets */
GangTotalSheets AS
(
    SELECT
        GS.RequiredSheets
        + PMR.MakeReadySheets
        + AW.TotalWastageSheets AS TotalSheets
    FROM GangSheets GS
    CROSS JOIN PrimaryMakeReady PMR
    CROSS JOIN AllWastage AW
),

/* Gang member list for display */
GangJobList AS
(
    SELECT
        STRING_AGG(GAM.JobBookingNo + ' (' + GAM.GangJobType + ')', ', ')
            WITHIN GROUP (ORDER BY CASE GAM.GangJobType WHEN 'Primary' THEN 0 ELSE 1 END)
        AS GangJobsDescription
    FROM GangAllMembers GAM
)

SELECT
    IM.ItemCode                                                            AS [Item Code],
    CONCAT(NULLIF(IM.ItemName,''), '-', NULLIF(IM.ManufecturerItemCode,'')) AS [Item Name],
    ISNULL(IM.ItemSize, IM.SizeW)                                          AS [Paper Size],
    GTS.TotalSheets                                                        AS [Total Sheets],
    JC.CutSize                                                             AS [Cut Size],
    (ISNULL(JC.CutL,0) * ISNULL(JC.CutW,0)
     + ISNULL(JC.CutLH,0) * ISNULL(JC.CutHL,0))                          AS [Cuts],
    CASE
        WHEN (ISNULL(JC.CutL,0) * ISNULL(JC.CutW,0)
              + ISNULL(JC.CutLH,0) * ISNULL(JC.CutHL,0)) > 0
        THEN GTS.TotalSheets
             / (ISNULL(JC.CutL,0) * ISNULL(JC.CutW,0)
                + ISNULL(JC.CutLH,0) * ISNULL(JC.CutHL,0))
        ELSE 0
    END                                                                    AS [Final Qty],
    /* Item Weight: FullSheets × PaperSizeW × PaperSizeL × GSM / 10^9
       For sheets: PaperSizeW and PaperSizeL from ItemMasterDetails
       For reels: PaperSizeW from ItemMasterDetails, length from CutSize */
    CASE
        WHEN (ISNULL(JC.CutL,0) * ISNULL(JC.CutW,0)
              + ISNULL(JC.CutLH,0) * ISNULL(JC.CutHL,0)) > 0
             AND CHARINDEX('x', JC.CutSize) > 0
        THEN
            ROUND(
                /* FullSheets = TotalSheets / TotalCuts */
                (CAST(GTS.TotalSheets AS float)
                 / (ISNULL(JC.CutL,0) * ISNULL(JC.CutW,0)
                    + ISNULL(JC.CutLH,0) * ISNULL(JC.CutHL,0)))
                * ISNULL(IMD_SW.PaperSizeW, 0)
                * CASE
                    WHEN ISNULL(JC.PlanType, 'Sheet Planning') = 'Sheet Planning'
                        THEN ISNULL(IMD_SL.PaperSizeL, 0)
                    ELSE CAST(RIGHT(JC.CutSize, LEN(JC.CutSize) - CHARINDEX('x', JC.CutSize)) AS float)
                  END
                * ISNULL(IMD_GSM.GSMValue, 0)
                / 1000000000.0
            , 3)
        ELSE 0
    END                                                                    AS [Item Weight],
    GJL.GangJobsDescription                                                AS [Gang Jobs]

FROM GangPrimary GP

/* Primary's content row for paper details */
JOIN dbo.JobBookingJobCardContents JC
  ON JC.JobBookingJobCardContentsID = GP.JobBookingJobCardContentsID
 AND ISNULL(JC.IsDeletedTransaction, 0) = 0

/* Paper items from MR (on primary) */
JOIN dbo.JobBookingJobCardProcessMaterialRequirement JM
  ON JM.JobBookingJobCardContentsID = JC.JobBookingJobCardContentsID
 AND JM.CompanyID = JC.CompanyID
 AND ISNULL(JM.IsDeletedTransaction, 0) = 0

JOIN dbo.ItemMaster IM
  ON IM.ItemID = JM.ItemID
 AND IM.CompanyID = JC.CompanyID

JOIN dbo.ItemGroupMaster IGM
  ON IGM.ItemGroupID = IM.ItemGroupID
 AND IGM.CompanyID = IM.CompanyID
 AND IGM.ItemGroupNameID IN (-1, -2, -14)

CROSS JOIN GangTotalSheets GTS
CROSS JOIN GangJobList GJL

/* GSM, SizeW, SizeL from ItemMasterDetails for the planning paper */
LEFT JOIN (
    SELECT IMD.ItemID, CAST(IMD.FieldValue AS float) AS GSMValue
    FROM dbo.ItemMasterDetails IMD
    WHERE IMD.FieldName = 'GSM'
      AND ISNULL(IMD.FieldValue, '') <> ''
) IMD_GSM ON IMD_GSM.ItemID = JC.PaperID

LEFT JOIN (
    SELECT IMD.ItemID, CAST(IMD.FieldValue AS float) AS PaperSizeW
    FROM dbo.ItemMasterDetails IMD
    WHERE IMD.FieldName = 'SizeW'
      AND ISNULL(IMD.FieldValue, '') <> ''
) IMD_SW ON IMD_SW.ItemID = JC.PaperID

LEFT JOIN (
    SELECT IMD.ItemID, CAST(IMD.FieldValue AS float) AS PaperSizeL
    FROM dbo.ItemMasterDetails IMD
    WHERE IMD.FieldName = 'SizeL'
      AND ISNULL(IMD.FieldValue, '') <> ''
) IMD_SL ON IMD_SL.ItemID = JC.PaperID

GROUP BY IM.ItemCode, IM.ItemName, IM.ManufecturerItemCode, IM.ItemSize, IM.SizeW,
         JC.CutSize, JC.CutL, JC.CutW, JC.CutLH, JC.CutHL,
         JM.SequenceNo, GTS.TotalSheets, IMD_GSM.GSMValue, JC.PaperID,
         GJL.GangJobsDescription, IMD_SW.PaperSizeW, IMD_SL.PaperSizeL,
         JC.PlanType
ORDER BY JM.SequenceNo;
`;

/**
 * Job production summary for a single job (commercial / book).
 * Params: @CompanyID, @JobBookingNo
 *
 * Text component matched via PlanContName LIKE '%Col Pgs%'; Cover via '%Cover%'.
 * Text/Cover print completion %: if calculated value is > 80%, display as 100%.
 * Prepress dates come from dbo.GetArtworkApprovalDatesByPWONO (@PWONO = JobBookingNo).
 */
export const JobProductionSummaryQuery = `
WITH Components AS (
    SELECT
        JC.JobBookingJobCardContentsID,
        JC.PlanContName,
        JC.JobCloseSize,
        CASE
            WHEN JC.PlanContName LIKE '%Col Pgs%' THEN 'Text'
            WHEN JC.PlanContName LIKE '%Cover%'  THEN 'Cover'
        END AS CompType
    FROM dbo.JobBookingJobCardContents JC
    INNER JOIN dbo.JobBookingJobCard JB
        ON JB.JobBookingID = JC.JobBookingID
       AND JB.CompanyID = JC.CompanyID
    WHERE JB.CompanyID = @CompanyID
      AND JB.JobBookingNo = @JobBookingNo
      AND ISNULL(JC.IsDeletedTransaction, 0) = 0
      AND (
            JC.PlanContName LIKE '%Col Pgs%'
         OR JC.PlanContName LIKE '%Cover%'
      )
),
PrintingProcs AS (
    SELECT PM.ProcessID
    FROM dbo.ProcessMaster PM
    WHERE PM.ProcessName LIKE '%Printing%'
),
CompPrintRaw AS (
    SELECT
        C.CompType,
        C.JobBookingJobCardContentsID,
        ISNULL((
            SELECT SUM(ISNULL(JSR.ScheduleQty, 0))
            FROM dbo.JobScheduleRelease JSR
            WHERE JSR.JobBookingJobCardContentsID = C.JobBookingJobCardContentsID
              AND JSR.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
              AND ISNULL(JSR.IsDeletedTransaction, 0) = 0
              AND ISNULL(JSR.IsOnlineProcess, 0) = 0
        ), 0) AS PrintPlanQty,
        ISNULL((
            SELECT SUM(ISNULL(PE.ProductionQuantity, 0))
            FROM dbo.ProductionEntry PE
            WHERE PE.JobBookingJobCardContentsID = C.JobBookingJobCardContentsID
              AND PE.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
        ), 0) AS PrintDoneQty,
        (
            SELECT MAX(TRY_CONVERT(datetime, PE.ToTime))
            FROM dbo.ProductionEntry PE
            WHERE PE.JobBookingJobCardContentsID = C.JobBookingJobCardContentsID
              AND PE.ProcessID IN (SELECT ProcessID FROM PrintingProcs)
        ) AS LastPrintActualEnd
    FROM Components C
),
CompPrint AS (
    SELECT
        CompType,
        SUM(PrintPlanQty)     AS PrintPlanQty,
        SUM(PrintDoneQty)     AS PrintDoneQty,
        MAX(LastPrintActualEnd) AS LastPrintActualEnd
    FROM CompPrintRaw
    GROUP BY CompType
),
BindingEnd AS (
    SELECT MAX(TRY_CONVERT(datetime, PE.ToTime)) AS BindingEndDate
    FROM dbo.ProductionEntry PE
    INNER JOIN dbo.ProcessMaster PM ON PM.ProcessID = PE.ProcessID
    INNER JOIN dbo.JobBookingJobCard JB ON JB.JobBookingID = PE.JobBookingID
    WHERE JB.CompanyID = @CompanyID
      AND JB.JobBookingNo = @JobBookingNo
      AND (
            PM.ProcessName LIKE '%perfect%'
         OR PM.ProcessName LIKE '%stitch%'
         OR PM.ProcessName LIKE '%past%'
      )
),
LastGPN AS (
    SELECT MAX(fgd.CreatedDate) AS LastGpnDate
    FROM dbo.FinishGoodsTransactionMain fgm
    JOIN dbo.FinishGoodsTransactionDetail fgd ON fgd.FGTransactionID = fgm.FGtransactionID
    JOIN dbo.JobBookingJobCard JB ON JB.JobBookingID = fgd.JobBookingID
    WHERE JB.CompanyID = @CompanyID
      AND JB.JobBookingNo = @JobBookingNo
      AND fgm.voucherid = -50
      AND ISNULL(fgm.IsDeletedTransaction, 0) = 0
      AND ISNULL(fgd.IsDeletedTransaction, 0) = 0
)
SELECT
    JB.JobBookingNo,
    JB.OrderQuantity                                                    AS TotalOrderQty,
    (
        SELECT TOP 1 F.Pages
        FROM dbo.JobBookingJOBCardFormWiseDetails F
        WHERE F.JobBookingID = JB.JobBookingID
          AND F.CompanyID = JB.CompanyID
          AND F.PlanContName LIKE '%Col Pgs%'
        ORDER BY F.JobCardFormNo
    )                                                                   AS TextPages,
    (
        SELECT TOP 1
            CASE
                WHEN ISNULL(JP.RateFactor, '') = ''
                    THEN PM.ProcessName
                ELSE PM.ProcessName + ' - (' + JP.RateFactor + ')'
            END
        FROM dbo.JobBookingJobCardProcess JP
        INNER JOIN dbo.ProcessMaster PM
            ON PM.ProcessID = JP.ProcessID
           AND PM.CompanyID = JP.CompanyID
        WHERE JP.JobBookingID = JB.JobBookingID
          AND JP.CompanyID = JB.CompanyID
          AND ISNULL(JP.IsDeletedTransaction, 0) = 0
          AND (
                PM.ProcessName LIKE '%perfect%'
             OR PM.ProcessName LIKE '%stitch%'
             OR PM.ProcessName LIKE '%past%'
          )
        ORDER BY JP.SequenceNo
    )                                                                   AS BindingStyle,
    TP.PrintPlanQty                                                     AS TextPrintPlanQty,
    TP.PrintDoneQty                                                     AS TextPrintDoneQty,
    CASE
        WHEN ISNULL(TP.PrintPlanQty, 0) > 0
         AND (100.0 * ISNULL(TP.PrintDoneQty, 0) / TP.PrintPlanQty) > 80
            THEN 100
        WHEN ISNULL(TP.PrintPlanQty, 0) > 0
            THEN ROUND(100.0 * ISNULL(TP.PrintDoneQty, 0) / TP.PrintPlanQty, 1)
        ELSE NULL
    END                                                                 AS TextPrintCompletionPct,
    CASE
        WHEN ISNULL(TP.PrintPlanQty, 0) > 0
         AND ISNULL(TP.PrintDoneQty, 0) >= TP.PrintPlanQty * 0.5
            THEN TP.LastPrintActualEnd
        ELSE NULL
    END                                                                 AS TextPrintingEndDate,
    CP.PrintPlanQty                                                     AS CoverPrintPlanQty,
    CP.PrintDoneQty                                                     AS CoverPrintDoneQty,
    CASE
        WHEN ISNULL(CP.PrintPlanQty, 0) > 0
         AND (100.0 * ISNULL(CP.PrintDoneQty, 0) / CP.PrintPlanQty) > 80
            THEN 100
        WHEN ISNULL(CP.PrintPlanQty, 0) > 0
            THEN ROUND(100.0 * ISNULL(CP.PrintDoneQty, 0) / CP.PrintPlanQty, 1)
        ELSE NULL
    END                                                                 AS CoverPrintCompletionPct,
    CASE
        WHEN ISNULL(CP.PrintPlanQty, 0) > 0
         AND ISNULL(CP.PrintDoneQty, 0) >= CP.PrintPlanQty * 0.5
            THEN CP.LastPrintActualEnd
        ELSE NULL
    END                                                                 AS CoverPrintingEndDate,
    BE.BindingEndDate,
    LG.LastGpnDate
FROM dbo.JobBookingJobCard JB
LEFT JOIN CompPrint TP ON TP.CompType = 'Text'
LEFT JOIN CompPrint CP ON CP.CompType = 'Cover'
CROSS JOIN BindingEnd BE
CROSS JOIN LastGPN LG
WHERE JB.CompanyID = @CompanyID
  AND JB.JobBookingNo = @JobBookingNo
  AND ISNULL(JB.IsDeletedTransaction, 0) = 0;
`;

/** Text/Cover paper quality and GSM for a job. Params: @CompanyID, @JobBookingNo */
export const JobComponentPaperQuery = `
SELECT
    CASE
        WHEN JC.PlanContName LIKE '%Col Pgs%' THEN 'Text'
        WHEN JC.PlanContName LIKE '%Cover%'  THEN 'Cover'
    END AS CompType,
    CONCAT(Nullif(IM.ItemName, ''), '-', Nullif(IM.ManufecturerItemCode, '')) AS PaperQuality,
    GSM.GSMValue AS PaperGSM
FROM dbo.JobBookingJobCardContents JC
INNER JOIN dbo.JobBookingJobCard JB
    ON JB.JobBookingID = JC.JobBookingID
   AND JB.CompanyID = JC.CompanyID
LEFT JOIN dbo.ItemMaster IM
    ON IM.ItemID = JC.PaperID
   AND IM.CompanyID = JC.CompanyID
LEFT JOIN (
    SELECT IMD.ItemID, CAST(IMD.FieldValue AS float) AS GSMValue
    FROM dbo.ItemMasterDetails IMD
    WHERE IMD.FieldName = 'GSM'
      AND ISNULL(IMD.FieldValue, '') <> ''
) GSM ON GSM.ItemID = JC.PaperID
WHERE JB.CompanyID = @CompanyID
  AND JB.JobBookingNo = @JobBookingNo
  AND ISNULL(JC.IsDeletedTransaction, 0) = 0
  AND (
        JC.PlanContName LIKE '%Col Pgs%'
     OR JC.PlanContName LIKE '%Cover%'
  );
`;

/** Batch details for packaging job card PDF. Params: @CompanyID, @JobBookingID */
export const JobBookingBatchDetailsQuery = `
SELECT
  JBATCH.Quantity,
  JBATCH.BatchNo,
  JBATCH.MfgDate,
  JBATCH.ExpDate
FROM dbo.JobBookingJobCardBatch JBATCH
WHERE JBATCH.JobBookingID = @JobBookingID
  AND JBATCH.CompanyID = @CompanyID
ORDER BY JBATCH.JobBookingJobCardBatchID
`;

/*
================================================================================
  Stock search (buffer) - find sheets when Size L is left blank
================================================================================
  GetItemDetailsWithBufferTotal_Manu returns only reels when @SizeL is NULL: the
  sheet filter becomes "SizeL BETWEEN NULL AND NULL", which no sheet can pass.
  E.g. Maplitho / 80 GSM / deckle 508 gave 0 rows although P01124 (508 x 762)
  had 48,000 sheets.

  GetItemDetailsWithBufferTotal_Manu_v5 is the same procedure with one change:
  with @SizeL NULL, a sheet matches when either of its sides is within the
  deckle tolerance, whatever the other side is. When @SizeL is given, results
  are the same as before. Same parameters and result columns. The original is
  left as is (_v2/_v3 are old experiments, _v4 belongs to the PO tool).

  Run on BOTH databases (safe to run again):
      USE IndusEnterprise;   -- Kolkata
      USE IndusEnterprise2;  -- Ahmedabad
================================================================================
*/
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

CREATE OR ALTER PROCEDURE [dbo].[GetItemDetailsWithBufferTotal_Manu_v5]
    @Quality   NVARCHAR(255),
    @GSM       INT,
    @SizeW     FLOAT,
    @SizeL     FLOAT,
    @CompanyID INT,
    @LedgerID  BIGINT = NULL
AS
BEGIN
    SET NOCOUNT ON;

    /* ═══════════════════════════════════════════════════════
       STEP 1: TOLERANCES
       ═══════════════════════════════════════════════════════ */
    DECLARE @GSMTolMinus   FLOAT,
            @GSMTolPlus    FLOAT,
            @SizeTolMinus  FLOAT,
            @SizeTolPlus   FLOAT,
            @IgnoreSize    BIT;

    SELECT TOP 1
            @GSMTolMinus  = BufferGSMMinus,
            @GSMTolPlus   = BufferGSMPlus,
            @SizeTolMinus = BufferSizeMinus,
            @SizeTolPlus  = BufferSizePlus
    FROM CompanyMaster;

    SET @IgnoreSize = CASE WHEN ISNULL(@SizeW,0) = 0
                            AND ISNULL(@SizeL,0) = 0
                           THEN 1 ELSE 0 END;

    DECLARE @GSMMin       FLOAT = @GSM   - (@GSM   * @GSMTolMinus  / 100.0),
            @GSMMax       FLOAT = @GSM   + (@GSM   * @GSMTolPlus   / 100.0),
            @SWMin        FLOAT = @SizeW - (@SizeW * @SizeTolMinus / 100.0),
            @SWMax        FLOAT = @SizeW + (@SizeW * @SizeTolPlus  / 100.0),
            @SLMin        FLOAT = @SizeL - (@SizeL * @SizeTolMinus / 100.0),
            @SLMax        FLOAT = @SizeL + (@SizeL * @SizeTolPlus  / 100.0);

    DECLARE @SWHalf       FLOAT = @SizeW / 2.0,
            @SWDouble     FLOAT = @SizeW * 2.0;

    DECLARE @SWHalfMin    FLOAT = @SWHalf   - (@SWHalf   * @SizeTolMinus / 100.0),
            @SWHalfMax    FLOAT = @SWHalf   + (@SWHalf   * @SizeTolPlus  / 100.0),
            @SWDoubleMin  FLOAT = @SWDouble - (@SWDouble * @SizeTolMinus / 100.0),
            @SWDoubleMax  FLOAT = @SWDouble + (@SWDouble * @SizeTolPlus  / 100.0);

    /* ═══════════════════════════════════════════════════════
       STEP 2: MATERIALIZE MATCHING ITEM IDs
       ═══════════════════════════════════════════════════════ */
    CREATE TABLE #IDS (ItemID INT NOT NULL PRIMARY KEY);

    INSERT INTO #IDS (ItemID)
    SELECT IM.ItemID
    FROM   ItemMaster IM
    WHERE  IM.ItemGroupID = 14
      AND  IM.Quality LIKE '%' + @Quality + '%'
      AND  IM.GSM BETWEEN @GSMMin AND @GSMMax
      AND  (
              @IgnoreSize = 1
           OR (IM.SizeW BETWEEN @SWMin AND @SWMax
               AND IM.SizeL BETWEEN @SLMin AND @SLMax)
           OR (IM.SizeL BETWEEN @SWMin AND @SWMax
               AND IM.SizeW BETWEEN @SLMin AND @SLMax)
           /* v5: Size L left blank -> any length, deckle on either side */
           OR (@SizeL IS NULL
               AND (IM.SizeW BETWEEN @SWMin AND @SWMax
                 OR IM.SizeL BETWEEN @SWMin AND @SWMax))
           )
    UNION
    SELECT IM.ItemID
    FROM   ItemMaster IM
    WHERE  IM.ItemGroupID = 2
      AND  IM.Quality LIKE '%' + @Quality + '%'
      AND  IM.GSM BETWEEN @GSMMin AND @GSMMax
      AND  (
              @IgnoreSize = 1
           OR IM.SizeW BETWEEN @SWMin       AND @SWMax
           OR IM.SizeW BETWEEN @SWHalfMin   AND @SWHalfMax
           OR IM.SizeW BETWEEN @SWDoubleMin AND @SWDoubleMax
           );

    IF NOT EXISTS (SELECT 1 FROM #IDS)
    BEGIN
        SELECT
            0 AS ItemID, 0 AS ItemGroupID, 0 AS ItemGroupNameID, 0 AS ItemSubGroupID,
            NULL AS ItemGroupName, NULL AS ItemSubGroupName, NULL AS ItemCode,
            NULL AS ItemName, NULL AS SizeW, NULL AS SizeL, NULL AS Quality,
            NULL AS GSM, NULL AS Manufecturer, NULL AS CertificationType,
            NULL AS ItemDescription, NULL AS StockUnit, 0 AS Stock, 0 AS FreeStock,
            NULL AS StockType, NULL AS RefNo, NULL AS RefID, NULL AS ClientName, 0 AS ClientID
        WHERE 1 = 0;
        RETURN;
    END;

    /* ═══════════════════════════════════════════════════════
       STEP 3: PHYSICAL STOCK (Floor Stock)
       ═══════════════════════════════════════════════════════ */
    CREATE TABLE #PHYS (ItemID INT NOT NULL PRIMARY KEY, PhysicalQty FLOAT NOT NULL);

    INSERT INTO #PHYS (ItemID, PhysicalQty)
    SELECT ItemID, SUM(BatchQty)
    FROM (
        SELECT
            ITD.ItemID,
            ITD.BatchID,
            ITD.ParentTransactionID,
            SUM(
                ISNULL(ITD.ReceiptQuantity, 0)
              - ISNULL(ITD.IssueQuantity, 0)
              - ISNULL(ITD.RejectedQuantity, 0)
            ) AS BatchQty
        FROM ItemTransactionDetail ITD
        JOIN #IDS I ON I.ItemID = ITD.ItemID
        JOIN ItemTransactionMain ITM
          ON ITM.TransactionID = ITD.TransactionID
         AND ITM.CompanyID     = ITD.CompanyID
         AND ITM.VoucherID NOT IN (-8, -9, -11)
         AND ISNULL(ITM.IsDeletedTransaction, 0) = 0
        WHERE ITD.CompanyID = @CompanyID
          AND ISNULL(ITD.IsDeletedTransaction, 0) = 0
          AND (ISNULL(ITD.ReceiptQuantity, 0) > 0
            OR ISNULL(ITD.IssueQuantity, 0)   > 0)
        GROUP BY ITD.ItemID, ITD.BatchID, ITD.ParentTransactionID
        HAVING SUM(
                 ISNULL(ITD.ReceiptQuantity, 0)
               - ISNULL(ITD.IssueQuantity, 0)
               - ISNULL(ITD.RejectedQuantity, 0)
               ) > 0
    ) BatchLevel
    GROUP BY ItemID;

    /* ═══════════════════════════════════════════════════════
       STEP 4: PENDING PURCHASE ORDERS
       ─────────────────────────────────────────────────────
       MOVED BEFORE ALLOCATIONS so we can use #PO_LINES
       to determine if a PO is still open (has pending qty).
       This is more reliable than IsCompleted flag which
       can be set even when material hasn't arrived.
       ═══════════════════════════════════════════════════════ */
    CREATE TABLE #PO_LINES (
        ItemID        INT          NOT NULL,
        CompanyID     INT          NOT NULL,
        VoucherNo     NVARCHAR(50) NULL,
        TransactionID BIGINT       NULL,
        ClientName    NVARCHAR(255) NULL,
        ClientID      BIGINT       NULL,
        Pending       FLOAT        NOT NULL,
        INDEX IX_PO_Item (ItemID, CompanyID),
        INDEX IX_PO_TxnID (TransactionID)
    );

    INSERT INTO #PO_LINES
    SELECT
        PO.ItemID,
        PO.CompanyID,
        PO.VoucherNo,
        PO.TransactionID,
        PO.ClientName,
        PO.ClientID,
        (ISNULL(PO.POQty, 0) - ISNULL(REC.ReceiptQty, 0)) AS Pending
    FROM (
        SELECT
            ITD.ItemID,
            ITD.CompanyID,
            ITM.VoucherNo,
            ITM.TransactionID,
            LM.LedgerName  AS ClientName,
            LM.LedgerID    AS ClientID,
            SUM(CASE
                    WHEN ITD.StockUnit = 'Sheet'
                    THEN ISNULL(ITD.ChallanWeight, 0)
                    ELSE ISNULL(ITD.PurchaseOrderQuantity, 0)
                END) AS POQty,
            MAX(CAST(ISNULL(ITD.IsCompleted, 0) AS INT)) AS Completed
        FROM ItemTransactionDetail ITD
        JOIN #IDS I ON I.ItemID = ITD.ItemID
        JOIN ItemTransactionMain ITM
          ON ITD.TransactionID = ITM.TransactionID
         AND ITM.CompanyID     = ITD.CompanyID
         AND ITM.VoucherID     = -11
         AND ISNULL(ITM.IsDeletedTransaction, 0) = 0
         AND ISNULL(ITD.IsDeletedTransaction, 0) = 0
         AND ISNULL(ITD.IsVoucherItemApproved, 0) = 1
        LEFT JOIN LedgerMaster LM
          ON LM.LedgerID = ITD.ClientID
        WHERE ITD.CompanyID = @CompanyID
        GROUP BY
            ITD.ItemID, ITD.CompanyID,
            ITM.VoucherNo, ITM.TransactionID,
            LM.LedgerName, LM.LedgerID
    ) PO
    LEFT JOIN (
        SELECT
            ITD.ItemID,
            ITD.PurchaseTransactionID,
            SUM(ISNULL(ITD.ReceiptQuantity, 0)) AS ReceiptQty
        FROM ItemTransactionDetail ITD
        JOIN #IDS I ON I.ItemID = ITD.ItemID
        JOIN ItemTransactionMain ITM
          ON ITD.TransactionID = ITM.TransactionID
         AND ITM.CompanyID     = ITD.CompanyID
         AND ITM.VoucherID     = -14
         AND ISNULL(ITM.IsDeletedTransaction, 0) = 0
         AND ISNULL(ITD.IsDeletedTransaction, 0) = 0
        GROUP BY ITD.ItemID, ITD.PurchaseTransactionID
    ) REC
      ON  PO.ItemID        = REC.ItemID
      AND PO.TransactionID = REC.PurchaseTransactionID
    WHERE ISNULL(PO.Completed, 0) = 0
      AND (ISNULL(PO.POQty, 0) - ISNULL(REC.ReceiptQty, 0)) > 0;

    IF @LedgerID IS NOT NULL
        DELETE FROM #PO_LINES WHERE ClientID <> @LedgerID;

    /* ═══════════════════════════════════════════════════════
       STEP 5: ALLOCATIONS — split by source (Floor vs PO)
       
       A PO is considered OPEN if it exists in #PO_LINES
       (has actual pending qty). This replaces the unreliable
       IsCompleted flag check.
       
       Source classification:
         PurchaseTransactionID = 0              → FLOOR
         PurchaseTransactionID > 0, in #PO_LINES → PO (still open)
         PurchaseTransactionID > 0, NOT in #PO_LINES → FLOOR (PO closed/received)
       
       Issues always come from floor. Per JBJCC, apply issues
       to floor allocations first, then PO allocs oldest first.
       A single JBJCC can have both floor and PO allocations.
       ═══════════════════════════════════════════════════════ */

    /* 5A: All active allocations with source classification */
    CREATE TABLE #ALLOC_DETAIL (
        ItemID                      INT      NOT NULL,
        JobBookingJobCardContentsID INT      NOT NULL,
        PurchaseTransactionID       BIGINT   NOT NULL,
        AllocQty                    FLOAT    NOT NULL,
        AllocSource                 VARCHAR(10) NOT NULL,
        SeqNo                       INT      NOT NULL
    );

    ;WITH alloc_raw AS (
        SELECT
            ITD.ItemID,
            ITD.JobBookingJobCardContentsID,
            ISNULL(ITD.PurchaseTransactionID, 0) AS PurchaseTransactionID,
            SUM(ISNULL(ITD.RequiredQuantity, 0)) AS AllocQty
        FROM ItemTransactionDetail ITD
        JOIN #IDS I ON I.ItemID = ITD.ItemID
        JOIN ItemTransactionMain ITM
          ON ITD.TransactionID = ITM.TransactionID
         AND ITM.VoucherID = -17
         AND ISNULL(ITM.IsDeletedTransaction, 0) = 0
        WHERE ISNULL(ITD.IsDeletedTransaction, 0) = 0
          AND ISNULL(ITD.IsCancelled, 0) = 0
        GROUP BY ITD.ItemID, ITD.JobBookingJobCardContentsID,
                 ISNULL(ITD.PurchaseTransactionID, 0)
    ),
    alloc_classified AS (
        SELECT
            a.ItemID,
            a.JobBookingJobCardContentsID,
            a.PurchaseTransactionID,
            a.AllocQty,
            CASE
                WHEN a.PurchaseTransactionID = 0 THEN 'FLOOR'
                WHEN EXISTS (
                    SELECT 1 FROM #PO_LINES pl
                    WHERE pl.TransactionID = a.PurchaseTransactionID
                ) THEN 'PO'
                ELSE 'FLOOR'   -- PO closed/fully received → material on floor
            END AS AllocSource
        FROM alloc_raw a
    )
    INSERT INTO #ALLOC_DETAIL
    SELECT
        ItemID,
        JobBookingJobCardContentsID,
        PurchaseTransactionID,
        AllocQty,
        AllocSource,
        CASE
            WHEN AllocSource = 'FLOOR' THEN 0
            ELSE ROW_NUMBER() OVER (
                PARTITION BY ItemID, JobBookingJobCardContentsID
                ORDER BY PurchaseTransactionID
            )
        END AS SeqNo
    FROM alloc_classified;

    CREATE INDEX IX_AD ON #ALLOC_DETAIL (ItemID, JobBookingJobCardContentsID, SeqNo);

    /* 5B: Issues per JBJCC */
    CREATE TABLE #ISSUES (
        ItemID                      INT   NOT NULL,
        JobBookingJobCardContentsID INT   NOT NULL,
        IssueQty                    FLOAT NOT NULL,
        PRIMARY KEY (ItemID, JobBookingJobCardContentsID)
    );

    INSERT INTO #ISSUES
    SELECT
        ITD.ItemID,
        ITD.JobBookingJobCardContentsID,
        SUM(ISNULL(ITD.IssueQuantity, 0))
    FROM ItemTransactionDetail ITD
    JOIN #IDS I ON I.ItemID = ITD.ItemID
    JOIN ItemTransactionMain ITM
      ON ITD.TransactionID = ITM.TransactionID
     AND ITM.VoucherID = -19
     AND ISNULL(ITM.IsDeletedTransaction, 0) = 0
    WHERE ISNULL(ITD.IsDeletedTransaction, 0) = 0
      AND ISNULL(ITD.IsCancelled, 0) = 0
    GROUP BY ITD.ItemID, ITD.JobBookingJobCardContentsID;

    /* 5C: Running issue application per JBJCC
       Floor alloc (SeqNo=0) consumed first, then POs in order.
       
       For each row: 
         AllocBefore = sum of AllocQty from all prior SeqNo rows
         IssueAvailable = TotalIssued - AllocBefore
         Blocked = AllocQty - MIN(AllocQty, MAX(0, IssueAvailable))
    */
    CREATE TABLE #NET_BLOCKED (
        ItemID                INT      NOT NULL,
        PurchaseTransactionID BIGINT   NOT NULL,
        AllocSource           VARCHAR(10) NOT NULL,
        Blocked               FLOAT    NOT NULL
    );

    ;WITH
    alloc_with_issue AS (
        SELECT
            ad.ItemID,
            ad.JobBookingJobCardContentsID,
            ad.PurchaseTransactionID,
            ad.AllocSource,
            ad.AllocQty,
            ad.SeqNo,
            ISNULL(iss.IssueQty, 0) AS TotalIssued
        FROM #ALLOC_DETAIL ad
        LEFT JOIN #ISSUES iss
          ON iss.ItemID = ad.ItemID
         AND iss.JobBookingJobCardContentsID = ad.JobBookingJobCardContentsID
    ),
    with_prior AS (
        SELECT
            a.*,
            ISNULL((
                SELECT SUM(a2.AllocQty)
                FROM alloc_with_issue a2
                WHERE a2.ItemID = a.ItemID
                  AND a2.JobBookingJobCardContentsID = a.JobBookingJobCardContentsID
                  AND a2.SeqNo < a.SeqNo
            ), 0) AS AllocBefore
        FROM alloc_with_issue a
    ),
    row_blocked AS (
        SELECT
            ItemID,
            JobBookingJobCardContentsID,
            PurchaseTransactionID,
            AllocSource,
            AllocQty,
            CASE
                WHEN TotalIssued <= AllocBefore
                    THEN AllocQty
                WHEN TotalIssued >= AllocBefore + AllocQty
                    THEN 0
                ELSE AllocQty - (TotalIssued - AllocBefore)
            END AS Blocked
        FROM with_prior
    )
    INSERT INTO #NET_BLOCKED
    SELECT
        ItemID,
        PurchaseTransactionID,
        AllocSource,
        SUM(Blocked)
    FROM row_blocked
    GROUP BY ItemID, PurchaseTransactionID, AllocSource;

    /* 5D: Aggregate into Floor vs PO blocked */
    CREATE TABLE #FLOOR_BLOCKED (ItemID INT NOT NULL PRIMARY KEY, Blocked FLOAT NOT NULL);

    INSERT INTO #FLOOR_BLOCKED
    SELECT ItemID, SUM(Blocked)
    FROM #NET_BLOCKED
    WHERE AllocSource = 'FLOOR'
    GROUP BY ItemID;

    CREATE TABLE #PO_BLOCKED (
        ItemID                INT    NOT NULL,
        PurchaseTransactionID BIGINT NOT NULL,
        Blocked               FLOAT  NOT NULL,
        PRIMARY KEY (ItemID, PurchaseTransactionID)
    );

    INSERT INTO #PO_BLOCKED
    SELECT ItemID, PurchaseTransactionID, SUM(Blocked)
    FROM #NET_BLOCKED
    WHERE AllocSource = 'PO'
    GROUP BY ItemID, PurchaseTransactionID;

    /* ═══════════════════════════════════════════════════════
       STEP 6: CLIENT REFERENCE
       ═══════════════════════════════════════════════════════ */
    CREATE TABLE #CLIENTREF (ItemID INT NOT NULL PRIMARY KEY, ClientRef NVARCHAR(255) NULL);

    INSERT INTO #CLIENTREF (ItemID, ClientRef)
    SELECT ItemID, ClientRef
    FROM (
        SELECT
            v.ItemID,
            v.ClientRef,
            ROW_NUMBER() OVER (
                PARTITION BY v.ItemID
                ORDER BY CASE WHEN NULLIF(v.ClientRef,'') IS NULL THEN 1 ELSE 0 END,
                         v.ItemID
            ) AS rn
        FROM NewStockReportView_MS v
        JOIN #IDS I ON I.ItemID = v.ItemID
        WHERE v.ItemGroupID IN (2, 14)
    ) t
    WHERE rn = 1;

    /* ═══════════════════════════════════════════════════════
       STEP 7: ITEM MASTER
       ═══════════════════════════════════════════════════════ */
    CREATE TABLE #ITEMS (
        ItemID           INT           NOT NULL PRIMARY KEY,
        ItemGroupID      INT           NULL,
        ItemGroupNameID  INT           NULL,
        ItemSubGroupID   INT           NULL,
        ItemGroupName    NVARCHAR(255) NULL,
        ItemSubGroupName NVARCHAR(255) NULL,
        ItemCode         NVARCHAR(100) NULL,
        ItemName         NVARCHAR(255) NULL,
        SizeW            NVARCHAR(50)  NULL,
        SizeL            NVARCHAR(50)  NULL,
        Quality          NVARCHAR(255) NULL,
        GSM              NVARCHAR(50)  NULL,
        Manufecturer     NVARCHAR(255) NULL,
        CertificationType NVARCHAR(255) NULL,
        ItemDescription  NVARCHAR(500) NULL,
        StockUnit        NVARCHAR(50)  NULL
    );

    INSERT INTO #ITEMS
    SELECT
        IM.ItemID,
        ISNULL(IM.ItemGroupID, 0),
        ISNULL(IGM.ItemGroupNameID, 0),
        ISNULL(ISGM.ItemSubGroupID, 0),
        NULLIF(IGM.ItemGroupName, ''),
        NULLIF(ISGM.ItemSubGroupName, ''),
        NULLIF(IM.ItemCode, ''),
        NULLIF(IM.ItemName, ''),
        NULLIF(IM.SizeW, ''),
        NULLIF(IM.SizeL, ''),
        NULLIF(IM.Quality, ''),
        NULLIF(IM.GSM, ''),
        NULLIF(IM.Manufecturer, ''),
        NULLIF(PM.CertificationType, ''),
        NULLIF(IM.ItemDescription, ''),
        NULLIF(IM.StockUnit, '')
    FROM ItemMaster IM
    JOIN #IDS I ON I.ItemID = IM.ItemID
    JOIN Paper_Master PM
      ON PM.PaperID = IM.ItemID
    JOIN ItemGroupMaster IGM
      ON IGM.ItemGroupID = IM.ItemGroupID
     AND IGM.CompanyID   = IM.CompanyID
    LEFT JOIN ItemSubGroupMaster ISGM
      ON ISGM.ItemSubGroupID = IM.ItemSubGroupID
     AND ISGM.CompanyID      = IM.CompanyID
    WHERE IM.CompanyID = @CompanyID;

    /* ═══════════════════════════════════════════════════════
       STEP 8: FINAL OUTPUT
       
       Floor:  FreeStock = FloorStock - FloorBlocked
       PO:     FreeStock = POPending  - POBlocked(this PO only)
       
       Each row is independent.
       
       FILTER: Hide rows where Stock (in KG) <= 100
         - Reels (StockUnit=KG, SizeL=0): Stock is already in KG
         - Sheets (StockUnit=Sheet):      KG = Stock * SizeL * SizeW * GSM / 1e9
         - SizeW/SizeL/GSM stored as NVARCHAR in #ITEMS → TRY_CONVERT
       ═══════════════════════════════════════════════════════ */
    SELECT
        ItemID, ItemGroupID, ItemGroupNameID, ItemSubGroupID,
        ItemGroupName, ItemSubGroupName, ItemCode, ItemName,
        SizeW, SizeL, Quality, GSM,
        Manufecturer, CertificationType, ItemDescription, StockUnit,
        Stock, FreeStock, StockType, RefNo, RefID, ClientName, ClientID
    FROM (
        /* ── Floor stock ── */
        SELECT
            IT.ItemID, IT.ItemGroupID, IT.ItemGroupNameID, IT.ItemSubGroupID,
            IT.ItemGroupName, IT.ItemSubGroupName, IT.ItemCode, IT.ItemName,
            IT.SizeW, IT.SizeL, IT.Quality, IT.GSM,
            IT.Manufecturer, IT.CertificationType, IT.ItemDescription, IT.StockUnit,
            P.PhysicalQty                              AS Stock,
            P.PhysicalQty - ISNULL(FB.Blocked, 0)     AS FreeStock,
            CASE
                WHEN P.PhysicalQty - ISNULL(FB.Blocked, 0) <= 0 THEN 'Fully Booked'
                ELSE 'Free Stock'
            END                                        AS StockType,
            CAST(NULL AS NVARCHAR(50))                 AS RefNo,
            CAST(NULL AS BIGINT)                       AS RefID,
            CR.ClientRef                               AS ClientName,
            CAST(0 AS BIGINT)                          AS ClientID,
            /* Stock in KG for filtering */
            CASE
                WHEN UPPER(ISNULL(IT.StockUnit, '')) = 'KG'
                    THEN P.PhysicalQty
                ELSE P.PhysicalQty
                     * ISNULL(TRY_CONVERT(FLOAT, IT.SizeL), 0)
                     * ISNULL(TRY_CONVERT(FLOAT, IT.SizeW), 0)
                     * ISNULL(TRY_CONVERT(FLOAT, IT.GSM),   0)
                     / 1000000000.0
            END                                        AS StockKG
        FROM #ITEMS IT
        JOIN #PHYS P ON P.ItemID = IT.ItemID
        LEFT JOIN #FLOOR_BLOCKED FB ON FB.ItemID = IT.ItemID
        LEFT JOIN #CLIENTREF CR ON CR.ItemID = IT.ItemID

        UNION ALL

        /* ── PO rows — each PO independent ── */
        SELECT
            IT.ItemID, IT.ItemGroupID, IT.ItemGroupNameID, IT.ItemSubGroupID,
            IT.ItemGroupName, IT.ItemSubGroupName, IT.ItemCode, IT.ItemName,
            IT.SizeW, IT.SizeL, IT.Quality, IT.GSM,
            IT.Manufecturer, IT.CertificationType, IT.ItemDescription, IT.StockUnit,
            PO.Pending                                 AS Stock,
            PO.Pending - ISNULL(PB.Blocked, 0)         AS FreeStock,
            CASE
                WHEN PO.Pending - ISNULL(PB.Blocked, 0) <= 0 THEN 'Fully Booked'
                ELSE 'Incoming PO'
            END                                        AS StockType,
            PO.VoucherNo                               AS RefNo,
            PO.TransactionID                           AS RefID,
            PO.ClientName,
            PO.ClientID,
            /* Stock in KG for filtering */
            CASE
                WHEN UPPER(ISNULL(IT.StockUnit, '')) = 'KG'
                    THEN PO.Pending
                ELSE PO.Pending
                     * ISNULL(TRY_CONVERT(FLOAT, IT.SizeL), 0)
                     * ISNULL(TRY_CONVERT(FLOAT, IT.SizeW), 0)
                     * ISNULL(TRY_CONVERT(FLOAT, IT.GSM),   0)
                     / 1000000000.0
            END                                        AS StockKG
        FROM #ITEMS IT
        JOIN #PO_LINES PO ON PO.ItemID = IT.ItemID AND PO.CompanyID = @CompanyID
        LEFT JOIN #PO_BLOCKED PB
          ON PB.ItemID = PO.ItemID
         AND PB.PurchaseTransactionID = PO.TransactionID
    ) AS A
    WHERE (@LedgerID IS NULL OR ClientID = @LedgerID)
      AND StockKG > 100        -- hide rows with <= 100 KG equivalent stock
    ORDER BY ItemID;

    /* Cleanup */
    DROP TABLE IF EXISTS #IDS, #PHYS, #PO_LINES, #ALLOC_DETAIL, #ISSUES,
                         #NET_BLOCKED, #FLOOR_BLOCKED, #PO_BLOCKED,
                         #CLIENTREF, #ITEMS;
END
GO

/*
================================================================================
  Plate Issue Tool: dbo.PlateIssue_Log and dbo.usp_PlateIssue_Post
================================================================================
  Run on BOTH plant databases (IndusEnterprise and IndusEnterprise2).
  Needs the Stock Issue Tool's objects, which are already there:
  dbo.IssueTool_PostLog and dbo.usp_IssueTool_PostIssue.

  Creates one new table and one new procedure. It changes no existing table or
  procedure, and writes no stock by being run. Safe to run more than once.

  Plates are issued to a job card content and never without one. The procedure
  checks the plate rules, picks the batches (oldest GRN first) and hands over to
  usp_IssueTool_PostIssue, which writes the ERP's own issue voucher (-19) and
  floor receipt (-53). So numbering, stock and deleting work as they do there.
================================================================================
*/
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

/* One row per plate issue request: what the job card allowed at that moment and
   why extra plates were given. The voucher is found through
   IssueTool_PostLog.RequestId; a row with no voucher there was never saved. */
IF OBJECT_ID('dbo.PlateIssue_Log', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.PlateIssue_Log (
        RequestId                   UNIQUEIDENTIFIER NOT NULL
                                    CONSTRAINT PK_PlateIssue_Log PRIMARY KEY,
        CompanyID                   INT              NOT NULL,
        UserID                      INT              NOT NULL,
        CreatedAt                   DATETIME         NOT NULL
                                    CONSTRAINT DF_PlateIssue_Log_CreatedAt DEFAULT (GETDATE()),
        JobBookingID                BIGINT           NOT NULL,
        JobBookingJobCardContentsID BIGINT           NOT NULL,
        ItemID                      BIGINT           NOT NULL,
        Quantity                    INT              NOT NULL,
        PlannedQty                  INT              NOT NULL,   -- JobBookingJobCardContents.PlateQty at the time
        IssuedBefore                INT              NOT NULL,   -- plates already issued to the content
        ExtraQty                    INT              NOT NULL,   -- how many of Quantity are over the job card
        ReasonCode                  VARCHAR(30)      NULL,       -- set when ExtraQty > 0
        ReasonRemark                NVARCHAR(300)    NULL
    );
    CREATE INDEX IX_PlateIssue_Log_Content ON dbo.PlateIssue_Log (JobBookingJobCardContentsID);
END
GO

CREATE OR ALTER PROCEDURE dbo.usp_PlateIssue_Post
    @CompanyID        INT,
    @UserID           INT,
    @VoucherDate      DATE,
    @JobContentID     BIGINT,
    @ItemID           BIGINT,
    @Quantity         INT,
    @StoreName        NVARCHAR(200),          -- WarehouseMaster.WarehouseName the plates are taken from
    @FloorWarehouseID BIGINT,
    @DepartmentID     BIGINT,
    @ReasonCode       VARCHAR(30)   = NULL,
    @ReasonText       NVARCHAR(100) = NULL,   -- the reason as shown on screen, for the voucher's remark
    @ReasonRemark     NVARCHAR(300) = NULL,
    @RequestID        UNIQUEIDENTIFIER,
    @PayloadJson      NVARCHAR(MAX),
    @DryRun           BIT           = 1
AS
/*
  Result sets: the three of usp_IssueTool_PostIssue, unchanged.
  Errors: THROW 51xxx, message "CODE: text".
  A repeated @RequestID gives back the voucher it already made.
*/
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @PlateSubGroupID BIGINT = 27;     -- ItemSubGroupMaster "Printing Plates", both plants
    DECLARE @Lines NVARCHAR(MAX) = N'[]', @Remark NVARCHAR(500) = NULL;
    DECLARE @Msg NVARCHAR(500);

    IF NOT EXISTS (SELECT 1 FROM dbo.IssueTool_PostLog WHERE RequestId = @RequestID AND IsDryRun = 0)
    BEGIN
        IF @Quantity IS NULL OR @Quantity <= 0
            THROW 51101, N'INVALID_QUANTITY: Enter how many plates to issue.', 1;

        IF NOT EXISTS (SELECT 1 FROM dbo.ItemMaster
                       WHERE ItemID = @ItemID AND CompanyID = @CompanyID
                         AND ItemSubGroupID = @PlateSubGroupID
                         AND ISNULL(IsDeletedTransaction, 0) = 0)
            THROW 51102, N'NOT_A_PLATE: The item is not a printing plate.', 1;

        /* ── The job ─────────────────────────────────────────────────────── */
        DECLARE @JobBookingID BIGINT, @Planned INT, @MachineID BIGINT, @IsClose BIT, @IsCancel BIT;
        SELECT @JobBookingID = JC.JobBookingID,
               @Planned      = ISNULL(JC.PlateQty, 0),
               @MachineID    = ISNULL(MM.MachineId, 0),
               @IsClose      = ISNULL(JB.IsClose, 0),
               @IsCancel     = ISNULL(JB.IsCancel, 0)
        FROM dbo.JobBookingJobCardContents JC
        JOIN dbo.JobBookingJobCard JB ON JB.JobBookingID = JC.JobBookingID AND JB.CompanyID = JC.CompanyID
        LEFT JOIN dbo.MachineMaster MM ON MM.MachineId = JC.MachineID AND MM.CompanyID = JC.CompanyID
        WHERE JC.JobBookingJobCardContentsID = @JobContentID
          AND JC.CompanyID = @CompanyID
          AND ISNULL(JC.IsDeletedTransaction, 0) = 0
          AND ISNULL(JB.IsDeletedTransaction, 0) = 0;

        IF @JobBookingID IS NULL
            THROW 51103, N'UNKNOWN_JOB_CONTENT: The job card does not exist or has been deleted.', 1;
        IF @IsCancel = 1
            THROW 51104, N'JOB_CANCELLED: The job is cancelled, so no plates can be issued to it.', 1;
        IF @IsClose = 1
            THROW 51105, N'JOB_CLOSED: The job is closed, so no plates can be issued to it.', 1;

        /* A ganged job prints from its main job's plates. IsPrimaryJob = 1 marks
           the secondary, so the primary's own columns are used instead. */
        DECLARE @GangMain NVARCHAR(100);
        SELECT TOP (1) @GangMain = PC.JobCardContentNo
        FROM dbo.JobBookingJobCardGang G
        JOIN dbo.JobBookingJobCardContents PC
          ON PC.JobBookingJobCardContentsID = G.PrimaryJobBookingJobCardContentsID AND PC.CompanyID = @CompanyID
        JOIN dbo.JobBookingJobCard PJ ON PJ.JobBookingID = PC.JobBookingID AND PJ.CompanyID = PC.CompanyID
        WHERE G.JobBookingJobCardContentsID = @JobContentID
          AND G.PrimaryJobBookingJobCardContentsID <> @JobContentID
          AND ISNULL(G.IsDeletedTransaction, 0) = 0
          AND ISNULL(PC.IsDeletedTransaction, 0) = 0
          AND ISNULL(PJ.IsDeletedTransaction, 0) = 0
          AND ISNULL(PJ.IsCancel, 0) = 0;

        IF @GangMain IS NOT NULL
        BEGIN
            SET @Msg = CONCAT(N'GANG_SECONDARY: This job is ganged. Issue its plates against the main job ', @GangMain, N'.');
            THROW 51106, @Msg, 1;
        END

        /* ── Over the job card? Counts every live plate issue to the content,
              of any plate size, whether this tool or the ERP made it. ──────── */
        DECLARE @Issued INT = (
            SELECT ISNULL(SUM(D.IssueQuantity), 0)
            FROM dbo.ItemTransactionDetail D
            JOIN dbo.ItemTransactionMain M ON M.TransactionID = D.TransactionID
            JOIN dbo.ItemMaster IM ON IM.ItemID = D.ItemID AND IM.CompanyID = D.CompanyID
            WHERE M.VoucherID = -19
              AND M.CompanyID = @CompanyID
              AND D.JobBookingJobCardContentsID = @JobContentID
              AND IM.ItemSubGroupID = @PlateSubGroupID
              AND ISNULL(M.IsDeletedTransaction, 0) = 0
              AND ISNULL(D.IsDeletedTransaction, 0) = 0
              AND ISNULL(D.IsCancelled, 0) = 0
        );
        DECLARE @Extra INT = @Issued + @Quantity - @Planned;
        SET @Extra = CASE WHEN @Extra < 0 THEN 0 WHEN @Extra > @Quantity THEN @Quantity ELSE @Extra END;

        SET @ReasonCode   = NULLIF(LTRIM(RTRIM(@ReasonCode)), '');
        SET @ReasonRemark = NULLIF(LTRIM(RTRIM(@ReasonRemark)), N'');
        IF @Extra = 0
            SELECT @ReasonCode = NULL, @ReasonRemark = NULL;
        ELSE
        BEGIN
            IF @ReasonCode IS NULL
            BEGIN
                SET @Msg = CONCAT(N'REASON_REQUIRED: The job card allows ', @Planned, N' and ', @Issued,
                                  N' are already issued. Choose why ', @Extra, N' extra are needed.');
                THROW 51107, @Msg, 1;
            END
            IF @ReasonCode = 'OTHER' AND @ReasonRemark IS NULL
                THROW 51108, N'REASON_REMARK_REQUIRED: Write the reason when you choose Other.', 1;
            SET @Remark = CONCAT(N'Extra plates ', @Extra, N': ', ISNULL(NULLIF(@ReasonText, N''), @ReasonCode),
                                 CASE WHEN @ReasonRemark IS NULL THEN N'' ELSE CONCAT(N' - ', @ReasonRemark) END);
        END

        /* ── Batches, oldest GRN first. Same grouping as the stock the ERP
              computes and as usp_IssueTool_PostIssue checks. ──────────────── */
        DECLARE @Batches TABLE (
            Seq INT NOT NULL PRIMARY KEY, ParentTransactionID BIGINT, WarehouseID BIGINT,
            BatchNo NVARCHAR(200) NULL, Stock INT NOT NULL, Before INT NOT NULL
        );
        WITH G AS (
            SELECT ISNULL(D.ParentTransactionID, 0) AS ParentTransactionID,
                   ISNULL(D.WarehouseID, 0) AS WarehouseID,
                   NULLIF(D.BatchNo, N'') AS BatchNo,
                   FLOOR(SUM(ISNULL(D.ReceiptQuantity, 0) - ISNULL(D.IssueQuantity, 0) - ISNULL(D.RejectedQuantity, 0)) + 0.0001) AS Stock
            FROM dbo.ItemTransactionDetail D
            JOIN dbo.ItemTransactionMain M ON M.TransactionID = D.TransactionID
            JOIN dbo.WarehouseMaster W ON W.WarehouseID = D.WarehouseID AND W.CompanyID = D.CompanyID
            WHERE D.ItemID = @ItemID
              AND D.CompanyID = @CompanyID
              AND W.WarehouseName = @StoreName
              AND ISNULL(W.IsFloorWarehouse, 0) = 0
              AND ISNULL(D.IsDeletedTransaction, 0) = 0
              AND ISNULL(D.IsCancelled, 0) = 0
              AND ISNULL(M.IsDeletedTransaction, 0) = 0
              AND M.VoucherID NOT IN (-8, -9, -11)
            GROUP BY ISNULL(D.ParentTransactionID, 0), ISNULL(D.WarehouseID, 0), NULLIF(D.BatchNo, N'')
        ), R AS (
            SELECT G.*, ROW_NUMBER() OVER (
                       ORDER BY CASE WHEN PM.VoucherDate IS NULL THEN 1 ELSE 0 END, PM.VoucherDate,
                                G.ParentTransactionID, G.WarehouseID, G.BatchNo) AS Seq
            FROM G
            LEFT JOIN dbo.ItemTransactionMain PM ON PM.TransactionID = G.ParentTransactionID
            WHERE G.Stock > 0
        )
        INSERT INTO @Batches (Seq, ParentTransactionID, WarehouseID, BatchNo, Stock, Before)
        SELECT Seq, ParentTransactionID, WarehouseID, BatchNo, Stock,
               ISNULL(SUM(Stock) OVER (ORDER BY Seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
        FROM R;

        DECLARE @InStock INT = (SELECT ISNULL(SUM(Stock), 0) FROM @Batches);
        IF @InStock < @Quantity
        BEGIN
            SET @Msg = CONCAT(N'NOT_ENOUGH_STOCK: Only ', @InStock, N' of this plate are in stock at ', @StoreName, N'.');
            THROW 51109, @Msg, 1;
        END

        SET @Lines = (
            SELECT @ItemID AS itemId, ParentTransactionID AS parentTransactionId, WarehouseID AS warehouseId,
                   BatchNo AS batchNo,
                   CASE WHEN Stock < @Quantity - Before THEN Stock ELSE @Quantity - Before END AS quantity,
                   @MachineID AS machineId
            FROM @Batches
            WHERE Before < @Quantity
            ORDER BY Seq
            FOR JSON PATH, INCLUDE_NULL_VALUES
        );

        /* Logged first, so a saved voucher can never be without its reason. */
        IF @DryRun = 0
        BEGIN
            DELETE FROM dbo.PlateIssue_Log WHERE RequestId = @RequestID;   -- left by an attempt that did not save
            INSERT INTO dbo.PlateIssue_Log (
                RequestId, CompanyID, UserID, JobBookingID, JobBookingJobCardContentsID, ItemID,
                Quantity, PlannedQty, IssuedBefore, ExtraQty, ReasonCode, ReasonRemark)
            VALUES (
                @RequestID, @CompanyID, @UserID, @JobBookingID, @JobContentID, @ItemID,
                @Quantity, @Planned, @Issued, @Extra, @ReasonCode, @ReasonRemark);
        END
    END

    /* Warnings are acknowledged because job cards plan plates as a count, not as
       a material requirement: that procedure would call every plate over-issue.
       The plate limit was checked above. */
    EXEC dbo.usp_IssueTool_PostIssue
         @CompanyID = @CompanyID, @UserID = @UserID, @VoucherDate = @VoucherDate,
         @Mode = 'DIRECT', @JobContentID = @JobContentID, @DepartmentID = @DepartmentID,
         @FloorWarehouseID = @FloorWarehouseID, @Remark = @Remark, @LinesJson = @Lines,
         @RequestID = @RequestID, @PayloadJson = @PayloadJson,
         @AcknowledgeWarnings = 1, @DryRun = @DryRun;
END
GO

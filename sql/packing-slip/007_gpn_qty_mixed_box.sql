/*
 * GPN qty on mixed boxes (28 Dec 2026).
 *
 * A mixed box has one GPN row per job, but only the first job's row carries
 * OuterCarton = 1 (so the box is counted once). Reports that work out GPN qty
 * as outercarton x innercarton x quantityperpack therefore showed 0 for every
 * other job on the box, e.g. J00694 to J00703/26-27 in Ahmedabad.
 *
 * ReceiptQuantity holds each job's own packed quantity. On every other GPN row
 * in both plants it equals the old formula, so ordinary jobs do not change.
 *
 * This script swaps the formula for ReceiptQuantity inside the procedures
 * listed below. Nothing else in them changes, except in
 * vw_JobPlan_GPN_Dispatch, which also has to group by the row's job instead of
 * the voucher's job. Carton / pack counts are left alone.
 *
 * HOW TO RUN: in IndusEnterprise (Kolkata) AND IndusEnterprise2 (Ahmedabad).
 *   1. Run as it is (@Apply = 0): only lists what would change.
 *   2. Set @Apply = 1 and run again. All or nothing: any problem undoes it all.
 * The old text of each object is kept in dbo.GpnQtyFix_Backup.
 *
 * @IncludeAutomation = 1 also fixes the two jobs that ACT on GPN qty:
 *   usp_AutoDeletePicklist_AndCloseAllocation_OnGPN_v2 (removes picklists and
 *   closes allocation above 75% packed) and usp_ScheduleAutoHide_OnGPN. On
 *   their next run they will treat packed mixed-box jobs as packed. Off by default.
 */
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO
SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @Apply BIT = 0;
DECLARE @IncludeAutomation BIT = 0;

/* Expected = how many times the formula appears; anything else stops the script */
DECLARE @Objects TABLE (Name SYSNAME PRIMARY KEY, Expected INT, IsAutomation BIT);
INSERT INTO @Objects (Name, Expected, IsAutomation) VALUES
    ('comm_pending_delivery_followup',      1, 0),
    ('GetBindingCompleteGPNPending',        1, 0),
    ('GetBindingToDeliveryPendingSummary',  1, 0),
    ('GetDeliveryOTIF',                     1, 0),
    ('GetGPNCompleteDeliveryPending',       1, 0),
    ('GetJobFullDetails_Client',            1, 0),
    ('GetPendingFGQCList',                  2, 0),
    ('GetPendingJobsWithValue',             1, 0),
    ('GetProcessOTIF',                      1, 0),
    ('GetProcessOTIFv2',                    1, 0),
    ('GetProcessOTIFv3',                    1, 0),
    ('portal_dashboard',                    1, 0),
    ('portal_orders_list',                  1, 0),
    ('portal_orders_list2',                 1, 0),
    ('portal_otif_list',                    1, 0),
    ('rpt_job_gp_per_impression_v12',       2, 0),
    ('SaveFinishGoodsQCInspection',         1, 0),
    ('vw_JobPlan_GPN_Dispatch',             1, 0),
    ('usp_AutoDeletePicklist_AndCloseAllocation_OnGPN_v2', 1, 1),
    ('usp_ScheduleAutoHide_OnGPN',          1, 1);

DECLARE @Plan TABLE (Name SYSNAME PRIMARY KEY, Result VARCHAR(60), Replaced INT, OldSql NVARCHAR(MAX), NewSql NVARCHAR(MAX));

DECLARE @Start   NVARCHAR(50)  = N'ISNULL(fgd.outercarton',
        @Wanted  NVARCHAR(200) = N'isnull(fgd.outercarton,0)*isnull(fgd.innercarton,0)*isnull(fgd.quantityperpack,0)',
        @NewExpr NVARCHAR(100) = N'CAST(ISNULL(fgd.ReceiptQuantity, 0) AS INT)',
        @Name SYSNAME = N'', @Expected INT, @Old NVARCHAR(MAX), @New NVARCHAR(MAX),
        @p INT, @q INT, @e INT, @Seg NVARCHAR(MAX), @n INT, @c INT, @Result VARCHAR(60);

WHILE 1 = 1
BEGIN
    SELECT TOP (1) @Name = Name, @Expected = Expected
    FROM @Objects
    WHERE Name > @Name AND (IsAutomation = 0 OR @IncludeAutomation = 1)
    ORDER BY Name;
    IF @@ROWCOUNT = 0 BREAK;

    SET @Old = (SELECT definition FROM sys.sql_modules WHERE object_id = OBJECT_ID(N'dbo.' + @Name));
    SELECT @New = @Old, @n = 0, @Result = 'ready';

    /* Swap each full three-part formula, whatever its spacing */
    SET @p = CHARINDEX(@Start, @New);
    WHILE @p > 0
    BEGIN
        SET @q = CHARINDEX(N'quantityperpack', @New, @p);
        SET @e = CASE WHEN @q > 0 THEN CHARINDEX(N')', @New, @q) ELSE 0 END;
        IF @e > 0 AND @e - @p < 400
        BEGIN
            SET @Seg = SUBSTRING(@New, @p, @e - @p + 1);
            IF LOWER(REPLACE(REPLACE(REPLACE(REPLACE(@Seg, N' ', N''), NCHAR(9), N''), NCHAR(10), N''), NCHAR(13), N'')) = @Wanted
                SELECT @New = STUFF(@New, @p, @e - @p + 1, @NewExpr), @n = @n + 1;
        END
        SET @p = CHARINDEX(@Start, @New, @p + 1);
    END

    IF @Name = N'vw_JobPlan_GPN_Dispatch'
        SET @New = REPLACE(@New, N'fgm.JobBookingID', N'fgd.JobBookingID');

    /* CREATE -> CREATE OR ALTER (keeps permissions) */
    SET @c = CHARINDEX(N'CREATE   PROCEDURE', @New);
    IF @c = 0 SET @c = CHARINDEX(N'CREATE PROCEDURE', @New);
    IF @c = 0 SET @c = CHARINDEX(N'CREATE   VIEW', @New);
    IF @c = 0 SET @c = CHARINDEX(N'CREATE VIEW', @New);
    IF @c > 0 SET @New = STUFF(@New, @c, 6, N'CREATE OR ALTER');

    SET @Result = CASE
        WHEN @Old IS NULL                                          THEN 'not in this database'
        WHEN @n = 0 AND CHARINDEX(@NewExpr, @Old) > 0              THEN 'already fixed'
        WHEN @n <> @Expected                                       THEN 'STOP: formula count is not as expected'
        WHEN @c = 0                                                THEN 'STOP: CREATE line not found'
        ELSE 'ready' END;

    INSERT INTO @Plan (Name, Result, Replaced, OldSql, NewSql) VALUES (@Name, @Result, @n, @Old, @New);
END

IF @Apply = 1
BEGIN
    IF EXISTS (SELECT 1 FROM @Plan WHERE Result LIKE 'STOP%')
    BEGIN
        SELECT DB_NAME() AS DatabaseName, Name, Result, Replaced FROM @Plan ORDER BY Name;
        THROW 50001, 'Nothing was changed: see the STOP rows.', 1;
    END

    BEGIN TRAN;

    IF OBJECT_ID(N'dbo.GpnQtyFix_Backup') IS NULL
        CREATE TABLE dbo.GpnQtyFix_Backup
        (Name SYSNAME NOT NULL, SavedAt DATETIME NOT NULL DEFAULT GETDATE(), OldSql NVARCHAR(MAX) NOT NULL);

    INSERT INTO dbo.GpnQtyFix_Backup (Name, OldSql)
    SELECT Name, OldSql FROM @Plan WHERE Result = 'ready';

    SET @Name = N'';
    WHILE 1 = 1
    BEGIN
        SELECT TOP (1) @Name = Name, @New = NewSql FROM @Plan WHERE Result = 'ready' AND Name > @Name ORDER BY Name;
        IF @@ROWCOUNT = 0 BREAK;
        EXEC sys.sp_executesql @New;
    END

    COMMIT TRAN;
    UPDATE @Plan SET Result = 'CHANGED' WHERE Result = 'ready';
END

SELECT DB_NAME() AS DatabaseName, Name, Result, Replaced FROM @Plan ORDER BY Name;
GO

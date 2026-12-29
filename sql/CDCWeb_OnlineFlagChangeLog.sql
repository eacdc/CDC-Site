/*
    Change log for the online / offline flag on scheduled processes.

    The Job Info page lets an administrator turn JobScheduleRelease.IsOnlineProcess
    on or off. Every such change has to carry a written reason, and the reason is
    written to this table in the same transaction as the update, so a change can
    never exist without the reason for it.

    Run this once on EACH database:
        IndusEnterprise   (KOL)
        IndusEnterprise2  (AHM)

    It is safe to run again - it does nothing if the table is already there.
*/

IF OBJECT_ID('dbo.CDCWeb_OnlineFlagChangeLog', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.CDCWeb_OnlineFlagChangeLog
    (
        ChangeID            INT IDENTITY(1, 1) NOT NULL
            CONSTRAINT PK_CDCWeb_OnlineFlagChangeLog PRIMARY KEY CLUSTERED,
        ScheduleSequenceID  INT             NOT NULL,
        JobCardContentNo    NVARCHAR(120)   NULL,
        JobCardFormNo       NVARCHAR(120)   NULL,
        ProcessID           INT             NULL,
        ProcessName         NVARCHAR(200)   NULL,
        OldIsOnlineProcess  BIT             NOT NULL,
        NewIsOnlineProcess  BIT             NOT NULL,
        ChangeComment       NVARCHAR(1000)  NOT NULL,
        ChangedByUserName   NVARCHAR(100)   NULL,
        ChangedByUserID     INT             NULL,
        ChangedOn           DATETIME        NOT NULL
            CONSTRAINT DF_CDCWeb_OnlineFlagChangeLog_ChangedOn DEFAULT (GETDATE())
    );

    CREATE NONCLUSTERED INDEX IX_CDCWeb_OnlineFlagChangeLog_Schedule
        ON dbo.CDCWeb_OnlineFlagChangeLog (ScheduleSequenceID, ChangeID DESC);

    PRINT 'dbo.CDCWeb_OnlineFlagChangeLog created.';
END
ELSE
BEGIN
    PRINT 'dbo.CDCWeb_OnlineFlagChangeLog already exists - nothing to do.';
END
GO

-- To read the log later:
-- SELECT TOP (200) * FROM dbo.CDCWeb_OnlineFlagChangeLog ORDER BY ChangeID DESC;

/** Reads for the Plate Issue Tool. Writes go through dbo.usp_PlateIssue_Post. */

import { query, sql } from '../issue-tool/db.js';
import { ISSUE_FROM, LIVE_ISSUE, num, qty, str } from '../issue-tool/queries/shared.js';
import { toIsoDate, toLocalDateTime } from '../issue-tool/dates.js';
import { DEFAULT_DEPARTMENT_NAME, PLATE_SUB_GROUP_ID, reasonLabel } from './config.js';
import { floorForStore, orderPlates } from './logic.js';

const MAX_CONTENTS = 60;

const base = (companyId) => ({
	companyId: [sql.Int, companyId],
	plateSubGroup: [sql.BigInt, PLATE_SUB_GROUP_ID],
});

/** Job contents for a parsed code (logic.js parseJobCode) or a content ID. */
export async function findContents({ site, companyId, code, contentId }) {
	const params = base(companyId);
	let where;
	if (contentId) {
		where = 'JC.JobBookingJobCardContentsID = @contentId';
		params.contentId = [sql.BigInt, contentId];
	} else if (code.contentNo) {
		where = 'JC.JobCardContentNo = @contentNo';
		params.contentNo = [sql.NVarChar(100), code.contentNo];
	} else if (code.jobNo) {
		where = 'JB.JobBookingNo = @jobNo';
		params.jobNo = [sql.NVarChar(100), code.jobNo];
	} else {
		where = "JB.JobBookingNo LIKE @jobLike ESCAPE '\\'";
		params.jobLike = [sql.NVarChar(100), `${code.jobNumber}\\_%`];
	}

	const rows = await query(site, `
		SELECT TOP (${MAX_CONTENTS})
		       JC.JobBookingJobCardContentsID AS ContentID, JC.JobCardContentNo, JC.PlanContName,
		       ISNULL(JC.PlateQty, 0) AS PlateQty,
		       JB.JobBookingNo, JB.JobName, JB.JobBookingDate,
		       ISNULL(NULLIF(JB.ClientName, ''), LM.LedgerName) AS ClientName,
		       ISNULL(JB.IsClose, 0) AS IsClose, ISNULL(JB.IsCancel, 0) AS IsCancel,
		       MM.MachineId, MM.MachineName, MM.PlateLength, MM.PlateWidth,
		       ISS.Issued, MAIN.ContentID AS MainContentID, MAIN.ContentNo AS MainContentNo,
		       GANG.JobNos AS GangJobNos
		FROM dbo.JobBookingJobCardContents JC
		JOIN dbo.JobBookingJobCard JB ON JB.JobBookingID = JC.JobBookingID AND JB.CompanyID = JC.CompanyID
		LEFT JOIN dbo.JobOrderBooking JOB ON JOB.OrderBookingID = JB.OrderBookingID
		LEFT JOIN dbo.LedgerMaster LM ON LM.LedgerID = JOB.LedgerID
		LEFT JOIN dbo.MachineMaster MM ON MM.MachineId = JC.MachineID AND MM.CompanyID = JC.CompanyID
		OUTER APPLY (
			SELECT SUM(D.IssueQuantity) AS Issued
			FROM ${ISSUE_FROM}
			JOIN dbo.ItemMaster IM ON IM.ItemID = D.ItemID AND IM.CompanyID = D.CompanyID
			WHERE ${LIVE_ISSUE}
			  AND D.JobBookingJobCardContentsID = JC.JobBookingJobCardContentsID
			  AND IM.ItemSubGroupID = @plateSubGroup
		) ISS
		-- Same rule as usp_PlateIssue_Post: a ganged job prints from its main job's plates.
		OUTER APPLY (
			SELECT TOP (1) PC.JobBookingJobCardContentsID AS ContentID, PC.JobCardContentNo AS ContentNo
			FROM dbo.JobBookingJobCardGang G
			JOIN dbo.JobBookingJobCardContents PC
			  ON PC.JobBookingJobCardContentsID = G.PrimaryJobBookingJobCardContentsID AND PC.CompanyID = JC.CompanyID
			JOIN dbo.JobBookingJobCard PJ ON PJ.JobBookingID = PC.JobBookingID AND PJ.CompanyID = PC.CompanyID
			WHERE G.JobBookingJobCardContentsID = JC.JobBookingJobCardContentsID
			  AND G.PrimaryJobBookingJobCardContentsID <> JC.JobBookingJobCardContentsID
			  AND ISNULL(G.IsDeletedTransaction, 0) = 0
			  AND ISNULL(PC.IsDeletedTransaction, 0) = 0
			  AND ISNULL(PJ.IsDeletedTransaction, 0) = 0
			  AND ISNULL(PJ.IsCancel, 0) = 0
		) MAIN
		OUTER APPLY (
			SELECT STRING_AGG(CAST(G.JobBookingNo AS NVARCHAR(MAX)), ', ') AS JobNos
			FROM dbo.JobBookingJobCardGang G
			WHERE G.PrimaryJobBookingJobCardContentsID = JC.JobBookingJobCardContentsID
			  AND G.JobBookingJobCardContentsID <> JC.JobBookingJobCardContentsID
			  AND ISNULL(G.IsDeletedTransaction, 0) = 0
		) GANG
		WHERE JC.CompanyID = @companyId
		  AND ISNULL(JC.IsDeletedTransaction, 0) = 0
		  AND ISNULL(JB.IsDeletedTransaction, 0) = 0
		  AND ${where}
		ORDER BY JB.JobBookingDate DESC, JB.JobBookingID DESC, JC.JobBookingJobCardContentsID
	`, params);
	return rows.map(mapContent);
}

export function mapContent(r) {
	const planned = qty(r.PlateQty);
	const issued = qty(r.Issued);
	const cancelled = Boolean(r.IsCancel);
	const closed = Boolean(r.IsClose);
	const gangMain = r.MainContentID ? { contentId: r.MainContentID, contentNo: str(r.MainContentNo) } : null;
	return {
		contentId: r.ContentID,
		contentNo: str(r.JobCardContentNo),
		jobNo: str(r.JobBookingNo),
		jobName: str(r.JobName),
		jobDate: toIsoDate(r.JobBookingDate),
		clientName: str(r.ClientName),
		contentName: str(r.PlanContName),
		machineId: r.MachineId || null,
		machineName: str(r.MachineName),
		plateLength: num(r.PlateLength),
		plateWidth: num(r.PlateWidth),
		planned,
		issued,
		balance: Math.max(0, planned - issued),
		gangMain,
		gangJobNos: str(r.GangJobNos)?.split(', ') ?? [],
		blockedReason: cancelled ? 'This job is cancelled.'
			: closed ? 'This job is closed.'
				: gangMain ? `This job is ganged. Issue its plates against the main job ${gangMain.contentNo}.`
					: null,
	};
}

/**
 * Places plates are issued from: the stores that have held plates, each with
 * the floor its plates go to and the department they are booked to, which is
 * the one most of its plate issues of the last six months used.
 */
export async function plateStores({ site, companyId }) {
	const params = base(companyId);
	const [stores, floors, departments] = await Promise.all([
		query(site, `
			SELECT W.WarehouseName, MAX(USED.DepartmentID) AS DepartmentID
			FROM dbo.WarehouseMaster W
			OUTER APPLY (
				SELECT TOP (1) M.DepartmentID
				FROM dbo.ItemTransactionDetail D
				JOIN dbo.ItemTransactionMain M ON M.TransactionID = D.TransactionID
				JOIN dbo.ItemMaster IM ON IM.ItemID = D.ItemID AND IM.CompanyID = D.CompanyID
				JOIN dbo.WarehouseMaster W2 ON W2.WarehouseID = D.WarehouseID AND W2.CompanyID = D.CompanyID
				WHERE ${LIVE_ISSUE}
				  AND IM.ItemSubGroupID = @plateSubGroup
				  AND W2.WarehouseName = W.WarehouseName
				  AND M.VoucherDate >= DATEADD(MONTH, -6, GETDATE())
				  AND ISNULL(M.DepartmentID, 0) <> 0
				GROUP BY M.DepartmentID
				ORDER BY COUNT(*) DESC
			) USED
			WHERE W.CompanyID = @companyId
			  AND ISNULL(W.IsFloorWarehouse, 0) = 0
			  AND EXISTS (
				SELECT 1 FROM dbo.ItemTransactionDetail D
				JOIN dbo.ItemMaster IM ON IM.ItemID = D.ItemID AND IM.CompanyID = D.CompanyID
				WHERE D.WarehouseID = W.WarehouseID AND D.CompanyID = W.CompanyID
				  AND IM.ItemSubGroupID = @plateSubGroup
				  AND ISNULL(D.IsDeletedTransaction, 0) = 0
				  AND D.ReceiptQuantity > 0)
			GROUP BY W.WarehouseName
			ORDER BY W.WarehouseName
		`, params),
		query(site, `
			SELECT WarehouseID, WarehouseName, BinName
			FROM dbo.WarehouseMaster
			WHERE CompanyID = @companyId AND ISNULL(IsFloorWarehouse, 0) = 1
			  AND ISNULL(IsDeleted, 0) = 0 AND ISNULL(IsDeletedTransaction, 0) = 0
			ORDER BY WarehouseID
		`, { companyId: params.companyId }),
		query(site, `
			SELECT DepartmentID, DepartmentName
			FROM dbo.DepartmentMaster
			WHERE CompanyID = @companyId AND ISNULL(IsDeletedTransaction, 0) = 0
		`, { companyId: params.companyId }),
	]);
	return assembleStores(stores, floors, departments);
}

/** Pure. A store whose floor cannot be told is left out: nothing could be saved from it. */
export function assembleStores(stores, floors, departments) {
	const floorList = floors.map((f) => ({ warehouseId: f.WarehouseID, warehouseName: str(f.WarehouseName) }));
	const fallback = departments.find((d) => str(d.DepartmentName)?.toUpperCase() === DEFAULT_DEPARTMENT_NAME);
	return stores.flatMap((s) => {
		const floor = floorForStore(s.WarehouseName, floorList);
		const dept = departments.find((d) => d.DepartmentID === s.DepartmentID) ?? fallback;
		if (!floor || !dept) return [];
		return [{
			storeName: str(s.WarehouseName),
			floorWarehouseId: floor.warehouseId,
			floorName: floor.warehouseName,
			departmentId: dept.DepartmentID,
			departmentName: str(dept.DepartmentName),
		}];
	});
}

/** Plates in stock at a store, worked out from the transactions, likeliest for the job first. */
export async function platesInStock({ site, companyId, storeName, content }) {
	const rows = await query(site, `
		SELECT IM.ItemID, IM.ItemCode, IM.ItemName, IM.StockUnit, B.Stock, ISNULL(U.Times, 0) AS UsedOnMachine
		FROM (
			SELECT ItemID, SUM(BatchStock) AS Stock
			FROM (
				SELECT D.ItemID,
				       FLOOR(SUM(ISNULL(D.ReceiptQuantity, 0) - ISNULL(D.IssueQuantity, 0) - ISNULL(D.RejectedQuantity, 0)) + 0.0001) AS BatchStock
				FROM dbo.ItemTransactionDetail D
				JOIN dbo.ItemTransactionMain M ON M.TransactionID = D.TransactionID
				JOIN dbo.ItemMaster I2 ON I2.ItemID = D.ItemID AND I2.CompanyID = D.CompanyID
				JOIN dbo.WarehouseMaster W ON W.WarehouseID = D.WarehouseID AND W.CompanyID = D.CompanyID
				WHERE D.CompanyID = @companyId
				  AND I2.ItemSubGroupID = @plateSubGroup
				  AND W.WarehouseName = @storeName
				  AND ISNULL(W.IsFloorWarehouse, 0) = 0
				  AND ISNULL(D.IsDeletedTransaction, 0) = 0
				  AND ISNULL(D.IsCancelled, 0) = 0
				  AND ISNULL(M.IsDeletedTransaction, 0) = 0
				  AND M.VoucherID NOT IN (-8, -9, -11)
				GROUP BY D.ItemID, ISNULL(D.ParentTransactionID, 0), ISNULL(D.WarehouseID, 0), NULLIF(D.BatchNo, '')
			) G
			WHERE BatchStock > 0
			GROUP BY ItemID
		) B
		JOIN dbo.ItemMaster IM ON IM.ItemID = B.ItemID AND IM.CompanyID = @companyId
		OUTER APPLY (
			SELECT COUNT(*) AS Times
			FROM ${ISSUE_FROM}
			WHERE ${LIVE_ISSUE}
			  AND D.ItemID = B.ItemID
			  AND @machineId > 0 AND D.MachineID = @machineId
			  AND M.VoucherDate >= DATEADD(MONTH, -6, GETDATE())
		) U
		WHERE ISNULL(IM.IsDeletedTransaction, 0) = 0
	`, {
		...base(companyId),
		storeName: [sql.NVarChar(200), storeName],
		machineId: [sql.BigInt, content.machineId ?? 0],
	});
	return orderPlates(rows.map((r) => ({
		itemId: r.ItemID,
		itemCode: str(r.ItemCode),
		itemName: str(r.ItemName),
		stockUnit: str(r.StockUnit),
		stock: qty(r.Stock),
		usedOnMachine: r.UsedOnMachine,
	})), content);
}

/**
 * Plates issued to jobs: one row per voucher and plate. For one content, or for
 * a date range. Cancelled issues of this tool are included and marked; plates
 * the ERP issued to a job are included too, with no reason.
 */
export async function plateIssues({ site, companyId, contentId, from, to, transactionId }) {
	const params = base(companyId);
	const where = [];
	if (contentId) {
		where.push('D.JobBookingJobCardContentsID = @contentId');
		params.contentId = [sql.BigInt, contentId];
	}
	if (transactionId) {
		where.push('M.TransactionID = @transactionId');
		params.transactionId = [sql.BigInt, transactionId];
	}
	if (from) {
		where.push('M.VoucherDate >= @from AND M.VoucherDate < DATEADD(DAY, 1, @to)');
		params.from = [sql.Date, from];
		params.to = [sql.Date, to];
	}
	const rows = await query(site, `
		SELECT M.TransactionID, M.VoucherNo, M.VoucherDate, M.CreatedDate, UM.UserName,
		       ISNULL(M.IsDeletedTransaction, 0) AS IsCancelled, DU.UserName AS CancelledBy, M.DeletedDate,
		       IM.ItemID, IM.ItemName, SUM(D.IssueQuantity) AS Quantity,
		       JC.JobCardContentNo, JC.PlanContName, JB.JobBookingNo, JB.JobName,
		       ISNULL(NULLIF(JB.ClientName, ''), LM.LedgerName) AS ClientName, MM.MachineName,
		       PL.RequestId, PL.PlannedQty, PL.IssuedBefore, PL.ExtraQty, PL.ReasonCode, PL.ReasonRemark
		FROM dbo.ItemTransactionDetail D
		JOIN dbo.ItemTransactionMain M ON M.TransactionID = D.TransactionID
		JOIN dbo.ItemMaster IM ON IM.ItemID = D.ItemID AND IM.CompanyID = D.CompanyID
		JOIN dbo.JobBookingJobCardContents JC
		  ON JC.JobBookingJobCardContentsID = D.JobBookingJobCardContentsID AND JC.CompanyID = D.CompanyID
		JOIN dbo.JobBookingJobCard JB ON JB.JobBookingID = JC.JobBookingID AND JB.CompanyID = JC.CompanyID
		LEFT JOIN dbo.JobOrderBooking JOB ON JOB.OrderBookingID = JB.OrderBookingID
		LEFT JOIN dbo.LedgerMaster LM ON LM.LedgerID = JOB.LedgerID
		LEFT JOIN dbo.MachineMaster MM ON MM.MachineId = D.MachineID AND MM.CompanyID = D.CompanyID
		LEFT JOIN dbo.UserMaster UM ON UM.UserID = M.CreatedBy
		LEFT JOIN dbo.UserMaster DU ON DU.UserID = M.DeletedBy AND ISNULL(M.DeletedBy, 0) <> 0
		LEFT JOIN dbo.IssueTool_PostLog IL ON IL.TransactionID = M.TransactionID AND IL.IsDryRun = 0
		LEFT JOIN dbo.PlateIssue_Log PL ON PL.RequestId = IL.RequestId
		WHERE M.VoucherID = -19
		  AND M.CompanyID = @companyId
		  AND IM.ItemSubGroupID = @plateSubGroup
		  AND ISNULL(D.IsCancelled, 0) = 0
		  AND (ISNULL(M.IsDeletedTransaction, 0) = 1 OR ISNULL(D.IsDeletedTransaction, 0) = 0)
		  AND (ISNULL(M.IsDeletedTransaction, 0) = 0 OR PL.RequestId IS NOT NULL)
		  AND ${where.join(' AND ')}
		GROUP BY M.TransactionID, M.VoucherNo, M.VoucherDate, M.CreatedDate, UM.UserName,
		       ISNULL(M.IsDeletedTransaction, 0), DU.UserName, M.DeletedDate, IM.ItemID, IM.ItemName,
		       JC.JobCardContentNo, JC.PlanContName, JB.JobBookingNo, JB.JobName,
		       ISNULL(NULLIF(JB.ClientName, ''), LM.LedgerName), MM.MachineName,
		       PL.RequestId, PL.PlannedQty, PL.IssuedBefore, PL.ExtraQty, PL.ReasonCode, PL.ReasonRemark
		ORDER BY M.TransactionID DESC
	`, params);
	return rows.map((r) => ({
		transactionId: r.TransactionID,
		voucherNo: str(r.VoucherNo),
		voucherDate: toIsoDate(r.VoucherDate),
		issuedAt: toLocalDateTime(r.CreatedDate),
		issuedBy: str(r.UserName),
		jobNo: str(r.JobBookingNo),
		contentNo: str(r.JobCardContentNo),
		contentName: str(r.PlanContName),
		jobName: str(r.JobName),
		clientName: str(r.ClientName),
		machineName: str(r.MachineName),
		itemName: str(r.ItemName),
		quantity: qty(r.Quantity),
		planned: r.PlannedQty ?? null,
		issuedBefore: r.IssuedBefore ?? null,
		extra: r.ExtraQty ?? null,
		reasonCode: str(r.ReasonCode),
		reason: reasonLabel(str(r.ReasonCode)),
		reasonRemark: str(r.ReasonRemark),
		cancelled: Boolean(r.IsCancelled),
		cancelledBy: r.IsCancelled ? str(r.CancelledBy) : null,
		cancelledAt: r.IsCancelled ? toLocalDateTime(r.DeletedDate) : null,
		fromThisTool: Boolean(r.RequestId),
	}));
}

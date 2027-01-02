/** Issuing and cancelling plates. */

import { execute, sql } from '../issue-tool/db.js';
import { ApiError } from '../issue-tool/errors.js';
import { todayInKolkata } from '../issue-tool/dates.js';
import { deleteIssue, interpretPostResult, refreshStockForTransaction } from '../issue-tool/services/issues.js';
import { PLATE_POST_PROC, plateWritesEnabled, reasonLabel } from './config.js';
import { plateIssues, plateStores } from './queries.js';

/**
 * One plate issue at a time per plant, so two people issuing to the same job
 * cannot both pass the job card limit. In memory: the backend is one instance.
 */
const queues = new Map();
export function oneAtATime(key, work) {
	const run = (queues.get(key) ?? Promise.resolve()).then(work);
	queues.set(key, run.catch(() => {}));
	return run;
}

export async function issuePlates({ site, companyId, erpUserId, body }) {
	const store = (await plateStores({ site, companyId })).find((s) => s.storeName === body.storeName);
	if (!store) throw new ApiError(400, 'UNKNOWN_STORE', 'Choose where the plates are issued from.');

	const allowWrites = plateWritesEnabled();
	const result = await oneAtATime(site, () => execute(site, PLATE_POST_PROC, {
		CompanyID: [sql.Int, companyId],
		UserID: [sql.Int, erpUserId],
		VoucherDate: [sql.Date, todayInKolkata()],
		JobContentID: [sql.BigInt, body.contentId],
		ItemID: [sql.BigInt, body.itemId],
		Quantity: [sql.Int, body.quantity],
		StoreName: [sql.NVarChar(200), store.storeName],
		FloorWarehouseID: [sql.BigInt, store.floorWarehouseId],
		DepartmentID: [sql.BigInt, store.departmentId],
		ReasonCode: [sql.VarChar(30), body.reasonCode ?? null],
		ReasonText: [sql.NVarChar(100), reasonLabel(body.reasonCode)],
		ReasonRemark: [sql.NVarChar(300), body.reasonRemark || null],
		RequestID: [sql.UniqueIdentifier, body.requestId],
		PayloadJson: [sql.NVarChar(sql.MAX), JSON.stringify({ tool: 'plate-issue', ...body })],
		DryRun: [sql.Bit, allowWrites ? 0 : 1],
	}));

	const saved = interpretPostResult(result.recordsets, { dryRunReason: allowWrites ? null : 'WRITES_DISABLED' });
	if (saved.dryRun) return { status: 'DRY_RUN', dryRun: true, quantity: body.quantity };

	let stockRefreshFailed = false;
	if (!saved.replayed) {
		stockRefreshFailed = !(await refreshStockForTransaction({ site, companyId, transactionId: saved.transactionId })).ok;
	}
	return {
		status: 'POSTED',
		dryRun: false,
		replayed: saved.replayed,
		transactionId: saved.transactionId,
		voucherNo: saved.voucherNo,
		quantity: body.quantity,
		stockRefreshFailed,
	};
}

/** Cancels a voucher this tool made. Others are cancelled where they were made. */
export async function cancelPlateIssue({ site, companyId, erpUserId, transactionId }) {
	const [issue] = await plateIssues({ site, companyId, transactionId });
	if (!issue?.fromThisTool) {
		throw new ApiError(404, 'UNKNOWN_ISSUE', 'This plate issue was not made in this tool, so it cannot be cancelled here.');
	}
	const r = await deleteIssue({ site, companyId, erpUserId, transactionId, allowWrites: plateWritesEnabled() });
	return { status: r.status, dryRun: r.dryRun, voucherNo: r.voucherNo, stockRefreshFailed: Boolean(r.stockRefreshFailed) };
}

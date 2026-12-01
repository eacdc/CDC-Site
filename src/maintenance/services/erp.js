/**
 * Read-only lookups in the IndusEnterprise machine master.
 *
 * The module never writes to the ERP (plan, Decisions: no connection for
 * purchase). It only reads MachineMaster so a register machine can carry the
 * ERP MachineID that production is booked under.
 *
 * Panchla's machines sit in the Kolkata database next to the old Tangra
 * machines; those are flagged so the sheet can leave them out by default.
 */

import { getPool, sql } from '../../db.js';
import { PLANTS } from '../config.js';
import { ApiError } from '../errors.js';

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

/** ERP rows that are process buckets rather than one physical machine. */
const NOT_A_MACHINE = /outsourc|separate gang/i;
const OLD_SITE = /tangra|pangra/i;

export function classifyErpMachine(name) {
	if (OLD_SITE.test(name)) return 'old-site';
	if (NOT_A_MACHINE.test(name)) return 'not-a-machine';
	return 'machine';
}

export async function erpMachines(plant) {
	const site = PLANTS[plant]?.erpSite;
	if (!site) throw new ApiError(400, 'VALIDATION_FAILED', 'Unknown plant.');
	const hit = cache.get(plant);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;

	let result;
	try {
		const pool = await getPool(site);
		result = await pool.request()
			.input('companyId', sql.Int, 2)
			.query(`
				SELECT M.MachineId, M.MachineName, M.MachineCode, M.MachineType,
				       D.DepartmentName,
				       (SELECT MAX(PE.FromTime) FROM dbo.ProductionEntry PE WHERE PE.MachineID = M.MachineId) AS LastProduction
				FROM dbo.MachineMaster M
				LEFT JOIN dbo.DepartmentMaster D ON D.DepartmentID = M.DepartmentID AND D.CompanyID = M.CompanyID
				WHERE M.CompanyID = @companyId
				  AND ISNULL(M.IsDeletedTransaction, 0) = 0
				  AND ISNULL(M.IsBlocked, 0) = 0
				ORDER BY D.DepartmentName, M.MachineName`);
	} catch (err) {
		console.error('[maintenance] ERP machine lookup failed:', err.message);
		throw new ApiError(502, 'ERP_UNAVAILABLE', 'Could not read the ERP machine list just now. Try again in a minute.');
	}
	const rows = result.recordset.map((r) => {
		const name = String(r.MachineName ?? '').trim();
		return {
			erpMachineId: Number(r.MachineId),
			name,
			code: String(r.MachineCode ?? '').trim(),
			erpType: String(r.MachineType ?? '').trim(),
			department: String(r.DepartmentName ?? '').trim(),
			lastProduction: r.LastProduction ? new Date(r.LastProduction).toISOString().slice(0, 10) : null,
			category: classifyErpMachine(name),
		};
	});
	cache.set(plant, { at: Date.now(), rows });
	return rows;
}

export async function erpMachineById(plant, erpMachineId) {
	const rows = await erpMachines(plant);
	return rows.find((r) => r.erpMachineId === Number(erpMachineId)) || null;
}

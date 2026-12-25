/**
 * Links orders to the job cards of the ERP (IndusEnterprise), read-only.
 *
 * Two keys, both written by prepress on the order:
 *   - the job code "1234-1": job card number 1234 (content 1) of the
 *     financial year of the order date, ERP JobBookingNo "J01234_26_27";
 *   - the MIS number "12345": the product code the ERP prints on every job
 *     card of that product (JobBookingJobCard.RefProductMasterCode). A die is
 *     usually written with MIS numbers only, so its job card is the one of
 *     that product booked closest to the order date.
 *
 * A product booked on a sales order whose job card is not made yet is found
 * through the sales order line (JobOrderBookingDetails -> ProductMaster, whose
 * RefProductMasterCode is the MIS number): if that line is closer to the order
 * date than any job card of the product, the order is linked to the sales order.
 *
 * The ERP starts in April 2025, so older orders are marked "before the ERP".
 * The result is stored on the order as `erp`:
 *   { status, jobs: [...], sales_orders: [...], mis_checked, product_jobs, checked_at, error }
 *   status: job (a job card found), sales_order (only a sales order, no job card
 *   yet), product (the product is in the ERP but nothing near the order date),
 *   not_found, no_numbers, before_erp, error.
 *
 * Tests swap the ERP for a fake with setErpSource().
 */

import { db } from './db.js';

export const ERP_START = '2025-04-01';
const NEAR_DAYS = 90; // a job card this close to the order date is the job the tool was ordered for
const PLANT_DB = { kolkata: 'KOL', ahmedabad: 'AHM' };
const COMPANY_ID = 2; // job data sits under CompanyID 2 in both ERP databases

// ---------------------------------------------------------------- reading the codes

/** Financial year of a date: '2026-12-01' -> '2026-2027', '2026-03-10' -> '2025-2026'. */
export function fyearOf(isoDate) {
	const y = Number(isoDate.slice(0, 4));
	const start = Number(isoDate.slice(5, 7)) >= 4 ? y : y - 1;
	return `${start}-${start + 1}`;
}

/** The job numbers of an order: its job code and the other jobs it is for (more_job_codes). */
export function jobCodesOf(o) {
	return [o?.job_code, ...(o?.more_job_codes || [])].map((x) => String(x ?? '').trim()).filter(Boolean);
}

export function previousFyear(fy) {
	const s = Number(fy.slice(0, 4)) - 1;
	return `${s}-${s + 1}`;
}

/**
 * '1234-1' -> { no: 1234, content: 1 }; the ERP's own job card number
 * 'J01234_26_27' or 'J01234/26-27' (the ERP writes both) -> { no: 1234, content: null,
 * fyear: '2026-2027' }; anything else -> null.
 */
export function parseJobCode(code) {
	const text = String(code ?? '');
	const full = /^\s*J?0*(\d{1,6})[_/](\d{2})[_-](\d{2})\s*$/i.exec(text);
	if (full) return { no: Number(full[1]), content: null, fyear: `20${full[2]}-20${full[3]}` };
	const m = /^\s*J?0*(\d{1,6})(?:[-_ /](\d{1,2}))?\s*$/i.exec(text);
	return m ? { no: Number(m[1]), content: m[2] ? Number(m[2]) : null } : null;
}

/** A typed range of whole job numbers, '1201-1204' or 'J1201 to J1204' -> each number. Anything else ('1234-1') -> itself. */
export function expandJobRange(code) {
	const m = /^\s*J?0*(\d{3,6})\s*(?:-|to)\s*J?0*(\d{3,6})\s*$/i.exec(String(code ?? ''));
	const [from, to] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
	if (to <= from || to - from > 30) return [code];
	return Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
}

/** The job card keys to look a job code up by: its own year, else the order's year and the one before. */
export function jobKeys(code, date) {
	if (code.fyear) return [`${code.no}|${code.fyear}`];
	const fy = fyearOf(date);
	return [`${code.no}|${fy}`, `${code.no}|${previousFyear(fy)}`];
}

/**
 * MIS numbers of an order: the ones stored on it plus ranges written in the
 * description, which the register import keeps as one number
 * ('MIS_4105-10' is 4105 to 4110; 'DIE_25_4613-18_...' is 4613 to 4618).
 */
export function misNumbersOf(order) {
	const out = new Set((order.mis_numbers || []).map((x) => String(x).trim().toUpperCase()).filter(Boolean));
	const text = String(order.description || '');
	const ranges = [];
	// a number must end at a separator, so a size like 180X170X130 after the MIS numbers is not read as one
	for (const m of text.matchAll(/MIS[_\s-]*((?:\d{3,6}(?:-\d{1,4})?(?=[_\s&,]|$)[_\s&,]*)+)/gi)) ranges.push(m[1]);
	const die = /^\s*DIE[_\-\s]*\d+_(\d{3,6}-\d{2,4})_/i.exec(text);
	if (die) ranges.push(die[1]);
	for (const seg of ranges) {
		for (const m of seg.matchAll(/(\d{3,6})(?:-(\d{1,4}))?/g)) {
			const first = m[1];
			out.add(first);
			if (!m[2] || m[2].length < 2 || m[2].length >= first.length) continue; // '1234-1' is a job code, not a range
			const last = Number(first.slice(0, first.length - m[2].length) + m[2]);
			if (last > Number(first) && last - Number(first) <= 30) {
				for (let n = Number(first) + 1; n <= last; n++) out.add(String(n));
			}
		}
	}
	return [...out].filter((x) => /^\d{3,}$/.test(x));
}

// ---------------------------------------------------------------- the ERP

async function sqlSource() {
	if (!process.env.DB_SERVER && !process.env.DB_HOST) throw new Error('the ERP connection (DB_SERVER) is not set up');
	const { getPool, sql } = await import('../db.js');
	const cols = `J.JobBookingID AS id, J.JobBookingNo AS job_no, J.MaxJobBookingNo AS no, J.FYear AS fyear,
		CONVERT(char(10), J.JobBookingDate, 23) AS job_date, J.ClientName AS client, J.JobName AS job_name,
		J.RefProductMasterCode AS mis, J.OrderQuantity AS qty, ISNULL(J.IsCancel, 0) AS cancelled, ISNULL(J.IsClose, 0) AS closed`;
	const where = `ISNULL(J.IsDeletedTransaction, 0) = 0 AND J.CompanyID = ${COMPANY_ID}`;
	const run = async (plant, query, list) => {
		const key = PLANT_DB[plant];
		if (!key || !list.length) return [];
		const pool = await getPool(key);
		const r = await pool.request().input('list', sql.NVarChar(sql.MAX), list.join(',')).query(query);
		return r.recordset.map((x) => ({ ...x, plant }));
	};
	return {
		/** keys: ['1234|2026-2027', ...] */
		jobsByNumber: (plant, keys) => run(plant, `SELECT ${cols} FROM JobBookingJobCard J
			JOIN (SELECT TRY_CAST(LEFT(value, CHARINDEX('|', value) - 1) AS INT) AS no, SUBSTRING(value, CHARINDEX('|', value) + 1, 20) AS fyear
				FROM STRING_SPLIT(@list, ',')) K ON K.no = J.MaxJobBookingNo AND K.fyear = J.FYear
			WHERE ${where}`, keys),
		jobsByMis: (plant, mis) => run(plant, `SELECT ${cols} FROM JobBookingJobCard J
			WHERE ${where} AND J.RefProductMasterCode IN (SELECT value FROM STRING_SPLIT(@list, ','))`, mis),
		/** The ERP's clients (ledgers under Sundry Debtors). */
		clients: (plant) => run(plant, `SELECT DISTINCT LTRIM(RTRIM(L.LedgerName)) AS name FROM LedgerMaster L
			WHERE L.LedgerGroupID = 1 AND L.CompanyID = ${COMPANY_ID} AND ISNULL(L.IsDeletedTransaction, 0) = 0 AND ISNULL(L.LedgerName, '') <> ''
				AND '1' IN (SELECT value FROM STRING_SPLIT(@list, ','))`, ['1']),
		/** The products of a client (by its ledger name), newest first, with their MIS numbers. */
		productsOf: (plant, client) => run(plant, `SELECT TOP 1000 LTRIM(RTRIM(P.JobName)) AS name, P.RefProductMasterCode AS mis
			FROM ProductMaster P JOIN LedgerMaster L ON L.LedgerID = P.LedgerID
			WHERE P.CompanyID = ${COMPANY_ID} AND ISNULL(P.IsDeletedTransaction, 0) = 0 AND ISNULL(P.JobName, '') <> ''
				AND LTRIM(RTRIM(L.LedgerName)) = (SELECT TOP 1 value FROM STRING_SPLIT(@list, CHAR(31)))
			ORDER BY P.ProductMasterID DESC`, [client]),
		/** The job names on a client's job cards, newest first: commercial jobs are not in the product master. */
		jobNamesOf: (plant, client) => run(plant, `SELECT TOP 500 LTRIM(RTRIM(J.JobName)) AS name, MAX(J.RefProductMasterCode) AS mis
			FROM JobBookingJobCard J
			WHERE ${where} AND ISNULL(J.IsCancel, 0) = 0 AND ISNULL(J.JobName, '') <> ''
				AND LTRIM(RTRIM(J.ClientName)) = (SELECT TOP 1 value FROM STRING_SPLIT(@list, CHAR(31)))
			GROUP BY LTRIM(RTRIM(J.JobName)) ORDER BY MAX(J.JobBookingID) DESC`, [client]),
		/**
		 * Type-ahead on the order form: products whose MIS number starts with the
		 * typed digits, each with its latest job card and an open sales order not
		 * yet on a job card. list: [digits]
		 */
		searchMis: (plant, list) => run(plant, `SELECT TOP 25 LTRIM(RTRIM(P.RefProductMasterCode)) AS mis, LTRIM(RTRIM(P.JobName)) AS product,
				LTRIM(RTRIM(L.LedgerName)) AS client, J.JobBookingNo AS job_no, CONVERT(char(10), J.JobBookingDate, 23) AS job_date,
				ISNULL(J.IsClose, 0) AS closed, S.SalesOrderNo AS so_no, CONVERT(char(10), S.OrderBookingDate, 23) AS so_date
			FROM ProductMaster P LEFT JOIN LedgerMaster L ON L.LedgerID = P.LedgerID
			OUTER APPLY (SELECT TOP 1 J.JobBookingNo, J.JobBookingDate, J.IsClose FROM JobBookingJobCard J
				WHERE J.CompanyID = ${COMPANY_ID} AND ISNULL(J.IsDeletedTransaction, 0) = 0 AND ISNULL(J.IsCancel, 0) = 0
					AND J.RefProductMasterCode = P.RefProductMasterCode ORDER BY J.JobBookingDate DESC, J.JobBookingID DESC) J
			OUTER APPLY (SELECT TOP 1 D.SalesOrderNo, D.OrderBookingDate FROM JobOrderBookingDetails D
				WHERE D.ProductMasterID = P.ProductMasterID AND D.CompanyID = ${COMPANY_ID} AND ISNULL(D.IsDeletedTransaction, 0) = 0 AND ISNULL(D.IsOrderClose, 0) = 0
					AND NOT EXISTS (SELECT 1 FROM JobBookingJobCard X WHERE X.OrderBookingDetailsID = D.OrderBookingDetailsID
						AND X.CompanyID = ${COMPANY_ID} AND ISNULL(X.IsDeletedTransaction, 0) = 0)
				ORDER BY D.OrderBookingDate DESC) S
			WHERE P.CompanyID = ${COMPANY_ID} AND ISNULL(P.IsDeletedTransaction, 0) = 0
				AND P.RefProductMasterCode LIKE (SELECT TOP 1 value FROM STRING_SPLIT(@list, ',')) + '%'
			ORDER BY P.RefProductMasterCode, P.ProductMasterID DESC`, list),
		/** Type-ahead: job cards whose number starts with the typed digits, in these financial years. list: [digits, fyear, ...] */
		searchJobs: (plant, list) => run(plant, `SELECT TOP 15 ${cols} FROM JobBookingJobCard J
			WHERE ${where} AND ISNULL(J.IsCancel, 0) = 0
				AND J.FYear IN (SELECT value FROM STRING_SPLIT(@list, ',') WHERE value LIKE '%-%')
				AND CAST(J.MaxJobBookingNo AS varchar(20)) LIKE (SELECT TOP 1 value FROM STRING_SPLIT(@list, ',') WHERE value NOT LIKE '%-%') + '%'
			ORDER BY CASE WHEN CAST(J.MaxJobBookingNo AS varchar(20)) = (SELECT TOP 1 value FROM STRING_SPLIT(@list, ',') WHERE value NOT LIKE '%-%') THEN 0 ELSE 1 END,
				J.FYear DESC, J.MaxJobBookingNo`, list),
		/** Open sales order lines of these products that have no job card yet. */
		salesOrdersByMis: (plant, mis) => run(plant, `SELECT D.OrderBookingDetailsID AS id, D.SalesOrderNo AS so_no,
				CONVERT(char(10), D.OrderBookingDate, 23) AS so_date, L.LedgerName AS client, D.JobName AS job_name,
				P.RefProductMasterCode AS mis, D.OrderQuantity AS qty
			FROM JobOrderBookingDetails D
			JOIN ProductMaster P ON P.ProductMasterID = D.ProductMasterID
			LEFT JOIN LedgerMaster L ON L.LedgerID = D.LedgerID
			WHERE D.CompanyID = ${COMPANY_ID} AND ISNULL(D.IsDeletedTransaction, 0) = 0 AND ISNULL(D.IsOrderClose, 0) = 0
				AND P.RefProductMasterCode IN (SELECT value FROM STRING_SPLIT(@list, ','))
				AND NOT EXISTS (SELECT 1 FROM JobBookingJobCard J WHERE J.OrderBookingDetailsID = D.OrderBookingDetailsID
					AND J.CompanyID = ${COMPANY_ID} AND ISNULL(J.IsDeletedTransaction, 0) = 0)`, mis),
	};
}

let source = null;

/** For tests: { jobsByNumber(plant, keys), jobsByMis(plant, mis) }, or null for the real ERP. */
export function setErpSource(s) {
	source = s;
}

async function erp() {
	return source || (source = await sqlSource());
}

// ---------------------------------------------------------------- matching

const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

function jobView(j, how) {
	return {
		plant: j.plant, job_booking_id: Number(j.id), job_no: String(j.job_no || '').trim(), job_date: j.job_date,
		client: j.client || null, job_name: j.job_name || null, mis: j.mis && j.mis !== '0' ? String(j.mis) : null,
		qty: j.qty == null ? null : Number(j.qty), status: j.cancelled ? 'cancelled' : j.closed ? 'closed' : 'open', matched_by: how,
	};
}

function soView(x) {
	return {
		plant: x.plant, so_line_id: Number(x.id), so_no: String(x.so_no || '').trim(), so_date: x.so_date, client: x.client || null,
		job_name: x.job_name ? String(x.job_name).trim() : null, mis: x.mis ? String(x.mis).trim() : null, qty: x.qty == null ? null : Number(x.qty),
	};
}

/** What an order is linked to, from the job cards (and sales orders without one) fetched for its numbers. Pure, for tests. */
export function matchOrder(order, byNumber, byMis, soByMis = new Map()) {
	const date = order.order_date;
	const none = { jobs: [], sales_orders: [], mis_checked: [], product_jobs: 0 };
	if (!date || date < ERP_START) return { status: 'before_erp', ...none };
	const codes = jobCodesOf(order).map(parseJobCode).filter(Boolean);
	const mis = misNumbersOf(order);
	if (!codes.length && !mis.length) return { status: 'no_numbers', ...none };

	const jobs = [];
	for (const code of codes) {
		const hit = jobKeys(code, date).map((k) => byNumber.get(k)).find(Boolean);
		if (hit && !jobs.some((j) => j.job_booking_id === Number(hit.id))) jobs.push(jobView(hit, 'job_code'));
	}
	let productJobs = 0;
	const salesOrders = [];
	for (const m of mis) {
		const cards = (byMis.get(m) || []).filter((j) => !j.cancelled);
		const sos = soByMis.get(m) || [];
		productJobs += cards.length;
		if (jobs.some((j) => j.mis === m)) continue;
		// the nearest to the order date of the product's job cards and its sales orders without one
		const options = [...cards.map((j) => ({ d: j.job_date, job: j })), ...sos.map((x) => ({ d: x.so_date, so: x }))];
		if (!options.length) continue;
		const nearest = options.reduce((a, b) => (days(b.d, date) < days(a.d, date) ? b : a));
		if (days(nearest.d, date) > NEAR_DAYS) continue;
		if (nearest.job && !jobs.some((j) => j.job_booking_id === Number(nearest.job.id))) jobs.push(jobView(nearest.job, 'mis'));
		if (nearest.so && !salesOrders.some((x) => x.so_line_id === Number(nearest.so.id))) salesOrders.push(soView(nearest.so));
	}
	jobs.sort((a, b) => a.job_date.localeCompare(b.job_date));
	const status = jobs.length ? 'job' : salesOrders.length ? 'sales_order' : productJobs || [...soByMis.values()].some((x) => x.length) ? 'product' : 'not_found';
	return { status, jobs, sales_orders: salesOrders, mis_checked: mis, product_jobs: productJobs };
}

/** Fetches the job cards for many orders in a few queries, and matches each order. */
export async function linkOrders(orders) {
	const src = await erp();
	const want = {}; // plant -> { keys:Set, mis:Set }
	for (const o of orders) {
		if (!o.order_date || o.order_date < ERP_START) continue;
		const w = (want[o.plant || 'kolkata'] ||= { keys: new Set(), mis: new Set() });
		for (const code of jobCodesOf(o).map(parseJobCode).filter(Boolean)) for (const k of jobKeys(code, o.order_date)) w.keys.add(k);
		for (const m of misNumbersOf(o)) w.mis.add(m);
	}
	const found = {};
	for (const [plant, w] of Object.entries(want)) {
		const byNumber = new Map();
		const byMis = new Map();
		const soByMis = new Map();
		const keys = [...w.keys];
		const mis = [...w.mis];
		for (let i = 0; i < keys.length; i += 800) {
			for (const j of await src.jobsByNumber(plant, keys.slice(i, i + 800))) byNumber.set(`${j.no}|${j.fyear}`, j);
		}
		for (let i = 0; i < mis.length; i += 800) {
			for (const j of await src.jobsByMis(plant, mis.slice(i, i + 800))) {
				const k = String(j.mis).trim();
				byMis.set(k, [...(byMis.get(k) || []), j]);
			}
			for (const x of src.salesOrdersByMis ? await src.salesOrdersByMis(plant, mis.slice(i, i + 800)) : []) {
				const k = String(x.mis).trim();
				soByMis.set(k, [...(soByMis.get(k) || []), x]);
			}
		}
		found[plant] = { byNumber, byMis, soByMis };
	}
	const none = { byNumber: new Map(), byMis: new Map(), soByMis: new Map() };
	return orders.map((o) => {
		const f = found[o.plant || 'kolkata'] || none;
		return matchOrder(o, f.byNumber, f.byMis, f.soByMis);
	});
}

/** Link the given orders and store the result on each. Never throws: an ERP failure is stored as status "error". */
export async function linkAndStore(orders) {
	const now = new Date();
	let results;
	try {
		results = await linkOrders(orders);
	} catch (e) {
		const error = `The ERP could not be read: ${e.message}`;
		results = orders.map(() => ({ status: 'error', jobs: [], sales_orders: [], mis_checked: [], product_jobs: 0, error }));
	}
	const ops = orders.map((o, i) => ({ updateOne: { filter: { _id: o._id }, update: { $set: { erp: { ...results[i], checked_at: now } } } } }));
	if (ops.length) await db().collection('orders').bulkWrite(ops, { ordered: false });
	return results;
}

const CLIENTS_FOR_MS = 10 * 60 * 1000;
const clientCache = new Map(); // plant -> { at, names }

/**
 * Clients for the order form's list: the ERP's clients and the names already
 * written on orders (a client new to the ERP is typed once and then offered).
 * The ERP part is kept for ten minutes. An unreachable ERP leaves the portal's names.
 */
export async function clientList(plant = 'kolkata') {
	const fromOrders = await db().collection('orders').distinct('client', { client: { $nin: [null, ''] } });
	let erpNames = [];
	try {
		const hit = clientCache.get(plant);
		if (hit && Date.now() - hit.at < CLIENTS_FOR_MS) erpNames = hit.names;
		else {
			const src = await erp();
			erpNames = src.clients ? (await src.clients(plant)).map((x) => x.name) : [];
			clientCache.set(plant, { at: Date.now(), names: erpNames });
		}
	} catch {
		erpNames = [];
	}
	const seen = new Map();
	for (const n of [...erpNames, ...fromOrders]) {
		const name = String(n || '').trim().replace(/\s+/g, ' ');
		if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
	}
	return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** For tests: forget the cached client list. */
export function clearClientCache() {
	clientCache.clear();
}

/** A client's products: the ERP's (with MIS numbers; the names on its job cards for a client with none) and the product names already written on that client's orders. */
export async function productList(plant = 'kolkata', client) {
	const name = String(client || '').trim();
	if (!name) return [];
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
	const rx = new RegExp(`^\\s*${escaped}\\s*$`, 'i');
	const fromOrders = await db().collection('orders').aggregate([
		{ $match: { client: rx, product: { $nin: [null, ''] } } },
		{ $sort: { order_date: -1 } },
		{ $group: { _id: { $toUpper: '$product' }, name: { $first: '$product' }, mis: { $first: { $arrayElemAt: ['$mis_numbers', 0] } } } },
		{ $limit: 500 },
	]).toArray();
	let erpRows = [];
	try {
		const src = await erp();
		erpRows = src.productsOf ? await src.productsOf(plant, name) : [];
		if (!erpRows.length && src.jobNamesOf) erpRows = await src.jobNamesOf(plant, name);
	} catch {
		erpRows = [];
	}
	const seen = new Map();
	for (const p of [...erpRows.map((x) => ({ name: x.name, mis: x.mis, source: 'erp' })), ...fromOrders.map((x) => ({ name: x.name, mis: x.mis, source: 'portal' }))]) {
		const n = String(p.name || '').trim().replace(/\s+/g, ' ');
		const mis = p.mis && /^\d{3,}$/.test(String(p.mis).trim()) ? String(p.mis).trim() : null;
		if (n && !seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), { name: n, mis, source: p.source });
	}
	return [...seen.values()];
}

/**
 * The order form's type-ahead, from the third character typed:
 *   field 'mis' -> products whose MIS number starts with it (one row per MIS, product and client),
 *                  with the latest job card and any sales order not yet on a job card;
 *   field 'job' -> job cards whose number starts with it, in the order date's
 *                  financial year and the one before ('J01234_26_27' looks in 26-27 only).
 * Rows: { mis, product, client, job_no, job_date, job_status, so_no, so_date }. An empty list: not in the ERP.
 */
export async function searchErp({ plant = 'kolkata', field, q, date }) {
	const text = String(q || '').trim();
	const src = await erp();
	if (field === 'mis') {
		const digits = text.replace(/\D/g, '');
		if (digits.length < 3 || !src.searchMis) return [];
		const seen = new Set();
		const out = [];
		for (const r of await src.searchMis(plant, [digits])) {
			const row = {
				mis: String(r.mis || '').trim(), product: r.product ? String(r.product).trim() : null, client: r.client ? String(r.client).trim() : null,
				job_no: r.job_no ? String(r.job_no).trim() : null, job_date: r.job_date || null, job_status: r.job_no ? (r.closed ? 'closed' : 'open') : null,
				so_no: r.so_no ? String(r.so_no).trim() : null, so_date: r.so_date || null,
			};
			const key = `${row.mis}|${row.product}|${row.client}`.toLowerCase();
			if (!row.mis || seen.has(key)) continue;
			seen.add(key);
			out.push(row);
		}
		return out.slice(0, 15);
	}
	if (field === 'job') {
		const full = /^\s*J?0*(\d{1,6})[_/](\d{2})[_-](\d{2})\s*$/i.exec(text);
		const m = full || /^\s*J?0*(\d{1,6})/i.exec(text);
		if (!m || text.length < 3 || !src.searchJobs) return [];
		const fy = fyearOf(date || new Date().toISOString().slice(0, 10));
		const years = full ? [`20${full[2]}-20${full[3]}`] : [fy, previousFyear(fy)];
		const rows = await src.searchJobs(plant, [m[1], ...years]);
		return rows.map((j) => {
			const v = jobView(j, 'job_code');
			return { mis: v.mis && v.mis !== '-' ? v.mis : null, product: v.job_name, client: v.client, job_no: v.job_no, job_date: v.job_date,
				job_status: v.status, so_no: null, so_date: null };
		});
	}
	return [];
}

/** Job cards for the order form: by job code (in the financial year of the date) or by MIS number. */
export async function lookupJobs({ plant = 'kolkata', code, mis, date }) {
	const src = await erp();
	const d = date || new Date().toISOString().slice(0, 10);
	if (code) {
		const c = parseJobCode(code);
		if (!c) return [];
		const rows = await src.jobsByNumber(plant, jobKeys(c, d));
		return rows.sort((a, b) => String(b.job_date).localeCompare(String(a.job_date))).map((j) => jobView(j, 'job_code'));
	}
	const list = misNumbersOf({ mis_numbers: String(mis || '').split(/[,\s&/]+/) });
	if (!list.length) return [];
	const rows = (await src.jobsByMis(plant, list)).filter((j) => !j.cancelled);
	const jobs = rows.sort((a, b) => String(b.job_date).localeCompare(String(a.job_date))).slice(0, 20).map((j) => jobView(j, 'mis'));
	// sales orders of the product with no job card yet, listed first as the newest
	const sos = src.salesOrdersByMis ? await src.salesOrdersByMis(plant, list) : [];
	const pending = sos.map(soView).sort((a, b) => b.so_date.localeCompare(a.so_date)).map((x) => ({
		plant: x.plant, job_booking_id: null, so_line_id: x.so_line_id, job_no: x.so_no, job_date: x.so_date, client: x.client, job_name: x.job_name,
		mis: x.mis, qty: x.qty, status: 'sales_order', matched_by: 'mis',
	}));
	return [...pending, ...jobs];
}

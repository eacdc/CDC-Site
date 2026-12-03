/**
 * Stock of parts, per plant (Manu, 3 Dec 2026).
 *
 * Only parts are kept in stock: lines of Spare Part and Electronics POs, and
 * of Chemical / General Goods POs with "Add to stock" ticked. Every change is
 * a move (mt_stock_moves) with a signed quantity:
 *
 *   opening  the physical count when stock starts (from 3 Dec 2026)
 *   in       a goods receipt against a stock PO (mt_grns); the PO line's
 *            received quantity goes up. Submitting a bill makes one for its
 *            stock PO lines (a bill means the goods came); Receive goods is
 *            for goods that come before their bill.
 *   out      a part issued from the store: against a ticket (used on that
 *            ticket's machine), or without one, for a machine or a purpose
 *   adjust   a correction after a count, with a reason
 *
 * A part's balance is the sum of its moves not cancelled, and can never go
 * below zero: an issue or an undo that would take it there is refused. The
 * register for a period gives per part: opening, in, out, adjust, closing.
 */

import ExcelJS from 'exceljs';
import { ready, StockMove, Grn, Item, PurchaseOrder, Ticket, Machine, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { PLANTS, poTypeKeepsStock } from '../config.js';
import { assertPlant } from '../auth.js';
import { nameKey } from './po-money.js';

const actorOf = (user) => ({ id: String(user.id), name: user.name });
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

export function todayIst() {
	return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
}

/** First and last day of the month of `ymd` (YYYY-MM-DD). */
export function monthOf(ymd) {
	const [y, m] = ymd.split('-').map(Number);
	const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
	return { from: `${y}-${String(m).padStart(2, '0')}-01`, to: `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}` };
}

/**
 * Per part, from its moves: opening (balance before `from`, plus opening
 * counts inside the period), in, out (as a positive number), adjust, closing.
 * Pure, for the register and its tests.
 */
export function registerRows(moves, from, to) {
	const rows = new Map();
	for (const m of moves) {
		if (m.cancelled || m.date > to) continue;
		const r = rows.get(m.itemCode) || { itemCode: m.itemCode, itemName: m.itemName, unit: m.unit, opening: 0, in: 0, out: 0, adjust: 0, closing: 0, lastDate: '' };
		if (m.date < from || m.kind === 'opening') r.opening += m.qty;
		else if (m.kind === 'in') r.in += m.qty;
		else if (m.kind === 'out') r.out -= m.qty;
		else r.adjust += m.qty;
		if (m.date >= from && m.date > r.lastDate) r.lastDate = m.date;
		rows.set(m.itemCode, r);
	}
	return [...rows.values()].map((r) => ({
		...r, opening: r3(r.opening), in: r3(r.in), out: r3(r.out), adjust: r3(r.adjust), closing: r3(r.opening + r.in - r.out + r.adjust),
	}));
}

async function balanceOf(plant, itemCode) {
	const [row] = await StockMove.aggregate([
		{ $match: { plant, itemCode, cancelled: false } },
		{ $group: { _id: null, qty: { $sum: '$qty' } } },
	]);
	return r3(row?.qty || 0);
}

function plantsFor(user, plant) {
	if (plant) {
		assertPlant(user, plant);
		return [plant];
	}
	return user.visiblePlants;
}

function presentMove(m, balance) {
	return {
		id: String(m._id), plant: m.plant, itemCode: m.itemCode, itemName: m.itemName, unit: m.unit, date: m.date, kind: m.kind, qty: m.qty,
		grnNo: m.grnNo || '', poNo: m.poNo || '', poLine: m.poLine ?? null, supplierName: m.supplierName || '', rate: m.rate ?? null,
		ticketNo: m.ticketNo || '', assetId: m.assetId || '', machineName: m.machineName || '', issuedTo: m.issuedTo || '', note: m.note || '',
		by: m.by?.name || '', at: m.createdAt || null,
		cancelled: Boolean(m.cancelled), cancelledBy: m.cancelledBy?.name || '', cancelReason: m.cancelReason || '',
		...(balance !== undefined ? { balance } : {}),
	};
}

/** The part with this code, or one found or added by name (new parts from the opening count). */
async function partFor(user, { itemCode, name, unit }) {
	if (itemCode) {
		const it = await Item.findOne({ code: itemCode }).lean();
		if (!it) throw new ApiError(400, 'UNKNOWN_ITEM', `No part ${itemCode} on the parts list.`);
		return it;
	}
	const key = nameKey(name);
	if (!key) throw new ApiError(400, 'VALIDATION_FAILED', 'Every line needs a part.');
	const found = await Item.findOne({ key }).lean();
	if (found) return found;
	const code = `IT-${String(await nextSeq('item')).padStart(4, '0')}`;
	const created = await Item.create({ code, name: String(name).trim(), key, unit: unit || 'Nos', type: '', createdBy: actorOf(user) });
	await audit({ user, entity: 'item', entityId: code, action: 'created', note: created.name });
	return created.toObject();
}

// ── the register and a part's ledger ────────────────────────────────────

/**
 * The stock register of a plant for a period (default: this month): one row
 * per part that has moved or is in stock. `all`: every part on the list,
 * stock or not.
 */
export async function stockRegister(user, { plant, from, to, all = false } = {}) {
	await ready();
	const plants = plantsFor(user, plant);
	const span = from && to ? { from, to } : monthOf(todayIst());
	const moves = await StockMove.find({ plant: { $in: plants }, cancelled: false, date: { $lte: span.to } }, { itemCode: 1, itemName: 1, unit: 1, date: 1, kind: 1, qty: 1, plant: 1 }).lean();
	const out = [];
	for (const p of plants) {
		const rows = registerRows(moves.filter((m) => m.plant === p), span.from, span.to);
		for (const r of rows) out.push({ plant: p, plantName: PLANTS[p].name, ...r });
		if (all) {
			const have = new Set(rows.map((r) => r.itemCode));
			const items = await Item.find({ code: { $nin: [...have] }, active: { $ne: false } }).lean();
			for (const it of items) out.push({ plant: p, plantName: PLANTS[p].name, itemCode: it.code, itemName: it.name, unit: it.unit, opening: 0, in: 0, out: 0, adjust: 0, closing: 0, lastDate: '' });
		}
	}
	// Names and units as on the parts list now.
	const items = new Map((await Item.find({ code: { $in: [...new Set(out.map((r) => r.itemCode))] } }, { code: 1, name: 1, unit: 1, type: 1 }).lean()).map((i) => [i.code, i]));
	for (const r of out) {
		const it = items.get(r.itemCode);
		if (it) Object.assign(r, { itemName: it.name, unit: it.unit, type: it.type || '' });
	}
	out.sort((a, b) => a.plant.localeCompare(b.plant) || a.itemName.localeCompare(b.itemName));
	return { from: span.from, to: span.to, today: todayIst(), rows: out };
}

/** Every move of one part in a plant, oldest first, with the balance after each. */
export async function partLedger(user, plant, itemCode) {
	await ready();
	assertPlant(user, plant);
	const item = await Item.findOne({ code: itemCode }).lean();
	if (!item) throw new ApiError(404, 'UNKNOWN_ITEM', `No part ${itemCode}.`);
	const moves = await StockMove.find({ plant, itemCode }).sort({ date: 1, createdAt: 1 }).lean();
	let balance = 0;
	const list = moves.map((m) => {
		if (!m.cancelled) balance = r3(balance + m.qty);
		return presentMove(m, balance);
	});
	return { item: { code: item.code, name: item.name, unit: item.unit, type: item.type || '' }, plant, plantName: PLANTS[plant].name, balance, moves: list };
}

/** Parts in stock in a plant (balance above zero), for issuing. */
export async function inStock(user, plant) {
	await ready();
	assertPlant(user, plant);
	const rows = await StockMove.aggregate([
		{ $match: { plant, cancelled: false } },
		{ $group: { _id: '$itemCode', qty: { $sum: '$qty' } } },
		{ $match: { qty: { $gt: 0.0005 } } },
	]);
	const items = new Map((await Item.find({ code: { $in: rows.map((r) => r._id) } }).lean()).map((i) => [i.code, i]));
	return rows.map((r) => ({ itemCode: r._id, itemName: items.get(r._id)?.name || r._id, unit: items.get(r._id)?.unit || '', balance: r3(r.qty) }))
		.sort((a, b) => a.itemName.localeCompare(b.itemName));
}

// ── goods receipt (in) ──────────────────────────────────────────────────

/** Stock PO lines still to be received in a plant (or on one PO). */
export async function receivable(user, { plant, poNo } = {}) {
	await ready();
	const filter = { plant: { $in: plantsFor(user, plant) }, closed: { $ne: true } };
	if (poNo) filter.poNo = poNo;
	const pos = await PurchaseOrder.find(filter).sort({ date: -1 }).lean();
	const out = [];
	for (const po of pos) {
		if (!poTypeKeepsStock(po.type, po.addToStock)) continue;
		const lines = po.lines
			.map((l) => ({ poLine: l.lineNo, itemCode: l.itemCode, description: l.description, qty: l.qty, received: l.receivedQty || 0, pending: r3(l.qty - (l.receivedQty || 0)), unit: l.unit, assetId: l.assetId || '' }))
			.filter((l) => l.pending > 0);
		if (lines.length) out.push({ poNo: po.poNo, plant: po.plant, date: po.date, type: po.type, supplierName: po.supplier?.name || '', lines });
	}
	return { pos: out };
}

/** Receives goods against a stock PO: a goods receipt, the parts into stock, the PO lines' received quantity up. */
export async function receiveGoods(user, { poNo, date, challanNo = '', note = '', lines, billId = '' }) {
	await ready();
	const po = await PurchaseOrder.findOne({ poNo });
	if (!po) throw new ApiError(404, 'UNKNOWN_PO', `No purchase order ${poNo}.`);
	assertPlant(user, po.plant);
	if (po.closed) throw new ApiError(409, 'PO_CLOSED', `${poNo} is closed.`);
	if (!poTypeKeepsStock(po.type, po.addToStock)) throw new ApiError(400, 'NOT_STOCK_PO', `${poNo} is not a stock PO (${po.type || 'no type'}): its items do not go to stock.`);
	if (date > todayIst()) throw new ApiError(400, 'VALIDATION_FAILED', 'The receipt date is in the future.');
	const take = lines.filter((l) => l.qty > 0);
	if (!take.length) throw new ApiError(400, 'VALIDATION_FAILED', 'Enter the quantity received on at least one line.');
	const grnLines = [];
	for (const l of take) {
		const line = po.lines.find((x) => x.lineNo === l.poLine);
		if (!line) throw new ApiError(400, 'VALIDATION_FAILED', `${poNo} has no line ${l.poLine}.`);
		const pending = r3(line.qty - (line.receivedQty || 0));
		if (l.qty > pending + 1e-9) throw new ApiError(400, 'MORE_THAN_PENDING', `Line ${l.poLine} (${line.description}): ${l.qty} is more than the ${pending} ${line.unit} still to come.`);
		const item = await partFor(user, { itemCode: line.itemCode, name: line.description, unit: line.unit });
		if (!line.itemCode) line.itemCode = item.code;
		line.receivedQty = r3((line.receivedQty || 0) + l.qty);
		grnLines.push({ poLine: line.lineNo, itemCode: item.code, itemName: item.name, qty: l.qty, unit: line.unit || item.unit, rate: line.rate });
	}
	const grnNo = `GR-${po.plant}-${String(await nextSeq(`grn:${po.plant}`)).padStart(4, '0')}`;
	po.touched = true;
	po.markModified('lines');
	await po.save();
	const grn = await Grn.create({
		grnNo, plant: po.plant, date, poNo, supplierName: po.supplier?.name || '', challanNo, note, billId,
		lines: grnLines.map(({ rate, ...g }) => g), by: actorOf(user),
	});
	await StockMove.insertMany(grnLines.map((g) => ({
		plant: po.plant, itemCode: g.itemCode, itemName: g.itemName, unit: g.unit, date, kind: 'in', qty: g.qty,
		grnNo, poNo, poLine: g.poLine, supplierName: po.supplier?.name || '', rate: g.rate, note: billId ? `Bill ${challanNo} (${billId})` : challanNo ? `Challan ${challanNo}` : '', by: actorOf(user),
	})));
	await audit({ user, entity: 'grn', entityId: grnNo, action: 'received', note: `${poNo}: ${grnLines.map((g) => `${g.qty} ${g.unit} ${g.itemName}`).join('; ')}`.slice(0, 300) });
	return { grn: { grnNo, plant: grn.plant, date, poNo, lines: grn.lines } };
}

/** Why a goods receipt cannot be undone (its parts already issued), or ''. */
export async function receiptUndoProblem(grnNo) {
	const grn = await Grn.findOne({ grnNo }).lean();
	if (!grn || grn.cancelled) return '';
	const byItem = new Map();
	for (const l of grn.lines) byItem.set(l.itemCode, { name: l.itemName, qty: r3((byItem.get(l.itemCode)?.qty || 0) + l.qty) });
	for (const [code, x] of byItem) {
		const bal = await balanceOf(grn.plant, code);
		if (bal - x.qty < -1e-9) return `${x.name} (${code}) from ${grnNo} is already issued (only ${bal} left in stock). Put it back to stock first.`;
	}
	return '';
}

/** Undoes a goods receipt: its parts out of stock (if they are still there), the PO lines' received quantity down. */
export async function cancelReceipt(user, grnNo, reason, { fromBill = false } = {}) {
	await ready();
	const grn = await Grn.findOne({ grnNo });
	if (!grn) throw new ApiError(404, 'UNKNOWN_GRN', `No goods receipt ${grnNo}.`);
	assertPlant(user, grn.plant);
	if (grn.cancelled) throw new ApiError(409, 'ALREADY_CANCELLED', `${grnNo} is already cancelled.`);
	if (grn.billId && !fromBill) throw new ApiError(409, 'FROM_BILL', `${grnNo} came with bill ${grn.billId}: change or cancel the bill instead.`);
	const problem = await receiptUndoProblem(grnNo);
	if (problem) throw new ApiError(409, 'STOCK_USED', problem);
	const po = await PurchaseOrder.findOne({ poNo: grn.poNo });
	if (po) {
		for (const l of grn.lines) {
			const line = po.lines.find((x) => x.lineNo === l.poLine);
			if (line) line.receivedQty = Math.max(0, r3((line.receivedQty || 0) - l.qty));
		}
		po.markModified('lines');
		await po.save();
	}
	const by = actorOf(user);
	await StockMove.updateMany({ grnNo, cancelled: false }, { $set: { cancelled: true, cancelledAt: new Date(), cancelledBy: by, cancelReason: reason } });
	grn.cancelled = true;
	grn.cancelledAt = new Date();
	grn.cancelledBy = by;
	grn.cancelReason = reason;
	await grn.save();
	await audit({ user, entity: 'grn', entityId: grnNo, action: 'cancelled', note: reason });
	return { ok: true };
}

export async function poReceipts(user, poNo) {
	await ready();
	const list = await Grn.find({ poNo }).sort({ createdAt: -1 }).lean();
	if (list[0]) assertPlant(user, list[0].plant);
	return list.map((g) => ({ grnNo: g.grnNo, date: g.date, challanNo: g.challanNo, billId: g.billId || '', lines: g.lines, by: g.by?.name || '', cancelled: g.cancelled, cancelReason: g.cancelReason || '' }));
}

// ── issue against a ticket (out) ───────────────────────────────────────

/**
 * Issues a part from the store. With a ticket: the plant and machine are the
 * ticket's, and the ticket's timeline notes it. Without one: the plant is
 * given, with the machine it is for (optional) and who took it; a machine or
 * a note saying what it is for is needed, so every issue says where it went.
 */
export async function issueStock(user, { ticketNo = '', plant, itemCode, qty, date, assetId = '', issuedTo = '', note = '' }) {
	if (ticketNo) return issueToTicket(user, { ticketNo, itemCode, qty, date, note, issuedTo });
	await ready();
	if (!plant) throw new ApiError(400, 'VALIDATION_FAILED', 'Choose the plant.');
	assertPlant(user, plant);
	if (!assetId && !note) throw new ApiError(400, 'VALIDATION_FAILED', 'Without a ticket, choose the machine or write what the part is for.');
	let machine = null;
	if (assetId) {
		machine = await Machine.findOne({ assetId, plant }, { assetId: 1, name: 1 }).lean();
		if (!machine) throw new ApiError(400, 'UNKNOWN_MACHINE', `No machine ${assetId} in ${PLANTS[plant].name}.`);
	}
	const item = await Item.findOne({ code: itemCode }).lean();
	if (!item) throw new ApiError(400, 'UNKNOWN_ITEM', `No part ${itemCode}.`);
	const day = date || todayIst();
	if (day > todayIst()) throw new ApiError(400, 'VALIDATION_FAILED', 'The issue date is in the future.');
	const bal = await balanceOf(plant, itemCode);
	if (qty > bal + 1e-9) throw new ApiError(409, 'NOT_ENOUGH_STOCK', `Only ${bal} ${item.unit} of ${item.name} in stock at ${PLANTS[plant].name}.`);
	const m = await StockMove.create({
		plant, itemCode, itemName: item.name, unit: item.unit, date: day, kind: 'out', qty: -qty,
		assetId: machine?.assetId || '', machineName: machine?.name || '', issuedTo, note, by: actorOf(user),
	});
	await audit({ user, entity: 'stock', entityId: itemCode, action: 'issued', note: `${qty} ${item.unit} at ${plant}${machine ? ` for ${machine.assetId}` : ''}${issuedTo ? ` to ${issuedTo}` : ''}${note ? `: ${note}` : ''}`.slice(0, 300) });
	return { move: presentMove(m.toObject()) };
}

/** Issues a part from stock against a ticket: used on the ticket's machine. Also noted on the ticket's timeline. */
export async function issueToTicket(user, { ticketNo, itemCode, qty, date, note = '', issuedTo = '' }) {
	await ready();
	const t = await Ticket.findOne({ ticketNo });
	if (!t) throw new ApiError(404, 'UNKNOWN_TICKET', `No ticket ${ticketNo}.`);
	assertPlant(user, t.plant);
	if (t.status === 'Cancelled') throw new ApiError(409, 'TICKET_CANCELLED', `${ticketNo} is cancelled.`);
	const item = await Item.findOne({ code: itemCode }).lean();
	if (!item) throw new ApiError(400, 'UNKNOWN_ITEM', `No part ${itemCode}.`);
	const day = date || todayIst();
	if (day > todayIst()) throw new ApiError(400, 'VALIDATION_FAILED', 'The issue date is in the future.');
	const bal = await balanceOf(t.plant, itemCode);
	if (qty > bal + 1e-9) throw new ApiError(409, 'NOT_ENOUGH_STOCK', `Only ${bal} ${item.unit} of ${item.name} in stock at ${PLANTS[t.plant].name}.`);
	const m = await StockMove.create({
		plant: t.plant, itemCode, itemName: item.name, unit: item.unit, date: day, kind: 'out', qty: -qty,
		ticketNo, assetId: t.assetId, machineName: t.machineName, issuedTo, note, by: actorOf(user),
	});
	t.updates.push({ kind: 'parts', by: { id: String(user.id), name: user.name, phone: user.mobile || '' }, text: `Part from stock: ${qty} ${item.unit} ${item.name}${note ? ` (${note})` : ''}` });
	await t.save();
	await audit({ user, entity: 'stock', entityId: itemCode, action: 'issued', note: `${qty} ${item.unit} to ${ticketNo} (${t.assetId})` });
	return { move: presentMove(m.toObject()) };
}

export async function ticketParts(user, ticketNo) {
	await ready();
	const t = await Ticket.findOne({ ticketNo }, { plant: 1 }).lean();
	if (!t) throw new ApiError(404, 'UNKNOWN_TICKET', `No ticket ${ticketNo}.`);
	assertPlant(user, t.plant);
	const moves = await StockMove.find({ ticketNo, kind: 'out' }).sort({ createdAt: 1 }).lean();
	return { parts: moves.map((m) => presentMove(m)) };
}

// ── opening count and corrections ───────────────────────────────────────

/** The physical count when stock starts: one opening move per line (new names are added to the parts list). */
export async function addOpening(user, { plant, date, lines }) {
	await ready();
	assertPlant(user, plant);
	if (date > todayIst()) throw new ApiError(400, 'VALIDATION_FAILED', 'The count date is in the future.');
	const docs = [];
	for (const l of lines) {
		const item = await partFor(user, l);
		docs.push({ plant, itemCode: item.code, itemName: item.name, unit: item.unit, date, kind: 'opening', qty: l.qty, note: l.note || '', by: actorOf(user) });
	}
	await StockMove.insertMany(docs);
	await audit({ user, entity: 'stock', entityId: plant, action: 'opening', note: `${docs.length} part(s) counted on ${date}` });
	return { added: docs.length };
}

/** A correction after a count: + or − with a reason; the balance cannot go below zero. */
export async function adjustStock(user, { plant, itemCode, qty, date, reason }) {
	await ready();
	assertPlant(user, plant);
	const item = await Item.findOne({ code: itemCode }).lean();
	if (!item) throw new ApiError(400, 'UNKNOWN_ITEM', `No part ${itemCode}.`);
	const bal = await balanceOf(plant, itemCode);
	if (bal + qty < -1e-9) throw new ApiError(409, 'NOT_ENOUGH_STOCK', `Only ${bal} ${item.unit} in stock: it cannot go down by ${-qty}.`);
	const m = await StockMove.create({ plant, itemCode, itemName: item.name, unit: item.unit, date: date || todayIst(), kind: 'adjust', qty, note: reason, by: actorOf(user) });
	await audit({ user, entity: 'stock', entityId: itemCode, action: 'adjusted', note: `${qty > 0 ? '+' : ''}${qty} at ${plant}: ${reason}` });
	return { move: presentMove(m.toObject()) };
}

/**
 * Undoes one move: an issue (the part goes back to stock), an opening count
 * or an adjustment. A receipt is undone as a whole with cancelReceipt.
 * `canManage`: opening and adjust undos are for managers only.
 */
export async function undoMove(user, id, reason, { canManage }) {
	await ready();
	const m = await StockMove.findById(id).catch(() => null);
	if (!m) throw new ApiError(404, 'UNKNOWN_MOVE', 'No such stock entry.');
	assertPlant(user, m.plant);
	if (m.cancelled) throw new ApiError(409, 'ALREADY_CANCELLED', 'Already undone.');
	if (m.kind === 'in') throw new ApiError(409, 'USE_RECEIPT', `This came on goods receipt ${m.grnNo}: cancel the receipt instead.`);
	if (m.kind !== 'out' && !canManage) throw new ApiError(403, 'NOT_ALLOWED', 'Only an admin can undo an opening count or an adjustment.');
	if (m.qty > 0) {
		const bal = await balanceOf(m.plant, m.itemCode);
		if (bal - m.qty < -1e-9) throw new ApiError(409, 'STOCK_USED', `Only ${bal} left: undoing this would take the stock below zero.`);
	}
	m.cancelled = true;
	m.cancelledAt = new Date();
	m.cancelledBy = actorOf(user);
	m.cancelReason = reason;
	await m.save();
	if (m.kind === 'out' && m.ticketNo) {
		const t = await Ticket.findOne({ ticketNo: m.ticketNo });
		if (t) {
			t.updates.push({ kind: 'parts', by: { id: String(user.id), name: user.name, phone: user.mobile || '' }, text: `Part back to stock: ${-m.qty} ${m.unit} ${m.itemName} (${reason})` });
			await t.save();
		}
	}
	await audit({ user, entity: 'stock', entityId: m.itemCode, action: 'undone', note: `${m.kind} ${m.qty}: ${reason}` });
	return { ok: true };
}

// ── the register as Excel ───────────────────────────────────────────────

export async function registerWorkbook(user, q) {
	const r = await stockRegister(user, q);
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet('Stock register', { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
	ws.columns = [{ width: 12 }, { width: 11 }, { width: 46 }, { width: 9 }, { width: 12 }, { width: 12 }, { width: 12 }, { width: 12 }, { width: 12 }];
	ws.mergeCells('A1:I1');
	ws.getCell('A1').value = 'CDC PRINTERS PVT. LTD. · STOCK REGISTER (MAINTENANCE PARTS)';
	ws.getCell('A1').font = { bold: true, size: 14 };
	ws.mergeCells('A2:I2');
	ws.getCell('A2').value = `${r.from} to ${r.to}${q.plant ? ` · ${PLANTS[q.plant].name}` : ''}`;
	const head = ws.getRow(4);
	head.values = ['Plant', 'Part code', 'Part', 'Unit', 'Opening', 'In', 'Out', 'Adjust', 'Closing'];
	head.font = { bold: true };
	head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
	for (const row of r.rows) {
		ws.addRow([row.plantName, row.itemCode, row.itemName, row.unit, row.opening, row.in, row.out, row.adjust, row.closing]);
	}
	const thin = { style: 'thin', color: { argb: 'FFB0B7C3' } };
	for (let i = 4; i <= ws.rowCount; i += 1) {
		ws.getRow(i).eachCell({ includeEmpty: true }, (c, col) => {
			c.border = { top: thin, left: thin, bottom: thin, right: thin };
			if (col >= 5 && i > 4) c.numFmt = '#,##0.###';
		});
	}
	ws.views = [{ state: 'frozen', ySplit: 4 }];
	ws.pageSetup.printTitlesRow = '4:4';
	return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), from: r.from, to: r.to };
}

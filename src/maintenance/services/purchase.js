/**
 * Suppliers, the parts list and purchase orders (Manu, 3 Dec 2026).
 *
 * POs replace the Excel register "Manual PO 26-27 Kolkata": same numbers
 * (PO/CDC-K/<n>/<fy>, carrying on from the register), same sums, same printed
 * page (po-pdf.js). Admin only for now, no approval step. A PO is Open until
 * bills cover every line (bills come in the next step), or until an admin
 * closes it by hand with a reason.
 *
 * Lines of a stock type (config PO_TYPES) are parts from the parts list; a
 * part not on the list is added to it from the PO. Other lines are free text
 * and must say which machine they are for (bills are only taken for machines).
 */

import { ready, Supplier, Item, PurchaseOrder, Machine, Counter, nextSeq, audit } from '../db.js';
import { ApiError } from '../errors.js';
import { PLANTS, PO_PLANTS, poSeriesPlant, PO_TYPES, poTypeKeepsStock, GENERAL_ASSET, GENERAL_NAME } from '../config.js';

import { assertPlant } from '../auth.js';
import { fyOf, formatPoNo, poTotals, poStatus, poFullyBilled, gstSplit, nameKey, lineAmount } from './po-money.js';

const actorOf = (user) => ({ id: String(user.id), name: user.name });

// ── suppliers ──────────────────────────────────────────────────────────

function presentSupplier(s) {
	return {
		id: String(s._id), name: s.name, address1: s.address1, address2: s.address2, address3: s.address3,
		city: s.city, state: s.state, pin: s.pin, gstin: s.gstin, active: s.active !== false,
	};
}

export async function listSuppliers() {
	await ready();
	const list = await Supplier.find({}).sort({ key: 1 }).lean();
	return list.map(presentSupplier);
}

export async function saveSupplier(user, id, body) {
	await ready();
	const key = nameKey(body.name);
	const clash = await Supplier.findOne({ key, ...(id ? { _id: { $ne: id } } : {}) }).lean();
	if (clash) throw new ApiError(409, 'DUPLICATE', `There is already a supplier called ${clash.name}.`);
	let s;
	if (id) {
		s = await Supplier.findById(id);
		if (!s) throw new ApiError(404, 'UNKNOWN_SUPPLIER', 'No such supplier.');
		Object.assign(s, body, { key, updatedBy: actorOf(user) });
		await s.save();
	} else {
		s = await Supplier.create({ ...body, key, createdBy: actorOf(user), updatedBy: actorOf(user) });
	}
	await audit({ user, entity: 'supplier', entityId: String(s._id), action: id ? 'edited' : 'created', note: s.name });
	return presentSupplier(s.toObject());
}

// ── parts list ─────────────────────────────────────────────────────────

function presentItem(i) {
	return { code: i.code, name: i.name, unit: i.unit, type: i.type, active: i.active !== false };
}

export async function listItems() {
	await ready();
	return (await Item.find({}).sort({ key: 1 }).lean()).map(presentItem);
}

/** The part called `name`, added to the list if it is not on it yet. */
async function itemFor(user, { itemCode, description, unit }, type) {
	if (itemCode) {
		const found = await Item.findOne({ code: itemCode }).lean();
		if (!found) throw new ApiError(400, 'UNKNOWN_ITEM', `No part ${itemCode} on the parts list.`);
		return found;
	}
	const key = nameKey(description);
	const existing = await Item.findOne({ key }).lean();
	if (existing) return existing;
	const code = `IT-${String(await nextSeq('item')).padStart(4, '0')}`;
	const created = await Item.create({ code, name: description, key, unit: unit || 'Nos', type, createdBy: actorOf(user) });
	await audit({ user, entity: 'item', entityId: code, action: 'created', note: description });
	return created.toObject();
}

// ── purchase orders ────────────────────────────────────────────────────

function presentLine(l) {
	return {
		lineNo: l.lineNo, itemCode: l.itemCode || '', description: l.description, assetId: l.assetId || '', machineName: l.machineName || '',
		qty: l.qty, unit: l.unit, rate: l.rate, discPct: l.discPct || 0, amount: lineAmount(l),
		billedQty: l.billedQty || 0, receivedQty: l.receivedQty || 0, invoiceNos: l.invoiceNos || [],
	};
}

export function presentPo(po, { full = false } = {}) {
	const totals = poTotals(po);
	const out = {
		poNo: po.poNo, plant: po.plant, plantName: PLANTS[po.plant]?.name || po.plant, date: po.date, type: po.type || '',
		currency: po.currency || 'INR', addToStock: Boolean(po.addToStock), keepsStock: poTypeKeepsStock(po.type, po.addToStock),
		supplierId: po.supplierId || '', supplierName: po.supplier?.name || '', status: poStatus(po), source: po.source,
		total: totals.total, lineCount: (po.lines || []).length,
		machines: [...new Set((po.lines || []).map((l) => l.assetId).filter(Boolean))],
		firstLine: po.lines?.[0]?.description || '',
		closeReason: po.closeReason || '',
		/** manual: closed by hand; billed: every line billed in full (closed by itself). */
		closedHow: po.closed ? 'manual' : poFullyBilled(po) && !po.reopened ? 'billed' : '',
		/** Reopened although every line is billed in full. */
		reopenedBilled: !po.closed && Boolean(po.reopened) && poFullyBilled(po),
	};
	if (full) {
		Object.assign(out, {
			supplier: po.supplier || {}, billTo: po.billTo, shipTo: po.shipTo,
			lines: (po.lines || []).map(presentLine),
			discount: po.discount || 0, packing: po.packing || 0, freight: po.freight || 0,
			cgst: po.cgst || 0, sgst: po.sgst || 0, igst: po.igst || 0,
			paymentTerms: po.paymentTerms || '', deliveryTerms: po.deliveryTerms || '', otherTerms: po.otherTerms || '',
			totals,
			closedAt: po.closedAt || null, closedBy: po.closedBy?.name || '',
			reopenedAt: po.reopenedAt || null, reopenedBy: po.reopenedBy?.name || '',
			createdBy: po.createdBy?.name || '', createdAt: po.createdAt || null,
			editable: !po.closed && !(po.lines || []).some((l) => (l.billedQty || 0) > 0 || (l.receivedQty || 0) > 0),
		});
	}
	return out;
}

function plantsFor(user, plant) {
	if (plant) {
		assertPlant(user, plant);
		return [plant];
	}
	return user.visiblePlants;
}

export async function listPos(user, q = {}) {
	await ready();
	const filter = { plant: { $in: plantsFor(user, q.plant) } };
	if (q.supplierId) filter.supplierId = q.supplierId;
	if (q.assetId) filter['lines.assetId'] = q.assetId;
	if (q.type) filter.type = q.type;
	if (q.from || q.to) filter.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
	if (q.search) {
		const rx = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
		filter.$or = [{ poNo: rx }, { 'supplier.name': rx }, { 'lines.description': rx }, { 'lines.assetId': rx }, { otherTerms: rx }];
	}
	const docs = await PurchaseOrder.find(filter).sort({ date: -1, seq: -1 }).limit(2000).lean();
	let pos = docs.map((d) => presentPo(d));
	const counts = Object.fromEntries(['Open', 'Part billed', 'Closed'].map((s) => [s, pos.filter((p) => p.status === s).length]));
	if (q.status === 'pending') pos = pos.filter((p) => p.status === 'Open' || p.status === 'Part billed');
	else if (q.status) pos = pos.filter((p) => p.status === q.status);
	return { pos, counts, total: docs.length };
}

async function findPo(user, poNo) {
	await ready();
	const po = await PurchaseOrder.findOne({ poNo });
	if (!po) throw new ApiError(404, 'UNKNOWN_PO', `No purchase order ${poNo}.`);
	assertPlant(user, po.plant);
	return po;
}

export async function getPo(user, poNo) {
	return presentPo((await findPo(user, poNo)).toObject(), { full: true });
}

/** What the New PO page needs: types, addresses, the next number per plant. */
export async function poSetup(user) {
	await ready();
	const fy = fyOf(todayIst());
	const plants = {};
	for (const code of user.visiblePlants) {
		const p = PO_PLANTS[code];
		if (!p) continue;
		const counter = await Counter.findById(`po:${poSeriesPlant(code)}:${fy}`).lean();
		plants[code] = {
			name: PLANTS[code].name, ready: p.ready, state: p.state, billTo: p.billTo, shipTo: p.shipTo,
			addresses: p.addresses.map((a) => ({ code: a.code, text: a.text })),
			nextPoNo: p.ready ? formatPoNo(p.series, (counter?.seq || 0) + 1, fy) : '',
		};
	}
	return { types: PO_TYPES, plants, today: todayIst() };
}

function todayIst() {
	return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
}

/** Checks and fills a PO body: supplier, addresses, lines (parts, machines), GST split. */
async function buildPo(user, body) {
	const conf = PO_PLANTS[body.plant];
	if (!conf?.ready) throw new ApiError(400, 'PLANT_NOT_READY', `POs for ${PLANTS[body.plant]?.name || body.plant} are not set up yet (GSTIN and addresses needed).`);
	assertPlant(user, body.plant);
	const supplier = await Supplier.findById(body.supplierId).lean().catch(() => null);
	if (!supplier) throw new ApiError(400, 'UNKNOWN_SUPPLIER', 'Choose a supplier from the list (or add it first).');
	const addr = (code, what) => {
		const a = conf.addresses.find((x) => x.code === code);
		if (!a) throw new ApiError(400, 'VALIDATION_FAILED', `Choose the ${what} address.`);
		return a.text;
	};
	const stock = poTypeKeepsStock(body.type, body.addToStock);
	const optional = PO_TYPES.find((t) => t.code === body.type)?.stock === 'optional';
	const foreign = body.currency === 'USD';
	const assetIds = [...new Set(body.lines.map((l) => l.assetId).filter(Boolean))];
	const machines = new Map((await Machine.find({ assetId: { $in: assetIds } }, { assetId: 1, name: 1, plant: 1, retired: 1 }).lean()).map((m) => [m.assetId, m]));
	const lines = [];
	for (const [i, l] of body.lines.entries()) {
		const n = i + 1;
		let machine = null;
		if (l.assetId === GENERAL_ASSET) {
			machine = { assetId: GENERAL_ASSET, name: GENERAL_NAME };
		} else if (l.assetId) {
			machine = machines.get(l.assetId);
			if (!machine) throw new ApiError(400, 'UNKNOWN_MACHINE', `Line ${n}: no machine ${l.assetId}.`);
			if (machine.plant !== body.plant) throw new ApiError(400, 'UNKNOWN_MACHINE', `Line ${n}: ${l.assetId} is not in ${PLANTS[body.plant].name}.`);
		} else if (!stock) {
			// Every line says what it is for: a machine, or General (Manu, 7 Dec 2026).
			throw new ApiError(400, 'MACHINE_NEEDED', `Line ${n}: choose the machine it is for, or General if it is for no one machine.`);
		}
		const line = {
			lineNo: n, description: l.description, qty: l.qty, unit: l.unit, rate: l.rate, discPct: l.discPct || 0,
			assetId: machine?.assetId || '', machineName: machine?.name || '', itemCode: '',
		};
		if (stock) {
			const item = await itemFor(user, l, body.type);
			line.itemCode = item.code;
			line.unit = l.unit || item.unit;
		}
		lines.push(line);
	}
	// A supplier abroad charges no GST.
	const gst = foreign ? { cgst: 0, sgst: 0, igst: 0 } : gstSplit(body.gstRate, supplier.state, conf.state);
	return {
		plant: body.plant, date: body.date, type: body.type, addToStock: optional && Boolean(body.addToStock), currency: foreign ? 'USD' : 'INR',
		supplierId: String(supplier._id),
		supplier: {
			name: supplier.name, address1: supplier.address1, address2: supplier.address2, address3: supplier.address3,
			city: supplier.city, state: supplier.state, pin: supplier.pin, gstin: supplier.gstin,
		},
		billTo: addr(body.billTo, 'bill-to'), shipTo: addr(body.shipTo, 'ship-to'),
		lines,
		discount: body.discount, packing: body.packing, freight: body.freight,
		...gst,
		paymentTerms: body.paymentTerms, deliveryTerms: body.deliveryTerms, otherTerms: body.otherTerms,
	};
}

export async function createPo(user, body) {
	await ready();
	const fields = await buildPo(user, body);
	const fy = fyOf(fields.date);
	const seq = await nextSeq(`po:${poSeriesPlant(fields.plant)}:${fy}`);
	const poNo = formatPoNo(PO_PLANTS[fields.plant].series, seq, fy);
	const po = await PurchaseOrder.create({
		...fields, poNo, fy, seq, total: 0, source: 'app', touched: true, createdBy: actorOf(user), updatedBy: actorOf(user),
	});
	po.total = poTotals(po).total;
	await po.save();
	await audit({ user, entity: 'po', entityId: poNo, action: 'created', note: `${fields.supplier.name}; ${fields.lines.length} line(s); ${po.currency} ${po.total}` });
	return presentPo(po.toObject(), { full: true });
}

/** Changes a PO while nothing on it is billed or received. Number, plant and date stay. */
export async function updatePo(user, poNo, body) {
	const po = await findPo(user, poNo);
	if (!presentPo(po.toObject(), { full: true }).editable) {
		throw new ApiError(409, 'PO_LOCKED', `${poNo} cannot be changed: it is closed or something on it is billed or received.`);
	}
	const fields = await buildPo(user, { ...body, plant: po.plant, date: po.date });
	const before = poTotals(po).total;
	Object.assign(po, fields, { plant: po.plant, date: po.date, touched: true, updatedBy: actorOf(user) });
	po.total = poTotals(po).total;
	await po.save();
	await audit({ user, entity: 'po', entityId: poNo, action: 'edited', changes: [{ field: 'total', from: before, to: po.total }] });
	return presentPo(po.toObject(), { full: true });
}

/** Closes a PO by hand: nothing more is expected on it, whatever is left unbilled. */
export async function closePo(user, poNo, reason) {
	const po = await findPo(user, poNo);
	if (po.closed) throw new ApiError(409, 'ALREADY_CLOSED', `${poNo} is already closed.`);
	if (poFullyBilled(po) && !po.reopened) throw new ApiError(409, 'ALREADY_CLOSED', `${poNo} is fully billed, so it is closed already.`);
	po.closed = true;
	po.reopened = false;
	po.closedAt = new Date();
	po.closedBy = actorOf(user);
	po.closeReason = reason;
	po.touched = true;
	await po.save();
	await audit({ user, entity: 'po', entityId: poNo, action: 'closed', note: reason });
	return presentPo(po.toObject(), { full: true });
}

/**
 * Reopens a PO closed by hand, or one closed because every line is billed in
 * full. Either way it then stays open, and takes more bills, until it is
 * closed by hand.
 */
export async function reopenPo(user, poNo) {
	const po = await findPo(user, poNo);
	if (po.closed) {
		po.closed = false;
		po.closedAt = null;
		po.closedBy = null;
		po.closeReason = '';
	} else if (!poFullyBilled(po) || po.reopened) {
		return presentPo(po.toObject(), { full: true });
	}
	if (poFullyBilled(po)) {
		po.reopened = true;
		po.reopenedAt = new Date();
		po.reopenedBy = actorOf(user);
	}
	po.touched = true;
	await po.save();
	await audit({ user, entity: 'po', entityId: poNo, action: 'reopened' });
	return presentPo(po.toObject(), { full: true });
}

export { findPo };

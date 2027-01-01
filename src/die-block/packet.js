/**
 * The approval packet for accounts: the approval sheet, the bill scan as
 * uploaded, and the latest PO of each order on the bill, as one PDF. Made by
 * itself when a bill passes; it can be made again from the bill's page.
 */

import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { db, utcnow, ObjectId } from './db.js';
import { audit } from './audit.js';
import { saveFile, loadFile } from './files.js';
import { Layout, MM, A4, hex } from './pdf-layout.js';
import { ddmmyyyy, istStamp } from './po.js';

const STATUS_TEXT = { passed: 'PASSED', passed_with_remarks: 'PASSED WITH REMARKS' };
const YELLOW = hex('#FFE866');
const NONE = '-';

const when = (dt) => (dt ? istStamp(dt) : '');

/** Indian grouping: 1,23,456.78; a dash for none. */
export function inMoney(v) {
	if (v === null || v === undefined) return NONE;
	const x = Number(v);
	const [whole, frac] = Math.abs(x).toFixed(2).split('.');
	let out = whole;
	if (whole.length > 3) {
		let head = whole.slice(0, -3);
		const parts = [];
		while (head.length > 2) {
			parts.unshift(head.slice(-2));
			head = head.slice(0, -2);
		}
		if (head) parts.unshift(head);
		out = `${parts.join(',')},${whole.slice(-3)}`;
	}
	return `${x < 0 ? '-' : ''}${out}.${frac}`;
}

const pct = (v) => (v === null || v === undefined ? NONE : `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(1)}%`);

/** orders: order id -> order; people: role -> name. */
export async function approvalSheet(inv, vendorName, orders, people, company) {
	const L = await Layout.create({ size: [A4[1], A4[0]], margin: 12 * MM, title: `Approval ${vendorName} ${inv.invoice_no || ''}` });
	const b = (text) => ({ text, style: 'bold' });
	const big = (text) => ({ text, style: 'big' });

	L.para(`${company.name ? `${company.name} - ` : ''}Tooling bill approval`, 'h1');
	L.spacer(2 * MM);
	const status = STATUS_TEXT[inv.status] || String(inv.status).toUpperCase();
	L.table([
		[b('Vendor'), vendorName, b('Invoice'), inv.invoice_no || '', b('Date'), ddmmyyyy(inv.invoice_date)],
		[b('Total'), big(inMoney(inv.total)), b('Status'), big(status), b('Approved'), `${people.approved_by || ''} ${when(inv.approved_at)}`],
		[b('Extraction confirmed'), `${people.confirmed_by || ''} ${when(inv.extraction?.confirmed_at)}`, b('Uploaded'), `${people.uploaded_by || ''} ${when(inv.uploaded_at)}`,
			b('Read by'), inv.extraction?.model || 'typed by hand'],
		...(inv.revision ? [[b('Revised'), big(`REVISION ${inv.revision}`), b('On'), when(inv.revised_at), b('Note'), 'Replaces the packet made before this date']] : []),
	], {
		widths: [32, 62, 22, 62, 22, 73].map((w) => w * MM),
		bg: (i, j) => (i === 3 ? YELLOW : i === 1 && j === 3 ? (inv.status === 'passed_with_remarks' ? YELLOW : hex('#D8F5D0')) : null),
	});

	L.para('Lines', 'h2');
	const rows = [['#', 'Order', 'Description', 'Tentative', 'Billed', 'Variance'].map(b)];
	(inv.lines || []).forEach((ln, i) => {
		const o = ln.order_id ? orders[String(ln.order_id)] : null;
		rows.push([String(i + 1), o ? o.order_code : 'not mapped', ln.description || '', inMoney(ln.tentative), inMoney(ln.line_total), pct(ln.variance_pct)]);
	});
	for (const hc of inv.header_charges || []) rows.push(['', '', hc.label, '', inMoney(hc.amount), '']);
	const tax = inv.tax || {};
	rows.push(['', '', b('Taxable value'), '', b(inMoney(inv.taxable_value)), '']);
	for (const k of ['cgst', 'sgst', 'igst']) if (tax[k]) rows.push(['', '', k.toUpperCase(), '', inMoney(tax[k]), '']);
	if (inv.round_off) rows.push(['', '', 'Round off', '', inMoney(inv.round_off), '']);
	rows.push(['', '', b('Total'), '', b(inMoney(inv.total)), '']);
	L.table(rows, { widths: [8, 30, 160, 28, 28, 19].map((w) => w * MM), header: true, bg: (i) => (i === 0 ? hex('#E8EEF8') : null) });

	const checks = inv.checks || [];
	const remarks = checks.filter((c) => !c.passed);
	if (remarks.length) {
		L.para('Exceptions and the reasons written for them', 'h2');
		L.table([
			['Check', 'Line', 'What failed', 'Reason', 'Written by'].map(b),
			...remarks.map((c) => [c.label || c.code, c.line === null || c.line === undefined ? '' : String(c.line + 1), c.message || '', b(c.reason || '(no reason)'), `${c.reason_by_name || ''} ${when(c.reason_at)}`]),
		], { widths: [45, 12, 88, 90, 38].map((w) => w * MM), header: true, grid: 0.6, gridColor: hex('#000000'), bg: (i) => (i === 0 ? hex('#FFD000') : YELLOW) });
	}

	L.para('All checks', 'h2');
	L.table([
		['Result', 'Check', 'Line', 'Detail'].map(b),
		...checks.map((c) => [b(c.passed ? 'PASS' : 'FAIL'), c.label || c.code, c.line === null || c.line === undefined ? '' : String(c.line + 1), c.message || '']),
	], { widths: [16, 70, 12, 175].map((w) => w * MM), header: true, grid: 0.3, bg: (i) => (i > 0 && !checks[i - 1].passed ? YELLOW : null) });
	L.spacer(3 * MM);
	L.para('Attached after this sheet: the bill as uploaded, then the latest PO of each order on it.');
	return L.save();
}

/** A note page in place of something that cannot be attached. */
async function notePdf(text) {
	const L = await Layout.create({ margin: 50 });
	L.styles.cell = { ...L.styles.cell, size: 12, leading: 15 };
	L.para(text);
	return L.save();
}

/** An image scan as a one-page A4 PDF, fitted inside a 20 pt border. */
async function imagePdf(data) {
	let img = data;
	const meta = await sharp(data).metadata();
	if (!['jpeg', 'png'].includes(meta.format)) img = await sharp(data).png().toBuffer();
	const doc = await PDFDocument.create();
	const embedded = (await sharp(img).metadata()).format === 'jpeg' ? await doc.embedJpg(img) : await doc.embedPng(img);
	const [w, hgt] = A4;
	const page = doc.addPage([w, hgt]);
	const scale = Math.min((w - 40) / embedded.width, (hgt - 40) / embedded.height);
	page.drawImage(embedded, { x: 20, y: hgt - 20 - embedded.height * scale, width: embedded.width * scale, height: embedded.height * scale });
	return Buffer.from(await doc.save());
}

/** The sheet first, then the scan, then each order's latest PO (a note page where an order has none). */
export async function mergePacket(sheet, scan, pos) {
	const out = await PDFDocument.load(sheet);
	const parts = [];
	if (scan) {
		const [data, ctype] = scan;
		try {
			parts.push(ctype === 'application/pdf' || data.subarray(0, 4).toString('latin1') === '%PDF' ? data : await imagePdf(data));
		} catch {
			parts.push(await notePdf('The bill scan could not be added to this packet. Open it from the portal.'));
		}
	}
	for (const [code, po] of pos) parts.push(po || (await notePdf(`${code}: no PO in the portal (ordered before the portal went live).`)));
	for (const p of parts) {
		let src;
		try {
			src = await PDFDocument.load(p, { ignoreEncryption: true });
		} catch {
			src = await PDFDocument.load(await notePdf('A part of this packet could not be read. Open it from the portal.'));
		}
		for (const page of await out.copyPages(src, src.getPageIndices())) out.addPage(page);
	}
	return Buffer.from(await out.save());
}

export const PASSED = ['passed', 'passed_with_remarks'];

export function packetName(vendorName, inv) {
	return `Approval ${vendorName} ${String(inv.invoice_no || '').replace(/\//g, '-')}${inv.revision ? ` Revised ${inv.revision}` : ''}.pdf`;
}

/** Build the packet for a passed bill and keep it on the invoice. -> the invoice as stored after. */
export async function storePacket(inv, user) {
	const d = db();
	const vendor = (await d.collection('vendors').findOne({ _id: inv.vendor_id })) || { name: '' };
	const ids = (inv.lines || []).filter((ln) => ln.order_id).map((ln) => new ObjectId(String(ln.order_id)));
	const orders = {};
	if (ids.length) for (const o of await d.collection('orders').find({ _id: { $in: ids } }).toArray()) orders[String(o._id)] = o;
	const people = {};
	for (const [key, uid] of [['uploaded_by', inv.uploaded_by], ['approved_by', inv.approved_by], ['confirmed_by', inv.extraction?.confirmed_by]]) {
		const u = uid ? await d.collection('users').findOne({ _id: uid }, { projection: { name: 1 } }) : null;
		people[key] = u ? u.name : '';
	}
	const settings = (await d.collection('settings').findOne({ _id: 'global' })) || {};
	const sheet = await approvalSheet(inv, vendor.name, orders, people, settings.company || {});
	const { doc: meta, data: scan } = await loadFile(inv.scan_file);
	const pos = [];
	const seen = new Set();
	const files = new Set(); // tools on one shared PO have the same PO file: it goes in once
	for (const ln of inv.lines || []) {
		const o = ln.order_id ? orders[String(ln.order_id)] : null;
		if (!o || seen.has(o.order_code)) continue;
		seen.add(o.order_code);
		const versions = o.files?.po_versions || [];
		const file = versions.length ? versions[versions.length - 1].file_id : null;
		if (file && files.has(String(file))) continue;
		if (file) files.add(String(file));
		pos.push([o.order_code, file ? (await loadFile(file)).data : null]);
	}
	const pdf = await mergePacket(sheet, [scan, meta.content_type || ''], pos);
	const f = await saveFile(pdf, packetName(vendor.name, inv), 'packet', 'application/pdf', user);
	await d.collection('invoices').updateOne({ _id: inv._id }, { $set: { packet_file: f._id, packet_at: utcnow() } });
	await audit(user, 'invoice', inv._id, 'packet', null, { file_id: f._id });
	return d.collection('invoices').findOne({ _id: inv._id });
}

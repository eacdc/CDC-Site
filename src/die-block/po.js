/**
 * The PO sent to the vendor: one A4 page, a two-column table in the style of
 * today's sheet-made order confirmation. It never shows the tentative value, the
 * measured rule length or any rate, except a foil job work PO, whose rate per
 * impression is agreed on the order itself (as on the Foil Order System's PO).
 *
 * Every PO made is kept as a version on the order (files.po_versions), with the
 * rows it printed, so an edit makes a new version only when the PO would change.
 */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { db, utcnow } from './db.js';
import { ApiError } from './errors.js';
import { audit } from './audit.js';
import { saveFile } from './files.js';
import { roundToHalf } from './money.js';
import { SQ_INCH_TYPES, TOOL_LABELS } from './config.js';
import { jobCodesOf } from './erp.js';

const FOOTER = 'Please quote this order number on your bill and attach this PO.';
const GROUP_FOOTER = 'Please quote this PO number and the number of each tool on your bill, and attach this PO.';
const TITLES = {
	die: 'DIE ORDER CONFIRMATION - Packaging Jobs',
	emboss_block: 'EMBOSS BLOCK ORDER CONFIRMATION',
	foil_block: 'FOIL BLOCK ORDER CONFIRMATION - Packaging Jobs',
	com_die: 'DIE ORDER CONFIRMATION - Commercial Jobs',
	com_emboss: 'EMBOSS BLOCK ORDER CONFIRMATION - Commercial Jobs',
	com_foil: 'FOIL BLOCK ORDER CONFIRMATION - Commercial Jobs',
	film: 'POSITIVE FILM ORDER CONFIRMATION',
	neg_film: 'NEGATIVE FILM ORDER CONFIRMATION',
	ep: 'EP ORDER CONFIRMATION',
	foil_work: 'FOIL STAMPING JOB WORK ORDER',
};
const NUMBER_LABEL = {
	die: 'Die No', emboss_block: 'Order No', foil_block: 'Order No', com_die: 'Die No', com_emboss: 'Order No', com_foil: 'Order No', film: 'Order No', neg_film: 'Order No', ep: 'Order No', foil_work: 'PO No',
};
const SQ_INCH = new Set(SQ_INCH_TYPES);

/** 2026-11-26 -> 26/11/2026 */
export function ddmmyyyy(iso) {
	if (!iso) return '';
	const s = String(iso).slice(0, 10);
	return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
}

/** India time as dd/mm/yyyy hh:mm. */
export function istStamp(dt) {
	const d = new Date(new Date(dt).getTime() + 5.5 * 3600_000).toISOString();
	return `${ddmmyyyy(d)} ${d.slice(11, 16)}`;
}

export function numberText(o) {
	if (o.tool_type === 'foil_work' && o.po_no) return o.po_no;
	let n = String(o.tool_no !== null && o.tool_no !== undefined ? o.tool_no : o.order_code);
	if (o.repeat_no) n += ` (RPT ORDER ${o.repeat_no})`;
	return n;
}

/** 20.0 -> "20", 18.50 -> "18.5" */
const fmt = (v) => String(Number(v));

/** Block or plate size including the vendor's border, as the estimate worked it out. */
export function agreedSize(o) {
	let size = o.estimate?.size_cm;
	const spec = o.spec || {};
	if (!size && spec.width_cm && spec.height_cm) {
		let w = Number(spec.width_cm) + 2; // border as agreed: 2 cm
		let hgt = Number(spec.height_cm) + 2;
		if (o.tool_type === 'emboss_block') {
			w = roundToHalf(w);
			hgt = roundToHalf(hgt);
		}
		size = { w: Number(w.toFixed(6)), h: Number(hgt.toFixed(6)) };
	}
	if (!size) return null;
	return `${fmt(size.w)} x ${fmt(size.h)} cm (border included)`;
}

/** The rows every tool of a shared PO has in common; they are printed once, at the top. */
const SHARED_ROWS = new Set(['Order Date', 'Supplier Name', 'Drop Off At', 'Plan Date']);

/** The label / value rows printed on the PO. Also used to tell whether an edit changed the PO. */
export function poRows(o, vendorName) {
	const t = o.tool_type;
	const spec = o.spec || {};
	const rows = [
		[NUMBER_LABEL[t], numberText(o)],
		['Order Code', o.order_code],
		['Order Date', ddmmyyyy(o.order_date)],
		['Supplier Name', vendorName],
		['Descriptions', o.description || ''],
	];
	if (t === 'foil_work') {
		const money = (v) => (v === null || v === undefined ? '' : `Rs ${Number(v).toFixed(2)}`);
		rows.push(['Job No', jobCodesOf(o).join(', ')], ...(o.so_no && !o.job_code ? [[soLabel(o.so_no), o.so_no]] : []), ['Client', o.client || ''], ['Sales Person', spec.sales_person || ''],
			['Foil Type', spec.foil_type || ''], ['Foil Colour', spec.foil_colour || '']);
		if (spec.foil_description) rows.push(['Foil Description', spec.foil_description]);
		rows.push(['Quantity', spec.quantity ? String(spec.quantity) : ''], ['Ups', o.ups ? String(o.ups) : '1'],
			['Rate per impression', money(spec.rate)], ['Amount', money(o.estimate?.total)]);
		if (spec.delivery_date) rows.push(['Delivery Date', ddmmyyyy(spec.delivery_date)]);
	} else if (SQ_INCH.has(t)) {
		rows.push(['Job No', jobCodesOf(o).join(', ')]);
		if (o.so_no && !o.job_code) rows.push([soLabel(o.so_no), o.so_no]);
		if (spec.requested_by) rows.push(['Requested By', spec.requested_by]);
		if (spec.sq_inch) rows.push(['Area', `${fmt(spec.sq_inch)} sq inch`]);
	} else if (t === 'die') {
		const ups = o.ups ? `${o.ups}${o.ups_mixed ? ' MIXED' : ''}` : o.ups_text || '';
		rows.push(['Machine', spec.machine || ''], ['BOARD GSM', spec.board || ''], ['Emboss', spec.emboss || ''], ['Wood Size', spec.wood_size || ''], ['Ups', ups]);
		for (const [label, key] of [['Pertinax', 'pertinax'], ['Nick', 'nick']]) if (spec[key]) rows.push([label, spec[key]]);
		if (spec.sq_inch) rows.push(['Area', `${fmt(spec.sq_inch)} sq inch`]);
	} else {
		rows.push([t === 'emboss_block' ? 'Plate Size (male and female)' : 'Block Size', agreedSize(o) || '']);
		if (t === 'foil_block') rows.push(['Pieces', String(spec.pieces || '')], ['Thickness', spec.thickness || ''], ['Metal', spec.metal || '']);
		if (o.ups) rows.push(['Ups', String(o.ups)]);
	}
	if (o.drop_off) rows.push(['Drop Off At', o.drop_off]);
	if (o.plan_date) rows.push(['Plan Date', ddmmyyyy(o.plan_date)]);
	if (o.remarks) rows.push(['Remarks', o.remarks]);
	return rows;
}

/**
 * The rows of a PO with several tools: what they share, then each tool under its
 * own heading. A heading is a row of one cell: ['1. DIE-3801'].
 */
export function groupRows(tools, vendorName) {
	const rows = [['PO No', tools[0].po_group.no], ...poRows(tools[0], vendorName).filter(([k]) => SHARED_ROWS.has(k)), ['Tools on this PO', String(tools.length)]];
	tools.forEach((o, i) => {
		rows.push([`${i + 1}. ${o.order_code}`], ...poRows(o, vendorName).filter(([k]) => !SHARED_ROWS.has(k) && k !== 'Order Code'));
	});
	return rows;
}

/** The orders a PO prints: every tool of a shared PO that is not cancelled, else the order alone. */
export async function poTools(o) {
	if (!o.po_group) return [o];
	return db().collection('orders').find({ 'po_group.id': o.po_group.id, cancelled: { $ne: true } }).sort({ 'po_group.line': 1 }).toArray();
}

const rowsFor = (tools, name) => (tools[0].po_group ? groupRows(tools, name) : poRows(tools[0], name));

/**
 * What tells one PO from another: its PO number (the foil job work PO number,
 * otherwise the order code), the job card number or, before there is one, the
 * sales order number, the MIS numbers, the client and the job name (the
 * product of a packaging order, the description of the others).
 */
export function poRef(o) {
	const job = jobCodesOf(o).join(', ');
	return {
		po: String(o.po_group?.no || (o.tool_type === 'foil_work' && o.po_no) || o.order_code || '').trim(),
		// no job card: the sales order (SO SL...), or an unordered job's own number (UN-004300)
		job: job ? `JOB ${job}` : !String(o.so_no || '').trim() ? '' : /^UN-/i.test(String(o.so_no).trim()) ? String(o.so_no).trim() : `SO ${String(o.so_no).trim()}`,
		mis: (o.mis_numbers || []).map((x) => String(x).trim()).filter(Boolean).join(', '),
		client: String(o.client || '').trim(),
		jobName: String(o.product || o.description || '').trim(),
	};
}

/** The PO row for the number of a job with no job card: a sales order, or an unordered job (UN-...). */
const soLabel = (v) => (/^\s*UN-/i.test(String(v)) ? 'Unordered No' : 'SO No');

/** 'PO DIE-2883 Cutting die - JOB J09967_26_27 - MIS 13602 - <client> - <job name>.pdf' */
export function poFilename(o) {
	const clean = (v) => String(v || '').replace(/[\/:*?"<>|\r\n]+/g, '-').replace(/\s+/g, ' ').trim();
	const r = poRef(o);
	const parts = [`PO ${clean(r.po)} ${TOOL_LABELS[o.tool_type] || ''}`.trim(), r.job, r.mis && `MIS ${r.mis}`, r.client, r.jobName]
		.map(clean).filter(Boolean);
	return parts.join(' - ').slice(0, 180).trim() + '.pdf';
}

/**
 * The city on the PO: the company's city for the main plant (the first on the
 * Settings plant list), the plant's own name for any other plant.
 */
export function cityFor(o, company, plants = []) {
	const plant = String(o.plant || '').trim().toLowerCase();
	const main = String(plants[0] || '').trim().toLowerCase();
	if (plant && main && plant !== main) return plant.replace(/\b[a-z]/g, (c) => c.toUpperCase());
	return String(company.city || '').trim();
}

// ------------------------------------------------------------------ the PDF

/** Only what the standard PDF fonts can print. */
export function pdfText(s) {
	return String(s ?? '')
		.replace(/[‐-―]/g, '-')
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/₹/g, 'Rs')
		.replace(/[^\x20-\x7e\xa0-\xff\n]/g, '');
}

/** Words into lines that fit `width` points; a word longer than a line is cut. */
export function wrap(text, font, size, width) {
	const out = [];
	for (const para of pdfText(text).replace(/\r/g, '').split('\n')) {
		let line = '';
		for (const word of para.split(/\s+/).filter(Boolean)) {
			const next = line ? `${line} ${word}` : word;
			if (font.widthOfTextAtSize(next, size) <= width) {
				line = next;
				continue;
			}
			if (line) out.push(line);
			let w = word;
			while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
				let cut = w.length - 1;
				while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut -= 1;
				out.push(w.slice(0, cut));
				w = w.slice(cut);
			}
			line = w;
		}
		out.push(line);
	}
	return out.length ? out : [''];
}

const MM = 72 / 25.4;

/** orders: the order on the PO (or or every tool of a shared PO). */
export async function buildPoPdf(orders, vendorName, company, version, generatedAt, generatedBy, plants = []) {
	const tools = [orders].flat();
	const o = tools[0];
	const doc = await PDFDocument.create();
	doc.setTitle(poFilename(o).slice(0, -4));
	doc.setAuthor(pdfText(company.name || ''));
	doc.setCreator('Die and Block Purchase Portal');
	doc.setProducer('Die and Block Purchase Portal');
	const f = {
		r: await doc.embedFont(StandardFonts.Helvetica),
		b: await doc.embedFont(StandardFonts.HelveticaBold),
		bo: await doc.embedFont(StandardFonts.HelveticaBoldOblique),
	};
	let page = doc.addPage([595.28, 841.89]); // A4
	const left = 20 * MM;
	const width = 595.28 - 40 * MM;
	const colW = [width * 0.38, width * 0.62];
	const PAD = { l: 6, r: 6, t: 4, b: 5 };
	const black = rgb(0, 0, 0);

	// rows: [{ cells: [{ lines, font, size, leading, center }], span }]
	const head = (text) => ({ span: true, cells: [{ text, font: f.bo, size: 12, leading: 15, center: true }] });
	const cell = (text, bold = false) => ({ text, font: bold ? f.b : f.r, size: 10.5, leading: 13 });
	const rows = [head(`${company.name || ''} ${cityFor(o, company, plants)}`.trim()), head(TITLES[o.tool_type])];
	for (const [label, value] of rowsFor(tools, vendorName)) {
		if (value === undefined) rows.push({ span: true, section: true, cells: [cell(label, true)] });
		else rows.push({ cells: [cell(label), cell(value, label === NUMBER_LABEL[o.tool_type] || label === 'Order Code' || label === 'PO No')] });
	}
	rows.push({ span: true, footer: true, cells: [cell(o.po_group ? GROUP_FOOTER : FOOTER, true)] });

	for (const row of rows) {
		row.cells.forEach((c, i) => {
			const w = (row.span ? width : colW[i]) - PAD.l - PAD.r;
			c.lines = wrap(c.text, c.font, c.size, w);
		});
		row.height = Math.max(...row.cells.map((c) => c.lines.length * c.leading)) + PAD.t + PAD.b;
	}

	let top = 841.89 - 20 * MM;
	const bottom = 20 * MM;
	for (const [i, row] of rows.entries()) {
		// a tool's heading is not left alone at the foot of a page
		const need = row.height + (row.section ? rows[i + 1].height : 0);
		if (top - need < bottom && top < 841.89 - 20 * MM) {
			page = doc.addPage([595.28, 841.89]);
			top = 841.89 - 20 * MM;
		}
		const y = top - row.height;
		if (row.section) page.drawRectangle({ x: left, y, width, height: row.height, color: rgb(0.9, 0.93, 0.96) });
		if (row.footer) page.drawRectangle({ x: left, y, width, height: row.height, color: rgb(1, 0xf3 / 255, 0xc4 / 255) });
		let x = left;
		row.cells.forEach((c, i) => {
			const w = row.span ? width : colW[i];
			c.lines.forEach((line, k) => {
				const tw = c.font.widthOfTextAtSize(line, c.size);
				const tx = c.center ? x + (w - tw) / 2 : x + PAD.l;
				const baseline = top - PAD.t - k * c.leading - c.size * 0.93;
				if (line) page.drawText(line, { x: tx, y: baseline, size: c.size, font: c.font, color: black });
			});
			x += w;
		});
		// grid: the row's box, and the middle line on two-column rows
		page.drawRectangle({ x: left, y, width, height: row.height, borderColor: black, borderWidth: 0.6 });
		if (!row.span) page.drawLine({ start: { x: left + colW[0], y }, end: { x: left + colW[0], y: top }, thickness: 0.6, color: black });
		top = y;
	}
	const note = pdfText(`PO version ${version} · generated ${istStamp(generatedAt)} by ${generatedBy}`);
	page.drawText(note, { x: left, y: top - 4 * MM - 8, size: 8, font: f.r, color: rgb(0.5, 0.5, 0.5) });
	return Buffer.from(await doc.save());
}

// ------------------------------------------------------------------ email text

/** Subject "REQ <MACHINE> DIE | PO <no> | JOB <no> | MIS <no> | <JOB NAME>" and the body in the style prepress uses today. */
export function emailText(o, vendor, userName, tools = [o]) {
	const machines = new Set(tools.map((x) => String(x.spec?.machine || '').trim()));
	const mixed = o.tool_type === 'die' && machines.size > 1; // then each die says its own machine
	let what;
	if (o.tool_type === 'die') {
		// the machine's make in front ("<MAKE> DIE") unless the die is a manual one, or the dies are for different machines
		const make = mixed ? '' : [...machines][0].split(/\s+/)[0].toUpperCase();
		what = make && make !== 'MANUAL' && !/^\d/.test(make) ? `${make} DIE` : 'DIE';
	} else {
		what = {
			emboss_block: 'EMBOSS BLOCK', foil_block: 'FOIL BLOCK', com_die: 'DIE', com_emboss: 'EMBOSS BLOCK', com_foil: 'FOIL BLOCK',
			film: 'POSITIVE FILM', neg_film: 'NEGATIVE FILM', ep: 'EP', foil_work: 'FOIL STAMPING',
		}[o.tool_type] || 'ORDER';
	}
	const lines = [
		'DEAR SIR,',
		`PLEASE PROCESS THE ATTACHED FILE AS ${what}.`,
		o.po_group
			? `THE PO IS ATTACHED FOR THESE ${tools.length} TOOLS. PLEASE QUOTE THE PO NUMBER ${o.po_group.no} AND EACH ORDER NUMBER (${tools.map((x) => x.order_code).join(', ')}) AND ATTACH THE PO WITH YOUR BILL.`
			: `THE PO IS ATTACHED FOR THIS JOB. PLEASE QUOTE THE ORDER NUMBER ${o.order_code} AND ATTACH THE PO WITH YOUR BILL.`,
		...tools.map((x, i) => `${i + 1}. ${x.description || x.order_code}${mixed && x.spec?.machine ? ` (${String(x.spec.machine).trim().toUpperCase()})` : ''}`),
	];
	if (o.plan_date) lines.push(`REQUIRED BY ${ddmmyyyy(o.plan_date)}`);
	if (o.drop_off) lines.push(`DROP OFF AT: ${String(o.drop_off).toUpperCase()}`);
	lines.push('', 'Regards,', String(userName || '').trim(), 'Prepress Team');
	// the tool, PO number, job card (or sales order) number, MIS and job name, so a vendor's mails can be told apart
	const r = poRef(o);
	const subject = ['REQ ' + what + (tools.length > 1 ? ` X ${tools.length}` : ''), r.po && `PO ${r.po}`, r.job, r.mis && `MIS ${r.mis}`, r.jobName].filter(Boolean).join(' | ').toUpperCase();
	return { to: vendor?.email || '', subject, body: lines.join('\n') };
}

// ------------------------------------------------------------------ versions

export async function vendorOf(o) {
	return o.vendor_id ? db().collection('vendors').findOne({ _id: o.vendor_id }) : null;
}

export const vendorName = (o, v) => (v ? v.name : o.vendor_raw || '');

/** Make the next PO version for an order and store it. */
export async function generatePo(o, user, reason = 'generate') {
	if (o.cancelled) throw new ApiError(409, 'A cancelled order has no PO');
	const tools = await poTools(o);
	const v = await vendorOf(o);
	const settings = (await db().collection('settings').findOne({ _id: 'global' })) || {};
	const versions = tools.flatMap((x) => x.files?.po_versions || []);
	const version = Math.max(0, ...versions.map((x) => x.version || 0)) + 1;
	const now = utcnow();
	const pdf = await buildPoPdf(tools, vendorName(o, v), settings.company || {}, version, now, user.name || '', settings.lists?.plant || []);
	const f = await saveFile(pdf, poFilename(o), 'po', 'application/pdf', user);
	const entry = {
		version, file_id: f._id, generated_at: now, generated_by: user._id, generated_by_name: user.name ?? null, reason,
		rows: rowsFor(tools, vendorName(o, v)),
	};
	// a shared PO is kept on every tool it prints, so each order page and bill packet has it
	await db().collection('orders').updateMany({ _id: { $in: tools.map((x) => x._id) } }, { $push: { 'files.po_versions': entry } });
	for (const x of tools) await audit(user, 'order', x._id, 'po', null, { version, file_id: f._id, reason });
	return entry;
}

/** True when what the PO would print differs from the latest version. */
export async function poChanged(o) {
	const versions = o.files?.po_versions || [];
	if (!versions.length) return true;
	const v = await vendorOf(o);
	return JSON.stringify(rowsFor(await poTools(o), vendorName(o, v))) !== JSON.stringify(versions[versions.length - 1].rows);
}

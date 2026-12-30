/**
 * Read a Google Sheets register into order rows. Four workbooks are known:
 *   - Die Block Register - Packaging.xlsx: dies, emboss and foil blocks (MIS numbers);
 *   - Die Block Register - Commercial.xlsx: commercial dies, foil and emboss blocks
 *     (ERP job numbers, priced per square inch);
 *   - Kongsberg Cutting Register.xlsx: the positive films bought from outside
 *     (its in-house keyline drawings are skipped);
 *   - Foil Order System.xlsx: foil stamping job work POs.
 * The workbook is told apart by its tabs (workbookKind).
 *
 * Pure: no database. Reads only the three data tabs and applies the build
 * spec's cleaning rules. Dates are 'YYYY-MM-DD' strings throughout.
 *
 * Cells are read raw (no date conversion by the reader); a number cell with a
 * date format becomes an XDate, so a typed date and a number in a date column
 * are told apart the way the sheet shows them.
 */

import XLSX from 'xlsx';
import { createHash } from 'node:crypto';
import { normaliseWoodSize } from '../estimate.js';
import { money } from '../money.js';

export const TAB_DIE = 'DIE ORDER DATA';
export const TAB_EMBOSS = 'EMBOSS BLOCK ORDER';
export const TAB_FOIL = 'FOIL BLOCK ORDER DATA';

/** Column indexes (0-based) per tab. */
export const COLS = {
	die: {
		tab: TAB_DIE, number: 0, date: 1, name: 2, ups: 3, dimension: 4, board: 5, machine: 6, pertinax: 7, nick: 8, wood: 9,
		emboss: 10, attached: 11, vendor: 12, received: 13, plan_date: 14, received_date: 15, roll_length: 16, rate: 17,
		sheet_tentative: 18, inv_no: 19, inv_val: 20, inv_date: 21, entry_date: 22,
	},
	emboss_block: {
		tab: TAB_EMBOSS, number: 0, date: 1, name: 2, ups: 3, attached: 4, vendor: 5, remarks: 6, received: 7, plan_date: 8,
		received_date: 9, inv_no: 10, inv_val: 11, inv_date: 12, entry_date: 13, sheet_tentative: 15,
	},
	foil_block: {
		tab: TAB_FOIL, number: 0, date: 1, name: 2, ups: 3, attached: 4, vendor: 5, remarks: 6, received: 7, plan_date: 8,
		received_date: 9, inv_no: 10, inv_val: 11, inv_date: 12, entry_date: 13,
	},
};
/** Commercial register: the tabs share two names with the packaging one, so the workbook is told apart by its emboss tab. */
const COM_BLOCK = { number: 0, date: 1, job: 2, name: 3, vendor: 4, requested_by: 5, received: 6, plan_date: 7, received_date: 8, rate: 9, sheet_tentative: 10, inv_no: 11, inv_val: 12, entry_date: 13 };
export const COMMERCIAL_COLS = {
	com_die: {
		tab: TAB_DIE, number: 0, date: 1, job: 2, name: 3, vendor: 4, requested_by: 5, received: 6, plan_date: 7, received_date: 8, sq_inch: 9, rate: 10,
		sheet_tentative: 11, inv_no: 12, inv_val: 13, inv_date: 14, entry_date: 15,
	},
	com_foil: { tab: TAB_FOIL, ...COM_BLOCK },
	com_emboss: { tab: 'EMBOSS BLOCK ORDER DATA', ...COM_BLOCK },
};
export const TAB_FILM = 'KEYLINE DRAWING_POSITIVE';
const FILM_DETAIL = /^\s*F(?:ILM|LIM)\s*$/i;
const DRAWING_DETAIL = /^\s*DRAWING\s*$/i;
export const FILM_COLS = {
	film: {
		tab: TAB_FILM, number: 0, date: 1, name: 2, detail: 3, vendor: 4, sq_inch: 5, rate: 6, sheet_tentative: 7, inv_no: 8, inv_val: 9, inv_date: 10, entry_date: 11,
		// films bought from outside: not drawings, not films sent by mail, and not made by anyone who
		// also makes drawings in this sheet (the in-house operators)
		inHouse: (at) => (DRAWING_DETAIL.test(s(at('detail')) || '') ? s(at('vendor')) : null),
		keep: (at, inHouse) => {
			const who = (s(at('vendor')) || '').toUpperCase();
			return FILM_DETAIL.test(s(at('detail')) || '') && !!who && who !== 'MAIL' && !inHouse.has(who);
		},
	},
};
export const TAB_FOIL_WORK = 'Data';
export const FOIL_WORK_COLS = {
	po: 0, vendor: 2, job: 5, client: 6, name: 7, sales_person: 8, foil_type: 9, foil_colour: 10, foil_description: 11,
	quantity: 13, ups: 14, rate: 15, amount: 16, date: 17, delivery_date: 18, inv_no: 20, inv_val: 21, inv_date: 22, entry_date: 23,
};
export const CODE_PREFIX = {
	die: 'DIE', emboss_block: 'EMB', foil_block: 'FOIL', com_die: 'C-DIE', com_emboss: 'C-EMB', com_foil: 'C-FOIL', film: 'FILM', neg_film: 'NFILM', ep: 'EP', foil_work: 'FJW',
};
const EARLIEST = '2019-01-01';
const INVOICE_BEFORE_ORDER_DAYS = 3;
const REPEAT_WORDS = /\b(RPT|RP|REPEAT|RE\s*ORDER|REORDER)\b/i;

/** A date cell: the day, and the text the sheet's value prints as. */
export class XDate {
	constructor(y, m, d, H = 0, M = 0, S = 0, us = 0) {
		const p = (n, w = 2) => String(n).padStart(w, '0');
		this.date = `${p(y, 4)}-${p(m)}-${p(d)}`;
		this.text = `${this.date} ${p(H)}:${p(M)}:${p(S)}${us ? `.${p(us, 6)}` : ''}`;
	}
}

/**
 * An Excel date serial as a date and time, as the Python reader (openpyxl) gave it: day 0 is
 * 30 Dec 1899, serials below 60 are a day later (Excel's 1900 leap-day bug), times to the
 * microsecond. Beyond year 9999 it is not a date: '#VALUE!'.
 */
export function fromSerial(v) {
	let days = Math.floor(v);
	let us = Math.round((v - days) * 86400e6);
	if (us >= 86400e6) {
		days += 1;
		us -= 86400e6;
	}
	if (days > 0 && days < 60) days += 1;
	const d = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
	if (!Number.isFinite(d.getTime()) || d.getUTCFullYear() > 9999 || d.getUTCFullYear() < 1) return '#VALUE!';
	const secs = Math.floor(us / 1e6);
	return new XDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60, us % 1e6);
}

// ---------------------------------------------------------------- dates

export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const dmy = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const plusYear = (iso) => `${String(Number(iso.slice(0, 4)) + 1).padStart(4, '0')}${iso.slice(4)}`;

/** India date today. */
export function todayIST() {
	return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

export function financialYear(iso) {
	if (!iso) return null;
	const y = Number(iso.slice(0, 4));
	const start = Number(iso.slice(5, 7)) >= 4 ? y : y - 1;
	const two = (n) => String(((n % 100) + 100) % 100).padStart(2, '0');
	return `${two(start)}-${two(start + 1)}`;
}

// ---------------------------------------------------------------- cell cleaning

/** Text of a cell, trimmed; null when blank. Whole numbers print without ".0". */
export function s(v) {
	if (v === null || v === undefined) return null;
	let out;
	if (v instanceof XDate) out = v.text;
	else if (typeof v === 'boolean') out = v ? 'True' : 'False';
	else out = String(v);
	out = out.trim();
	return out || null;
}

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim());

/** [date, reason]: a real date in range, else [null, why]. Blank -> [null, null]. */
export function cleanDate(v, today) {
	if (blank(v)) return [null, null];
	if (!(v instanceof XDate)) return [null, `date '${s(v)}' is not a real date`];
	const d = v.date;
	if (d < EARLIEST || d > today) return [null, `date ${d} is before 2019 or after today`];
	return [d, null];
}

const UPS_RE = /^\s*(\d+(?:\.0+)?)\s*(UPS?|UP'S)?\s*$/i;

/** '2 UPS', '2UPS', '2.0' -> 2. Mixed values keep their text and set the flag. -> [ups, text, mixed] */
export function cleanUps(v) {
	const text = s(v);
	if (text === null) return [null, null, false];
	const m = UPS_RE.exec(text);
	if (m) return [Math.trunc(Number(m[1])), text, false];
	const several = /\d\s*[+&-]\s*\d/.test(text); // '6+6 (JUMBLE)', '10+4+2', '2-4UPS'
	const mixed = several || /MIX|JUMBLE/i.test(text);
	const lead = /^\s*(\d+)\s*UPS?(?![A-Z])/i.exec(text);
	if (lead && !several) return [Number(lead[1]), text, mixed]; // '1 UP MIXED', '3UPS_RN'
	return [null, text, mixed];
}

const DIM3_RE = /(\d+(?:\.\d+)?)\s*[xX*]\s*(\d+(?:\.\d+)?)\s*[xX*]\s*(\d+(?:\.\d+)?)/;
const DIM2_RE = /(\d+(?:\.\d+)?)\s*[xX*]\s*(\d+(?:\.\d+)?)/;

/** '92X49X230' -> {l, b, h}; '233X120' -> {l, b, h: null}; MIXED / NA -> null. */
export function cleanDimension(v) {
	const text = s(v);
	if (!text) return null;
	let m = DIM3_RE.exec(text);
	if (m) return { l: Number(m[1]), b: Number(m[2]), h: Number(m[3]) };
	m = DIM2_RE.exec(text);
	if (m) return { l: Number(m[1]), b: Number(m[2]), h: null };
	return null;
}

export function cleanWood(v) {
	const text = s(v);
	if (!text || !/\d/.test(text)) {
		return text && !['NA', 'N\\A', 'N/A'].includes(text.toUpperCase()) ? text.toUpperCase() : null;
	}
	return normaliseWoodSize(text);
}

/** [value, reason] */
export function cleanMoney(v) {
	if (blank(v)) return [null, null];
	if (typeof v === 'number') return [round2(v), null];
	const stripped = String(v instanceof XDate ? v.text : v).replace(/[^\d.\-]/g, '');
	const n = /^-?(\d+\.?\d*|\.\d+)$/.test(stripped) ? Number(stripped) : NaN;
	if (!Number.isFinite(n)) return [null, `value '${s(v)}' is not a number`];
	return [round2(n), null];
}

/** Two places on the number as stored, like Python's round(x, 2): 1421.975 is held as 1421.97499... -> 1421.97. */
function round2(x) {
	const exact = x.toFixed(20); // the stored number's exact digits (enough for an exact half)
	const tie = /^(-?\d+\.\d\d)50*$/.exec(exact);
	if (tie) {
		// an exact half paisa (1722.125): Python rounds to the even paisa
		const down = tie[1];
		return Number(Number(down.slice(-1)) % 2 === 0 ? down : x.toFixed(2));
	}
	return Number(x.toFixed(2));
}

// ---------------------------------------------------------------- name parsing

/** '12808 09 & 10 & 13257' -> ['12808', '12809', '12810', '13257']. */
export function expandNumbers(segment) {
	const out = [];
	for (let tok of segment.match(/\d+/g) || []) {
		const prev = out[out.length - 1];
		if (prev && tok.length < prev.length) tok = prev.slice(0, prev.length - tok.length) + tok;
		out.push(tok);
	}
	return out;
}

export function parseMisNumbers(name) {
	const segs = name.split('_');
	let out = [];
	segs.forEach((seg, i) => {
		const m = /^\s*MIS\s*[-\s]?\s*([\d\s&,]+)$/i.exec(seg);
		if (m) out.push(...expandNumbers(m[1]));
		else if (/^\s*MIS\s*$/i.test(seg)) {
			for (const nxt of segs.slice(i + 1)) {
				if (/^[\d\s&,]+$/.test(nxt) && /\d/.test(nxt)) out.push(...expandNumbers(nxt));
				else break;
			}
		}
	});
	if (!out.length) {
		// emboss / foil style: '9462-1_13969_...' or '5041-1_1898 & 1899 & 1900_...'
		const m = /^\s*\d{3,5}-\d+_(?:\d{3,5}-\d+_)*([\d\s&,]+)_/.exec(name);
		if (m) out = expandNumbers(m[1]);
	}
	if (!out.length) {
		// die name without the MIS label: 'DIE_1201_50808 09 & 10_AB...'
		const m = /^\s*DIE[_\-\s]*\d+_([\d\s&,]+)_/i.exec(name);
		if (m && /\d{4}/.test(m[1])) out = expandNumbers(m[1]);
	}
	if (!out.length) {
		// MIS number(s) first: '51402_PM000001...' or '51371 & 51372_BRAND...'
		const m = /^\s*(\d{4,5}(?:\s*[&,]\s*\d{2,5})*)_/.exec(name);
		if (m) out = expandNumbers(m[1]);
	}
	return [...new Set(out)];
}

/** A commercial job written in a name: 'JOB NO-9741_...' or 'J07646_...' -> '9741' / 'J07646'. */
export function jobNoIn(name) {
	const m = /\bJOB\s*NO[\s.:-]*J?0*(\d{3,5})(?!\d)/i.exec(name) || /^\s*(J\d{4,6})(?=[_\s]|$)/i.exec(name);
	return m ? m[1].toUpperCase() : null;
}

export function parseJobCode(name) {
	const m = /^\s*(\d{3,5}-\d{1,2})(?=_|\s|$)/.exec(name);
	return m ? m[1] : null;
}

// ---------------------------------------------------------------- number cell

/** -> [tool number, original text if not a plain number, has marker, explicit repeat count] */
export function parseNumberCell(v) {
	if (blank(v)) return [null, null, false, null];
	if (typeof v === 'number' || typeof v === 'boolean') return [Math.trunc(Number(v)), null, false, null];
	const text = s(v);
	const m = /^\s*(\d+)/.exec(text);
	if (!m) return [null, text, false, null];
	const rest = text.slice(m[0].length);
	if (!rest.trim()) return [Number(m[1]), null, false, null];
	let count = null;
	const rep = REPEAT_WORDS.exec(rest);
	if (rep) {
		const c = /(\d+)/.exec(rest.slice(rep.index + rep[0].length));
		count = c ? Number(c[1]) : null;
	}
	return [Number(m[1]), text, true, count];
}

// ---------------------------------------------------------------- reading the workbook

const ERRORS = { 0: '#NULL!', 7: '#DIV/0!', 15: '#VALUE!', 23: '#REF!', 29: '#NAME?', 36: '#NUM!', 42: '#N/A', 43: '#GETTING_DATA' };

function cellValue(cell) {
	if (!cell || cell.t === 'z') return null;
	if (cell.t === 'e') return ERRORS[cell.v] ?? cell.w ?? '#VALUE!';
	if (cell.t === 'n') {
		if (cell.v === undefined || cell.v === null) return null;
		if (cell.z && XLSX.SSF.is_date(cell.z)) return fromSerial(cell.v);
		return cell.v;
	}
	if (cell.t === 'd') {
		const d = cell.v instanceof Date ? cell.v : new Date(cell.v);
		return new XDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
	}
	return cell.v ?? null; // 's' text, 'b' true/false
}

/** Rows of cell values from row 2 down, with their 1-based sheet row numbers. */
function* sheetRows(ws, width) {
	if (!ws || !ws['!ref']) return;
	const range = XLSX.utils.decode_range(ws['!ref']);
	for (let r = Math.max(1, range.s.r); r <= range.e.r; r++) {
		const row = [];
		for (let c = 0; c < width; c++) row.push(cellValue(ws[XLSX.utils.encode_cell({ r, c })]));
		yield [r + 1, row];
	}
}

export function readWorkbook(data) {
	return XLSX.read(data, { type: 'buffer', cellNF: true, cellDates: false, cellHTML: false, cellText: false, cellStyles: true });
}

// ---------------------------------------------------------------- main

const rowHash = (...parts) => createHash('sha1').update(parts.map((p) => (p === null || p === undefined ? 'None' : String(p))).join('|')).digest('hex').slice(0, 6).toUpperCase();

export function orderCode(toolType, toolNo, repeatNo = 0, dupNo = 0) {
	let code = `${CODE_PREFIX[toolType]}-${toolNo}`;
	if (toolType === 'foil_work') throw new Error('foil job work codes carry the PO year: use foilWorkCode');
	if (repeatNo) code += `-R${repeatNo}`;
	if (dupNo) code += `-D${dupNo}`;
	return code;
}

/** A foil job work PO: 'FJW-25-26-405' (the year is the one printed on the PO). */
export function foilWorkCode(fy, n, dupNo = 0) {
	return `FJW-${fy}-${n}${dupNo ? `-D${dupNo}` : ''}`;
}

/** 'CDC/FOIL-PO/405/25-26', '002/2020-21', 'CDC/2/2022-23' -> { no: 405, fy: '25-26' }; else null. */
export function parseFoilPo(text) {
	const m = /(\d+)\s*\/\s*(?:\d{2})?(\d{2})\s*-\s*(?:\d{2})?(\d{2})\s*$/.exec(String(text ?? ''));
	return m ? { no: Number(m[1]), fy: `${m[2]}-${m[3]}` } : null;
}

export const KINDS = {
	packaging: 'Die Block Register - Packaging',
	commercial: 'Die Block Register - Commercial',
	film: 'Kongsberg Cutting Register (positive films)',
	foil_work: 'Foil Order System (foil job work)',
};

/** Which register a workbook is, from its tabs. */
export function workbookKind(wb) {
	if (wb.SheetNames.includes(TAB_FILM)) return 'film';
	const data = wb.Sheets[TAB_FOIL_WORK];
	if (data && /^\s*PO\s*NO/i.test(String(data.A1?.v ?? ''))) return 'foil_work';
	if (wb.SheetNames.includes(COMMERCIAL_COLS.com_emboss.tab)) return 'commercial';
	return 'packaging';
}

const LAYOUTS = { packaging: COLS, commercial: COMMERCIAL_COLS, film: FILM_COLS };

/**
 * -> { kind, orders, issues, tabs: {tool_type: {tool_type, tab, rows_read, will_import, warnings, rejected,
 *      skipped, max_number, next_number, next_by_fy?}}, vendorNames: Map(raw -> count) }
 */
export function parseWorkbook(data, today) {
	const wb = readWorkbook(data);
	const kind = workbookKind(wb);
	const res = { kind, orders: [], issues: [], tabs: {}, vendorNames: new Map() };
	if (kind === 'foil_work') {
		parseFoilWork(wb.Sheets[TAB_FOIL_WORK], today, res);
		return res;
	}
	for (const [toolType, c] of Object.entries(LAYOUTS[kind])) {
		if (!wb.SheetNames.includes(c.tab)) {
			res.issues.push({ tool_type: toolType, row: 0, severity: 'rejected', reason: `tab '${c.tab}' not found`, order_code: null });
			res.tabs[toolType] = tabReport(toolType, c.tab);
			continue;
		}
		parseTab(wb.Sheets[c.tab], toolType, c, today, res);
	}
	return res;
}

/** A cell filled red (FF0000, CC0000...): strong red, little green and blue. */
export function isRed(cell) {
	const rgb = String(cell?.s?.fgColor?.rgb || '').slice(-6);
	if (!/^[0-9A-F]{6}$/i.test(rgb)) return false;
	const [r, g, b] = [0, 2, 4].map((i) => parseInt(rgb.slice(i, i + 2), 16));
	return r >= 0xb0 && g <= 0x40 && b <= 0x40;
}

function tabReport(toolType, tab) {
	return {
		tool_type: toolType, tab, rows_read: 0, will_import: 0, warnings: 0, rejected: 0, skipped: 0, max_number: 0,
		get next_number() { return this.max_number + 1; },
	};
}

function parseTab(ws, toolType, c, today, res) {
	const rep = (res.tabs[toolType] = tabReport(toolType, c.tab));
	const width = Math.max(...Object.values(c).filter((x) => typeof x === 'number')) + 1;
	const at = (row, key) => (c[key] === undefined ? null : row[c[key]] ?? null);
	const byJob = c.job !== undefined; // commercial: the job number has its own column, there are no MIS numbers
	const inHouse = new Set();
	if (c.inHouse) {
		for (const [, row] of sheetRows(ws, width)) {
			const who = c.inHouse((k) => at(row, k));
			if (who) inHouse.add(who.toUpperCase());
		}
	}
	const parsed = [];
	const tabIssues = [];
	const issue = (row, severity, reason) => tabIssues.push({ tool_type: toolType, row, severity, reason, order_code: null });

	for (const [rown, row] of sheetRows(ws, width)) {
		const name = s(at(row, 'name'));
		if (!name) continue; // blank or formula-only rows below the data
		rep.rows_read += 1;
		if (c.keep && !c.keep((k) => at(row, k), inHouse)) {
			rep.skipped += 1;
			continue;
		}
		if (name.toUpperCase().startsWith('TEST')) {
			issue(rown, 'rejected', `test row '${name}' skipped`);
			rep.rejected += 1;
			continue;
		}
		const issues = [];
		const [toolNo, numberText, marker, explicit] = parseNumberCell(at(row, 'number'));
		if (toolNo === null) issues.push(numberText === null ? 'no order number' : `order number '${numberText}' has no digits`);
		else if (marker && !REPEAT_WORDS.test(numberText || '')) issues.push(`number '${numberText}' treated as a further order of ${toolNo}`);

		let why;
		let orderDate;
		[orderDate, why] = cleanDate(at(row, 'date'), today);
		if (why) issues.push(`order ${why}; imported with a blank date`);
		const [planDate] = cleanDate(at(row, 'plan_date'), plusYear(today));
		let [receivedDate] = cleanDate(at(row, 'received_date'), today);
		let invDate;
		[invDate, why] = cleanDate(at(row, 'inv_date'), today);
		if (why) issues.push(`invoice ${why}`);
		let invVal;
		[invVal, why] = cleanMoney(at(row, 'inv_val'));
		if (why) issues.push(`invoice ${why}`);
		const invNo = s(at(row, 'inv_no'));
		// a day or two early is routine sheet entry; more than 3 days means the invoice bills another order
		if (invNo && orderDate && invDate && daysBetween(invDate, orderDate) > INVOICE_BEFORE_ORDER_DAYS) {
			issues.push(`invoice ${invNo} dated ${dmy(invDate)} is before the order date ${dmy(orderDate)}`);
		}

		const [ups, upsText, upsMixed] = cleanUps(at(row, 'ups'));
		const dimText = s(at(row, 'dimension'));
		let spec;
		if (COLS[toolType]) {
			spec = { attached: (s(at(row, 'attached')) || '').toUpperCase().replace(/ /g, '') || null };
			if (spec.attached) spec.attached = spec.attached.includes('MFG') ? 'PDF & MFG' : spec.attached;
		} else {
			const [sq] = cleanMoney(at(row, 'sq_inch'));
			spec = { requested_by: s(at(row, 'requested_by')), sq_inch: sq && sq > 0 ? sq : null };
		}
		if (toolType === 'die') {
			const up = (k) => (s(at(row, k)) || '').toUpperCase() || null;
			Object.assign(spec, {
				board: s(at(row, 'board')),
				machine: up('machine'),
				pertinax: up('pertinax'),
				nick: up('nick'),
				wood_size: cleanWood(at(row, 'wood')),
				emboss: up('emboss'),
			});
		}
		const remarks = at(row, 'remarks');
		const legacy = {
			row: rown,
			remarks: remarks instanceof XDate ? remarks.date : s(remarks),
			sheet_tentative: s(at(row, 'sheet_tentative')),
			roll_length: s(at(row, 'roll_length')),
			rate: s(at(row, 'rate')),
			entry_date: s(at(row, 'entry_date')),
			received_text: s(at(row, 'received')),
		};
		const vendorRaw = s(at(row, 'vendor'));
		if (vendorRaw) res.vendorNames.set(vendorRaw, (res.vendorNames.get(vendorRaw) || 0) + 1);

		const received = (s(at(row, 'received')) || '').toLowerCase() === 'yes';
		// a die row filled red in the packaging sheet: the die has been thrown away
		const discarded = toolType === 'die' && isRed(ws[XLSX.utils.encode_cell({ r: rown - 1, c: 0 })]);
		if (!received) receivedDate = null;
		parsed.push({
			tool_type: toolType, row: rown, tool_no: toolNo, repeat_no: 0, dup_no: 0, order_code: '',
			order_date: orderDate, description: name, mis_numbers: byJob ? [] : parseMisNumbers(name),
			job_code: byJob ? s(at(row, 'job')) : parseJobCode(name) ?? jobNoIn(name),
			ups, ups_text: upsText, ups_mixed: upsMixed,
			dimension_mm: toolType === 'die' ? cleanDimension(dimText) : null, dimension_text: dimText,
			spec, vendor_raw: vendorRaw, plan_date: planDate, received, received_date: receivedDate,
			inv_no: invNo, inv_val: invVal, inv_date: invDate, legacy_data: legacy,
			number_text: numberText, has_repeat_marker: marker, explicit_repeat: explicit,
			...(discarded ? { extra: { discarded: true, discarded_date: null, discard_reason: 'Marked red in the register', discarded_by: null, discarded_by_name: null } } : {}),
		});
		for (const msg of issues) issue(rown, 'warning', msg);
		if (toolNo) rep.max_number = Math.max(rep.max_number, toolNo);
	}

	numberRepeats(parsed, toolType, tabIssues);
	rep.will_import = parsed.length;
	rep.warnings = new Set(tabIssues.filter((i) => i.severity === 'warning').map((i) => i.row)).size;
	res.issues.push(...tabIssues);
	res.orders.push(...parsed);
}

/**
 * Give every row a repeat number and a unique order code.
 *
 * Per tool number, in date order: the first plain-number row is the original
 * (repeat 0); an explicit count after a repeat word is kept; other marked rows
 * take the next free count. A second plain row for the same number is a
 * duplicate: it keeps repeat 0 and gets a D2, D3... code.
 */
function numberRepeats(rows, toolType, issues) {
	const prefix = CODE_PREFIX[toolType];
	const groups = new Map();
	for (const o of rows) {
		if (o.tool_no === null) {
			o.order_code = `${prefix}-X-${rowHash(o.order_date, o.description, o.vendor_raw, o.row)}`;
			continue;
		}
		if (!groups.has(o.tool_no)) groups.set(o.tool_no, []);
		groups.get(o.tool_no).push(o);
	}
	const key = (o) => `${o.order_date || '9999-12-31'}|${String(o.row).padStart(9, '0')}`;
	const warn = (row, reason) => issues.push({ tool_type: toolType, row, severity: 'warning', reason, order_code: null });

	for (const [no, grp] of groups) {
		grp.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
		const used = new Set();
		const plain = grp.filter((o) => !o.has_repeat_marker);
		const marked = grp.filter((o) => o.has_repeat_marker);
		if (plain.length) {
			used.add(0);
			plain.slice(1).forEach((o, i) => {
				const k = i + 2;
				o.dup_no = k;
				warn(o.row, `number ${no} appears again without a repeat marker; imported as duplicate D${k}`);
			});
		} else if (marked.length) {
			marked.shift(); // no plain row: the earliest marked row is the original
			used.add(0);
		}
		for (const o of marked) {
			if (o.explicit_repeat && !used.has(o.explicit_repeat)) {
				o.repeat_no = o.explicit_repeat;
				used.add(o.repeat_no);
			}
		}
		let n = 1;
		for (const o of marked) {
			if (o.repeat_no === 0) {
				if (o.explicit_repeat) warn(o.row, `repeat ${o.explicit_repeat} of ${no} is used twice; numbered in date order`);
				while (used.has(n)) n += 1;
				o.repeat_no = n;
				used.add(n);
			}
		}
		for (const o of grp) o.order_code = orderCode(toolType, no, o.repeat_no, o.dup_no);
	}

	const seen = new Set();
	for (const o of rows) {
		if (seen.has(o.order_code)) o.order_code += `-${o.row}`; // same blank-number row twice: keep both
		seen.add(o.order_code);
	}
	const codeByRow = new Map(rows.map((o) => [o.row, o.order_code]));
	for (const i of issues) if (i.order_code === null && codeByRow.has(i.row)) i.order_code = codeByRow.get(i.row);
}

/** A date typed as text, '18/09/2020', as the sheet's date cells read. */
function typedDate(v) {
	const m = typeof v === 'string' ? /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(v) : null;
	if (!m) return v;
	const d = new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])));
	return d.getUTCDate() === Number(m[1]) ? new XDate(Number(m[3]), Number(m[2]), Number(m[1])) : v;
}

/** Foil Order System: one row per PO. Numbers start again each year, so the code carries the PO's year. */
function parseFoilWork(ws, today, res) {
	const c = FOIL_WORK_COLS;
	const toolType = 'foil_work';
	const rep = (res.tabs[toolType] = tabReport(toolType, TAB_FOIL_WORK));
	rep.max_by_fy = {};
	const width = Math.max(...Object.values(c)) + 1;
	const issue = (row, severity, reason, code = null) => res.issues.push({ tool_type: toolType, row, severity, reason, order_code: code });
	const seen = new Map();
	for (const [rown, row] of sheetRows(ws, width)) {
		const at = (k) => row[c[k]] ?? null;
		const name = s(at('name'));
		const poText = s(at('po'));
		if (!name && !poText) continue;
		rep.rows_read += 1;
		const issues = [];
		const [orderDate, why] = cleanDate(typedDate(at('date')), today);
		if (why) issues.push(`order ${why}; imported with a blank date`);
		const po = parseFoilPo(poText);
		const fy = po?.fy || financialYear(orderDate);
		let code;
		if (po) {
			const k = foilWorkCode(fy, po.no);
			const n = (seen.get(k) || 0) + 1;
			seen.set(k, n);
			code = foilWorkCode(fy, po.no, n > 1 ? n : 0);
			if (n > 1) issues.push(`PO ${poText} appears again; imported as duplicate D${n}`);
			if (orderDate) {
				const ofy = financialYear(orderDate);
				rep.max_by_fy[ofy] = Math.max(rep.max_by_fy[ofy] || 0, po.no);
			}
			rep.max_number = Math.max(rep.max_number, po.no);
		} else {
			code = `FJW-X-${rowHash(orderDate, name, rown)}`;
			issues.push(poText ? `PO number '${poText}' not read` : 'no PO number');
		}
		const num = (k) => cleanMoney(at(k))[0];
		const [deliveryDate] = cleanDate(at('delivery_date'), plusYear(today));
		const [invVal] = cleanMoney(at('inv_val'));
		const [invDate] = cleanDate(at('inv_date'), today);
		// the old rows repeat the PO serial in the bill column with no amount or date: not a bill
		const invNo = s(at('inv_no')) && (invVal !== null || invDate) ? s(at('inv_no')) : null;
		const quantity = num('quantity');
		const ups = num('ups');
		const rate = num('rate');
		const amount = num('amount');
		const vendorRaw = s(at('vendor'));
		if (vendorRaw) res.vendorNames.set(vendorRaw, (res.vendorNames.get(vendorRaw) || 0) + 1);
		res.orders.push({
			tool_type: toolType, row: rown, tool_no: po ? po.no : null, repeat_no: 0, dup_no: 0, order_code: code,
			order_date: orderDate, description: name || poText, mis_numbers: [], job_code: s(at('job')),
			ups: ups ? Math.trunc(ups) : null, ups_text: null, ups_mixed: false, dimension_mm: null, dimension_text: null,
			spec: {
				sales_person: s(at('sales_person')), foil_type: s(at('foil_type')), foil_colour: s(at('foil_colour')),
				foil_description: s(at('foil_description')), quantity, rate, delivery_date: deliveryDate,
			},
			vendor_raw: vendorRaw, plan_date: deliveryDate, received: false, received_date: null,
			inv_no: invNo, inv_val: invNo ? invVal : null, inv_date: invNo ? invDate : null,
			legacy_data: { row: rown, po_no: poText, entry_date: s(at('entry_date')), amount },
			number_text: poText,
			extra: { client: s(at('client')), po_no: poText, po_fy: fy, estimate: foilWorkEstimate(quantity, ups, rate, amount) },
		});
		for (const msg of issues) issue(rown, 'warning', msg, code);
	}
	rep.will_import = res.orders.length;
	rep.warnings = new Set(res.issues.filter((i) => i.severity === 'warning').map((i) => i.row)).size;
}

/** The agreed amount of a foil job work PO: quantity x ups x rate per impression. */
export function foilWorkEstimate(quantity, ups, rate, amount = null) {
	const q = Number(quantity);
	const u = Number(ups || 1);
	const r = Number(rate);
	if (!(q > 0) || !(r > 0)) return { lines: [], total: amount ?? null, available: amount !== null && amount !== undefined, warnings: [] };
	const qty = q * u;
	const total = money(qty * r);
	return {
		lines: [{ code: 'foil_work', label: 'Foil stamping', qty, unit: 'impression', rate: r, amount: total }],
		total, available: true, warnings: [],
	};
}

/**
 * What the Add item table of the PO tool is searched by, as SQL on ItemMaster:
 * the search box and the filters under the headings. Both run over the whole
 * item master, not over the rows the screen happens to have loaded (Manu,
 * 1 Jan 2027: a reel in stock since March did not show under the filters).
 */

import { sql } from '../db/mssql.js';
import { PAPER_GROUP_IDS } from './paper/band.js';

const PAPER = `IM.ItemGroupID IN (${PAPER_GROUP_IDS.join(',')})`;
const REEL_GROUP_ID = 2;

const TEXT_FILTERS = { itemCode: 'IM.ItemCode', itemName: 'IM.ItemName', groupName: 'G.ItemGroupName' };
/** Shown, and so filtered, for paper and reels only. */
const PAPER_TEXT_FILTERS = { quality: 'IM.Quality', mill: 'IM.Manufecturer' };
const num = (column) => `TRY_CONVERT(FLOAT, IM.${column})`;

/** The filters the server applies; the screen's others look at the purchase, not the item. */
export const ITEM_FILTERS = [...Object.keys(TEXT_FILTERS), ...Object.keys(PAPER_TEXT_FILTERS), 'gsm', 'sizeW', 'sizeL'];

/** Text for LIKE, its wildcards taken literally. */
export const likeText = (text) => `%${String(text).replace(/[[%_]/g, '[$&]')}%`;

/**
 * The search box as words, each to be found somewhere in the item:
 * "FBB 230" finds "FBB, 230 GSM", and "585 x 915" is one size.
 */
export function searchWords(text) {
  return String(text || '').trim()
    .replace(/(\d)\s*[x×*]\s*(?=\d)/gi, '$1x')
    .split(/[\s,]+/).filter(Boolean).slice(0, 10);
}

/** "58", "=58", "< 80", ">=100", "100-200", as the screen reads them; null for anything else. */
export function numberFilter(text) {
  const t = String(text || '').replace(/[,\s]/g, '');
  const m = t.match(/^(>=|<=|>|<|=)?(\d+(?:\.\d+)?)$/);
  if (m) return { op: m[1] || '=', value: Number(m[2]) };
  const r = t.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  return r ? { op: 'between', value: Number(r[1]), to: Number(r[2]) } : null;
}

/**
 * The conditions on ItemMaster IM (with ItemGroupMaster G and
 * ItemSubGroupMaster SG joined, see ITEM_JOINS) and their parameters.
 * A reel has one size, kept as its width: with no width asked for, a length
 * finds it too.
 */
export function itemWhere(q, filters = {}) {
  const where = [];
  const params = {};
  const add = (value) => {
    const name = `f${Object.keys(params).length}`;
    params[name] = typeof value === 'number' ? { type: sql.Float, value } : { type: sql.NVarChar(255), value };
    return `@${name}`;
  };
  const near = (column, p) => `ABS(${num(column)} - ${p}) < 0.5`;

  const words = searchWords(q);
  for (const word of words) {
    const like = add(likeText(word));
    const any = ['IM.ItemCode', 'IM.ItemName', 'IM.ItemDescription', 'SG.ItemSubGroupName'].map((c) => `${c} LIKE ${like}`);
    const size = word.match(/^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/i);
    if (size) {
      const a = add(Number(size[1]));
      const b = add(Number(size[2]));
      any.push(`(${near('SizeW', a)} AND ${near('SizeL', b)})`, `(${near('SizeW', b)} AND ${near('SizeL', a)})`);
    }
    // A bare number can be an ItemID.
    if (words.length === 1 && /^\d{1,9}$/.test(word)) any.push(`IM.ItemID = ${add(Number(word))}`);
    where.push(`(${any.join(' OR ')})`);
  }

  const filter = (key) => String(filters[key] ?? '').trim().slice(0, 100);
  for (const [key, column] of Object.entries(TEXT_FILTERS)) {
    if (filter(key)) where.push(`${column} LIKE ${add(likeText(filter(key)))}`);
  }
  for (const [key, column] of Object.entries(PAPER_TEXT_FILTERS)) {
    if (filter(key)) where.push(`(${PAPER} AND ${column} LIKE ${add(likeText(filter(key)))})`);
  }
  const numeric = (f) => {
    if (f.op === 'between') {
      const [from, to] = [add(f.value), add(f.to)];
      return (column) => `${num(column)} BETWEEN ${from} AND ${to}`;
    }
    const p = add(f.value);
    return f.op === '=' ? (column) => `ABS(${num(column)} - ${p}) < 0.005` : (column) => `${num(column)} ${f.op} ${p}`;
  };
  const gsm = numberFilter(filter('gsm'));
  const width = numberFilter(filter('sizeW'));
  const length = numberFilter(filter('sizeL'));
  if (gsm) where.push(`(${PAPER} AND ${numeric(gsm)('GSM')})`);
  if (width) where.push(`(${PAPER} AND ${numeric(width)('SizeW')})`);
  if (length) {
    const test = numeric(length);
    where.push(`(${PAPER} AND ((IM.ItemGroupID <> ${REEL_GROUP_ID} AND ${test('SizeL')})${
      filter('sizeW') ? '' : ` OR (IM.ItemGroupID = ${REEL_GROUP_ID} AND ${test('SizeW')})`}))`);
  }
  return { where, params };
}

export const ITEM_JOINS = `
  LEFT JOIN ItemGroupMaster G ON G.ItemGroupID = IM.ItemGroupID AND G.CompanyID = IM.CompanyID
  LEFT JOIN ItemSubGroupMaster SG ON SG.ItemSubGroupID = IM.ItemSubGroupID AND SG.CompanyID = IM.CompanyID`;

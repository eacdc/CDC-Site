/**
 * The supplier's copy of a PO as a PDF, made on the server for WhatsApp.
 *
 * The same content and order as the one the Create PO screen downloads
 * (Create-PO/app.js downloadPoPdf): change one, change both. Figures are the
 * ERP's own, from poForPrint.
 */

import { createRequire } from 'node:module';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { wrap, pdfText } from '../../../die-block/po.js';

const { amountInWords } = createRequire(import.meta.url)('../../lib/po-math.cjs');

const MM = 72 / 25.4;
const PAGE = [841.89, 595.28];
const M0 = 10 * MM;
const WIDTH = PAGE[0] - 2 * M0;
const INK = rgb(0.08, 0.08, 0.08);
const LINE = rgb(0.6, 0.6, 0.6);
const GREY = rgb(0.92, 0.92, 0.92);
const DARK = rgb(0.16, 0.16, 0.16);
const WHITE = rgb(1, 1, 1);

const num = (n, dp = 2) => (n == null || n === '' ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: dp }));
const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (iso) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }) : '');

export function poPdfName(voucherNo, kind = 'PO') {
  return `${String(voucherNo).replace(/[^\w-]/g, '')}${kind === 'REVISED' ? '-revised' : ''}.pdf`;
}

/**
 * @param {Object} po   from poForPrint
 * @param {Object} ref  from poReference: { company, terms }
 * @param {boolean} [revised]  print REVISED in the title
 * @returns {Promise<Buffer>}
 */
export async function buildPoPdf(po, ref, { revised = false } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(`Purchase Order ${po.voucherNo}`));
  doc.setAuthor('CDC Printers');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage(PAGE);
  let y = PAGE[1] - M0;

  const newPage = () => { page = doc.addPage(PAGE); y = PAGE[1] - M0; };
  const text = (str, x, yy, { size = 8, f = font, color = INK, align = 'left', width = 0 } = {}) => {
    const s = pdfText(str);
    const w = f.widthOfTextAtSize(s, size);
    const at = align === 'right' ? x + width - w : align === 'center' ? x + (width - w) / 2 : x;
    page.drawText(s, { x: at, y: yy, size, font: f, color });
  };
  /** A row of wrapped cells: { text, align, f, bg, color }. Repeats `head` on a new page. */
  const row = (cells, widths, { size = 8, pad = 4, minHeight = 0, x0 = M0, head = null } = {}) => {
    const lead = size * 1.25;
    const laid = cells.map((c, i) => wrap(c.text ?? '', c.f || font, size, widths[i] - 2 * pad));
    const h = Math.max(minHeight, Math.max(...laid.map((l) => l.length)) * lead + 2 * pad);
    if (y - h < M0 + 14) { newPage(); if (head) head(); }
    let x = x0;
    cells.forEach((c, i) => {
      page.drawRectangle({ x, y: y - h, width: widths[i], height: h, borderColor: LINE, borderWidth: 0.5, ...(c.bg ? { color: c.bg } : {}) });
      const drop = c.bottom ? h - laid[i].length * lead - pad : pad;
      laid[i].forEach((line, k) => text(line, x + pad, y - drop - size * 0.92 - k * lead, { size, f: c.f || font, color: c.color || INK, align: c.align, width: widths[i] - 2 * pad }));
      x += widths[i];
    });
    y -= h;
  };

  const company = ref.company || {};
  const t = po.totals;
  const grand = Math.round(t.net);
  const roundOff = Math.round((grand - t.net) * 100) / 100;

  // Company and title.
  y -= 12;
  text(company.name || 'CDC Printers Pvt. Ltd.', M0, y, { size: 14, f: bold, align: 'center', width: WIDTH });
  for (const line of company.lines || []) {
    for (const part of wrap(line, font, 8, WIDTH)) { y -= 10; text(part, M0, y, { align: 'center', width: WIDTH }); }
  }
  y -= 18;
  text(revised ? 'PURCHASE ORDER (REVISED)' : 'PURCHASE ORDER', M0, y, { size: 12, f: bold, align: 'center', width: WIDTH });
  y -= 8;

  // Supplier, billed to, delivery place.
  const thirds = [WIDTH / 3, WIDTH / 3, WIDTH / 3];
  row(['Supplier', 'Billed to', 'Delivery place'].map((s) => ({ text: s, f: bold, bg: GREY })), thirds);
  row([
    { text: `PO No.: ${po.voucherNo}\nPO Date: ${day(po.voucherDate)}\nName: ${po.supplier.name}\nGSTIN: ${po.supplier.gstin}\nState: ${po.supplier.state}` },
    { text: [company.name, `State: ${company.state || ''}`, `GSTIN: ${company.gstin || ''}`, company.pan && `PAN: ${company.pan}`, company.cin && `CIN: ${company.cin}`].filter(Boolean).join('\n') },
    { text: `${company.name || ''}\n${po.deliveryAddress}` },
  ], thirds);
  y -= 10;

  // The lines.
  const taxes = po.intraState ? [['CGST', 48], ['SGST', 48]] : [['IGST', 58]];
  const columns = [['#', 18], ['Item code', 52], ['Description', 0], ['HSN', 48], ['PO qty', 54, 'right'], ['Qty (stock unit)', 62, 'right'],
    ['Unit', 32], ['Rate', 48, 'right'], ['Taxable', 64, 'right'], ['Expected', 56], ...taxes.map(([n, w]) => [n, w, 'right']), ['Net', 66, 'right']];
  const widths = columns.map((c) => c[1]);
  widths[2] = WIDTH - widths.reduce((a, b) => a + b, 0);
  const head = () => row(columns.map((c) => ({ text: c[0], f: bold, bg: DARK, color: WHITE, align: c[2] })), widths);
  head();
  po.lines.forEach((l, i) => {
    const tax = po.intraState
      ? [`${l.cgstPct}%\n${num(l.cgst)}`, `${l.sgstPct}%\n${num(l.sgst)}`]
      : [`${l.igstPct}%\n${num(l.igst)}`];
    row([i + 1, l.itemCode, l.itemName + (l.remark ? `\nRemark: ${l.remark}` : ''), l.hsnCode, num(l.poQty),
      l.stockQty != null ? `${num(l.stockQty, 0)} ${l.stockUnit}` : '', l.purchaseUnit, num(l.rate, 4), num(l.amount), day(l.expectedDate), ...tax, num(l.net)]
      .map((v, j) => ({ text: String(v ?? ''), align: columns[j][2] })), widths, { head });
  });
  row(columns.map((c, j) => ({ text: j === 2 ? 'Total' : j === 4 ? num(t.quantity) : '', f: bold, bg: GREY, align: c[2] })), widths);
  y -= 10;

  // Totals on the right, words and terms on the left.
  const sums = [['Basic amount', money(t.basic)], ...(po.intraState ? [['CGST', money(t.cgst)], ['SGST', money(t.sgst)]] : [['IGST', money(t.igst)]]),
    ['Round off', money(roundOff)], ['Grand total (incl. GST)', num(grand, 0)]];
  if (y - sums.length * 19 < M0 + 14) newPage();
  const top = y;
  const sumX = PAGE[0] - M0 - 226;
  sums.forEach(([label, value], i) => {
    const f = i === sums.length - 1 ? bold : font;
    row([{ text: label, f }, { text: value, f, align: 'right' }], [130, 96], { size: 8.5, x0: sumX });
  });
  const afterSums = y;
  y = top - 9;
  const left = (str) => { for (const part of wrap(str, font, 8.5, WIDTH - 246)) { text(part, M0, y, { size: 8.5 }); y -= 11; } y -= 3; };
  left(`Amount in words: ${amountInWords(grand)}`);
  left(`Mode of transport: ${po.transport}     Terms of payment: ${po.paymentTerms}${po.purchaseReference ? `     PO reference: ${po.purchaseReference}` : ''}`);
  y = Math.min(afterSums, y) - 10;

  for (const term of ref.terms || []) {
    for (const part of wrap(term, font, 7.5, WIDTH)) {
      if (y < M0 + 20) { newPage(); y -= 8; }
      text(part, M0, y, { size: 7.5 });
      y -= 9.6;
    }
  }

  // Signatures.
  y -= 6;
  row([{ text: "Accepted (supplier's sign & seal)", bottom: true }, { text: `Prepared by ${po.preparedBy}`, bottom: true }, { text: 'Checked by', bottom: true }, { text: 'Approved by', bottom: true }],
    new Array(4).fill(WIDTH / 4), { minHeight: 54 });

  const pages = doc.getPages();
  pages.forEach((p, i) => {
    page = p;
    text(`${po.voucherNo}   ·   page ${i + 1} of ${pages.length}`, M0, 14, { size: 7, color: rgb(0.47, 0.47, 0.47), align: 'right', width: WIDTH });
  });
  return Buffer.from(await doc.save());
}

import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IMAGES_DIR = join(__dirname, '..', '..', 'images');
const LOGO_CANDIDATES = [
    'cdc logo.png',
    'cdc_logo.png',
    'cdc_logo.jpg',
    'cdc_logo.jpeg',
    'cdc_logo.webp',
    'cdc_logo.PNG'
];

const COMPANY_LINES = [
    'CDC Printers (P) Ltd.',
    'Regd Off: Tangra Industrial Estate - II, 45, Radhanath Chowdhury Road, Kolkata - 700015, India.',
    'Unit II: Village - Kulai, P.O.: Bikihakola, P.S.: Panchla, Dist: Howrah, Pin: 711322, India.'
];

const TABLE_COLUMNS = [
    { key: 'pwoNo', label: 'PWO No', width: 58 },
    { key: 'productName', label: 'Product Name', width: 118 },
    { key: 'hsnCode', label: 'HSN Code', width: 44 },
    { key: 'noOfBoxes', label: 'No of Boxes', width: 34 },
    { key: 'totalQuantity', label: 'Total Quantity', width: 44 },
    { key: 'grossWeightKg', label: 'Gross Weight (Kg)', width: 42 },
    { key: 'batchNo', label: 'Batch No.', width: 54 },
    // Takes whatever is left of the content width (see getTableColumns).
    { key: 'barcodeRange', label: 'Barcode Range', width: 0, flex: true }
];

function getTableColumns(tableWidth) {
    const fixed = TABLE_COLUMNS.reduce((sum, col) => sum + (col.flex ? 0 : col.width), 0);
    return TABLE_COLUMNS.map((col) => (col.flex ? { ...col, width: Math.max(60, tableWidth - fixed) } : col));
}

// "1412197-1412197" -> "1412197": a one-carton run is not a range.
function collapseSingleRanges(text) {
    return String(text || '').replace(/\b(\d+)\s*-\s*\1\b/g, '$1');
}

function pickField(row, ...keys) {
    if (!row || typeof row !== 'object') return '';
    for (const key of keys) {
        if (row[key] != null && row[key] !== '') return row[key];
        const target = String(key).toLowerCase();
        for (const [rk, rv] of Object.entries(row)) {
            if (String(rk).toLowerCase() === target && rv != null && rv !== '') return rv;
        }
    }
    return '';
}

export function normalizeDispatchHeader(row) {
    if (!row) return null;
    return {
        status: pickField(row, 'Status'),
        fgTransactionId: pickField(row, 'FGTransactionID', 'FGTransactionId'),
        challanNo: pickField(row, 'ChallanNo', 'Challan No', 'VoucherNo'),
        challanDate: pickField(row, 'ChallanDate', 'Challan Date'),
        poNo: pickField(row, 'PONo', 'PO No'),
        clientName: pickField(row, 'ClientName', 'Client Name'),
        clientAddress: pickField(row, 'ClientAddress', 'Client Address'),
        deliveredToName: pickField(row, 'DeliveredToName', 'Delivered To Name'),
        deliveredToAddress: pickField(row, 'DeliveredToAddress', 'Delivered To Address'),
        containerNo: pickField(row, 'ContainerNo', 'Container No') || '-',
        sealNo: pickField(row, 'SealNo', 'Seal No') || '-',
        transporterName: pickField(row, 'TransporterName', 'Transporter Name'),
        vehicleNo: pickField(row, 'VehicleNo', 'Vehicle No'),
        remark: pickField(row, 'Remark') || ''
    };
}

export function normalizeDispatchLine(row) {
    if (!row) return null;
    const barcodeRange = pickField(row, 'BarcodeRange', 'Barcode Range');
    const barcodeFrom = pickField(row, 'BarcodeFrom', 'Barcode From');
    const barcodeTo = pickField(row, 'BarcodeTo', 'Barcode To');
    const rangeText = barcodeRange || (barcodeFrom && barcodeTo ? `${barcodeFrom}-${barcodeTo}` : '');
    const grossRaw = pickField(row, 'GrossWeightKg', 'Gross Weight (Kg)', 'GrossWeight');
    return {
        pwoNo: pickField(row, 'PWONo', 'PWO No'),
        productName: pickField(row, 'ProductName', 'Product Name'),
        hsnCode: pickField(row, 'HSNCode', 'HSN Code'),
        noOfBoxes: pickField(row, 'NoOfBoxes', 'No of Boxes'),
        totalQuantity: pickField(row, 'TotalQuantity', 'Total Quantity'),
        grossWeightKg: grossRaw === '' || grossRaw == null ? '0.000' : String(grossRaw),
        batchNo: pickField(row, 'BatchNo', 'Batch No') || '',
        barcodeRange: collapseSingleRanges(rangeText)
    };
}

function formatDispatchDate(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${parsed.getDate()}-${months[parsed.getMonth()]}-${parsed.getFullYear()}`;
    }
    return text.replace(/\s+/g, '-');
}

function displayValue(value, fallback = '-') {
    const text = String(value ?? '').trim();
    return text || fallback;
}

// Splits one word that is wider than maxWidth into pieces that fit.
function breakLongWord(word, maxWidth, font, size) {
    const pieces = [];
    let current = '';
    for (const ch of word) {
        if (current && font.widthOfTextAtSize(current + ch, size) > maxWidth) {
            pieces.push(current);
            current = ch;
        } else {
            current += ch;
        }
    }
    if (current) pieces.push(current);
    return pieces;
}

function wrapText(text, maxWidth, font, size) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    if (words.length === 0) return [''];
    const lines = [];
    let current = '';
    words.forEach((word) => {
        const pieces = font.widthOfTextAtSize(word, size) > maxWidth
            ? breakLongWord(word, maxWidth, font, size)
            : [word];
        pieces.forEach((piece, idx) => {
            const next = current && idx === 0 ? `${current} ${piece}` : piece;
            if (current && idx === 0 && font.widthOfTextAtSize(next, size) <= maxWidth) {
                current = next;
            } else {
                if (current) lines.push(current);
                current = piece;
            }
        });
    });
    if (current) lines.push(current);
    return lines;
}

function findLogoPath() {
    for (const name of LOGO_CANDIDATES) {
        const full = join(IMAGES_DIR, name);
        if (existsSync(full)) return full;
    }
    return null;
}

function detectImageType(bytes) {
    if (!bytes || bytes.length < 4) return null;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    return null;
}

async function embedLogo(pdfDoc) {
    const logoPath = findLogoPath();
    if (!logoPath) return null;
    const rawBytes = readFileSync(logoPath);
    const imageType = detectImageType(rawBytes);
    if (!imageType) return null;

    const bytes = await sharp(rawBytes)
        .modulate({ brightness: 0.78, saturation: 1.2 })
        .toBuffer();

    if (imageType === 'png') return pdfDoc.embedPng(bytes);
    if (imageType === 'jpg') return pdfDoc.embedJpg(bytes);
    return null;
}

function drawTextLines(page, lines, x, y, font, size, color = rgb(0, 0, 0), lineHeight = 11) {
    let cursorY = y;
    lines.forEach((line) => {
        page.drawText(line, { x, y: cursorY, size, font, color });
        cursorY -= lineHeight;
    });
    return cursorY;
}

function drawBox(page, x, y, width, height, borderColor = rgb(0, 0, 0)) {
    page.drawRectangle({
        x,
        y: y - height,
        width,
        height,
        borderColor,
        borderWidth: 1
    });
}

const TABLE_FONT_SIZE = 7;
const TABLE_CELL_PADDING = 3;
const TABLE_ROW_LINE_HEIGHT = 9;

function drawColumnRules(page, columns, x, y, height) {
    let colX = x;
    columns.slice(0, -1).forEach((col) => {
        colX += col.width;
        page.drawLine({
            start: { x: colX, y },
            end: { x: colX, y: y - height },
            thickness: 0.5,
            color: rgb(0, 0, 0)
        });
    });
}

function drawTableHeader(page, fonts, columns, x, y, width) {
    const lineHeight = 8;
    const headerLines = columns.map((col) =>
        wrapText(col.label, col.width - TABLE_CELL_PADDING * 2, fonts.bold, TABLE_FONT_SIZE)
    );
    const maxLines = Math.max(1, ...headerLines.map((lines) => lines.length));
    const headerHeight = maxLines * lineHeight + 8;
    drawBox(page, x, y, width, headerHeight);
    drawColumnRules(page, columns, x, y, headerHeight);
    let colX = x;
    columns.forEach((col, idx) => {
        let textY = y - 11;
        headerLines[idx].forEach((line) => {
            page.drawText(line, {
                x: colX + TABLE_CELL_PADDING,
                y: textY,
                size: TABLE_FONT_SIZE,
                font: fonts.bold
            });
            textY -= lineHeight;
        });
        colX += col.width;
    });
    return y - headerHeight;
}

function wrapTableRow(fonts, columns, row) {
    return columns.map((col) =>
        wrapText(String(row[col.key] ?? ''), col.width - TABLE_CELL_PADDING * 2, fonts.regular, TABLE_FONT_SIZE)
    );
}

function tableRowHeight(lineCount) {
    return Math.max(1, lineCount) * TABLE_ROW_LINE_HEIGHT + 8;
}

// Draws lines [from, from + count) of every cell of an already wrapped row.
function drawTableRow(page, fonts, columns, x, y, cellLines, width, from = 0, count = Infinity) {
    const slices = cellLines.map((lines) => lines.slice(from, from + count));
    const rowHeight = tableRowHeight(Math.max(...slices.map((lines) => lines.length)));
    drawBox(page, x, y, width, rowHeight);
    drawColumnRules(page, columns, x, y, rowHeight);

    let colX = x;
    columns.forEach((col, idx) => {
        let textY = y - 11;
        slices[idx].forEach((line) => {
            page.drawText(line, {
                x: colX + TABLE_CELL_PADDING,
                y: textY,
                size: TABLE_FONT_SIZE,
                font: fonts.regular
            });
            textY -= TABLE_ROW_LINE_HEIGHT;
        });
        colX += col.width;
    });
    return y - rowHeight;
}

function drawCopyLabel(page, fonts, label, pageWidth, margin, pageHeight) {
    const size = 10;
    const textWidth = fonts.bold.widthOfTextAtSize(label, size);
    const x = pageWidth - margin - textWidth;
    const y = pageHeight - margin - 8;
    page.drawText(label, { x, y, size, font: fonts.bold, color: rgb(0, 0, 0) });
    page.drawLine({
        start: { x, y: y - 2 },
        end: { x: x + textWidth, y: y - 2 },
        thickness: 0.8,
        color: rgb(0, 0, 0)
    });
}

function renderDispatchCopy(pdfDoc, ctx, copyLabel) {
    const { fonts, logo, header, lines, pageWidth, pageHeight, margin, contentWidth, createdBy } = ctx;

    let page = pdfDoc.addPage([pageWidth, pageHeight]);
    let y = pageHeight - margin;

    const LOGO_SIZE = 58;
    const LOGO_GAP = 10;
    const COMPANY_FONT_SIZE = 8;
    const COMPANY_LINE_HEIGHT = 10;
    const headerTopY = pageHeight - margin;
    const logoBottomY = headerTopY - LOGO_SIZE;

    if (logo) {
        page.drawImage(logo, { x: margin, y: logoBottomY, width: LOGO_SIZE, height: LOGO_SIZE });
    }

    const logoCenterY = logoBottomY + LOGO_SIZE / 2;
    const companyFirstBaselineY =
        logoCenterY + ((COMPANY_LINES.length - 1) / 2) * COMPANY_LINE_HEIGHT;
    const companyX = margin + LOGO_SIZE + LOGO_GAP;
    drawTextLines(
        page,
        COMPANY_LINES,
        companyX,
        companyFirstBaselineY,
        fonts.regular,
        COMPANY_FONT_SIZE,
        rgb(0, 0, 0),
        COMPANY_LINE_HEIGHT
    );

    drawCopyLabel(page, fonts, copyLabel, pageWidth, margin, pageHeight);

    const title = 'Dispatch Details';
    const titleWidth = fonts.bold.widthOfTextAtSize(title, 16);
    page.drawText(title, {
        x: (pageWidth - titleWidth) / 2,
        y: pageHeight - margin - 72,
        size: 16,
        font: fonts.bold
    });

    y = pageHeight - margin - 92;

    // Top strip: Challan No | Date | PO No. Every value wraps inside its own slot.
    const pad = 8;
    const stripLineHeight = 11;
    const challanSlot = { x: margin + pad, width: 172 };
    const dateSlot = { x: margin + 190, width: 102 };
    const poSlot = { x: margin + 302, width: contentWidth - 302 - pad };
    const challanLines = wrapText(`Challan No. : ${displayValue(header.challanNo)}`, challanSlot.width, fonts.bold, 9);
    const dateLines = wrapText(`Date : ${formatDispatchDate(header.challanDate)}`, dateSlot.width, fonts.bold, 9);
    const poLabel = 'PO No. : ';
    const poLabelWidth = fonts.bold.widthOfTextAtSize(poLabel, 9);
    const poLines = wrapText(displayValue(header.poNo), poSlot.width - poLabelWidth, fonts.bold, 9);
    const stripLines = Math.max(challanLines.length, dateLines.length, poLines.length);
    const stripHeight = 13 + stripLines * stripLineHeight;

    // Address block: names and addresses wrap, the box grows with them.
    const leftColX = margin + pad;
    const rightColX = margin + contentWidth / 2 + pad;
    const colWidth = contentWidth / 2 - pad * 2;
    const deliveredNameLines = wrapText(displayValue(header.deliveredToName), colWidth, fonts.bold, 9);
    const deliveredAddrLines = wrapText(displayValue(header.deliveredToAddress), colWidth, fonts.regular, 8);
    const clientNameLines = wrapText(displayValue(header.clientName), colWidth, fonts.bold, 9);
    const clientAddrLines = wrapText(displayValue(header.clientAddress), colWidth, fonts.regular, 8);
    const containerLines = wrapText(`Container No : ${displayValue(header.containerNo)}`, colWidth, fonts.bold, 9);
    const sealLines = wrapText(`Seal No : ${displayValue(header.sealNo)}`, colWidth, fonts.bold, 9);
    const partyHeight = Math.max(
        deliveredNameLines.length * 10 + deliveredAddrLines.length * 9,
        clientNameLines.length * 10 + clientAddrLines.length * 9
    );
    const bottomLines = Math.max(containerLines.length, sealLines.length);
    // 24 = "Delivered To"/"Client" caption, 12 = gap before Container/Seal, 8 = bottom padding
    const metaHeight = Math.max(118, stripHeight + 24 + partyHeight + 12 + bottomLines * 11 + 8);
    drawBox(page, margin, y, contentWidth, metaHeight);

    drawTextLines(page, challanLines, challanSlot.x, y - 16, fonts.bold, 9, rgb(0, 0, 0), stripLineHeight);
    drawTextLines(page, dateLines, dateSlot.x, y - 16, fonts.bold, 9, rgb(0, 0, 0), stripLineHeight);
    page.drawText(poLabel, { x: poSlot.x, y: y - 16, size: 9, font: fonts.bold });
    drawTextLines(page, poLines, poSlot.x + poLabelWidth, y - 16, fonts.bold, 9, rgb(0, 0, 0), stripLineHeight);

    page.drawLine({
        start: { x: margin, y: y - stripHeight },
        end: { x: margin + contentWidth, y: y - stripHeight },
        thickness: 0.8,
        color: rgb(0, 0, 0)
    });

    const partyTopY = y - stripHeight;
    page.drawText('Delivered To', { x: leftColX, y: partyTopY - 12, size: 9, font: fonts.bold });
    page.drawText('Client', { x: rightColX, y: partyTopY - 12, size: 9, font: fonts.bold });

    const leftY = drawTextLines(page, deliveredNameLines, leftColX, partyTopY - 24, fonts.bold, 9, rgb(0, 0, 0), 10);
    drawTextLines(page, deliveredAddrLines, leftColX, leftY - 2, fonts.regular, 8, rgb(0, 0, 0), 9);
    const rightY = drawTextLines(page, clientNameLines, rightColX, partyTopY - 24, fonts.bold, 9, rgb(0, 0, 0), 10);
    drawTextLines(page, clientAddrLines, rightColX, rightY - 2, fonts.regular, 8, rgb(0, 0, 0), 9);

    const bottomY = y - metaHeight + 7 + bottomLines * 11;
    drawTextLines(page, containerLines, leftColX, bottomY, fonts.bold, 9, rgb(0, 0, 0), 11);
    drawTextLines(page, sealLines, rightColX, bottomY, fonts.bold, 9, rgb(0, 0, 0), 11);

    y -= metaHeight + 14;
    page.drawText('Dear Sir, Kindly receive the materials as per detail below :', {
        x: margin,
        y,
        size: 9,
        font: fonts.regular
    });
    y -= 16;

    const tableWidth = contentWidth;
    const tableX = margin;
    const columns = getTableColumns(tableWidth);
    const bottomLimit = margin;

    const newTablePage = () => {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        y = drawTableHeader(page, fonts, columns, tableX, y, tableWidth);
    };

    y = drawTableHeader(page, fonts, columns, tableX, y, tableWidth);
    (lines || []).forEach((line) => {
        const cellLines = wrapTableRow(fonts, columns, line);
        const totalLines = Math.max(...cellLines.map((l) => l.length));
        let drawn = 0;
        while (drawn < totalLines) {
            // Lines that still fit on this page; a row taller than the space left moves to
            // (or continues on) the next page instead of running off the bottom.
            let fit = Math.floor((y - bottomLimit - 8) / TABLE_ROW_LINE_HEIGHT);
            const remaining = totalLines - drawn;
            if (fit < Math.min(remaining, 3)) {
                newTablePage();
                fit = Math.floor((y - bottomLimit - 8) / TABLE_ROW_LINE_HEIGHT);
            }
            const count = Math.min(remaining, fit);
            y = drawTableRow(page, fonts, columns, tableX, y, cellLines, tableWidth, drawn, count);
            drawn += count;
        }
    });

    const halfWidth = tableWidth / 2;
    const transporterLines = wrapText(`Transporter : ${displayValue(header.transporterName)}`, halfWidth - 8, fonts.bold, 8);
    const vehicleLines = wrapText(`Vehicle No : ${displayValue(header.vehicleNo)}`, halfWidth - 8, fonts.bold, 8);
    const remarkLines = wrapText(`Remark : ${displayValue(header.remark, '')}`, tableWidth - 8, fonts.regular, 8);
    const footerRowHeight = 8 + Math.max(transporterLines.length, vehicleLines.length) * 10;
    const remarkHeight = 12 + remarkLines.length * 10;
    const signatureHeight = 24 + 28 + 4;

    y -= 8;
    if (y - footerRowHeight - remarkHeight - signatureHeight < bottomLimit) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
    }

    drawBox(page, tableX, y, halfWidth, footerRowHeight);
    drawBox(page, tableX + halfWidth, y, halfWidth, footerRowHeight);
    drawTextLines(page, transporterLines, tableX + 4, y - 12, fonts.bold, 8, rgb(0, 0, 0), 10);
    drawTextLines(page, vehicleLines, tableX + halfWidth + 4, y - 12, fonts.bold, 8, rgb(0, 0, 0), 10);
    y -= footerRowHeight;

    drawBox(page, tableX, y, tableWidth, remarkHeight);
    drawTextLines(page, remarkLines, tableX + 4, y - 14, fonts.regular, 8, rgb(0, 0, 0), 10);
    y -= remarkHeight + 24;

    page.drawText('Receiver Signature', { x: margin, y, size: 9, font: fonts.regular });
    const createdText = `Created By ${createdBy}`;
    const createdWidth = fonts.regular.widthOfTextAtSize(createdText, 9);
    page.drawText(createdText, {
        x: (pageWidth - createdWidth) / 2,
        y,
        size: 9,
        font: fonts.regular
    });
    const forText = 'For : CDC Printers Pvt. Ltd.';
    page.drawText(forText, {
        x: pageWidth - margin - fonts.regular.widthOfTextAtSize(forText, 9),
        y,
        size: 9,
        font: fonts.regular
    });
    const signatoryText = 'Authorized Signatory';
    page.drawText(signatoryText, {
        x: pageWidth - margin - fonts.regular.widthOfTextAtSize(signatoryText, 9),
        y: y - 28,
        size: 9,
        font: fonts.regular
    });
}

export async function generateDispatchNotePdf(header, lines, options = {}) {
    const pdfDoc = await PDFDocument.create();
    const fonts = {
        regular: await pdfDoc.embedFont(StandardFonts.Helvetica),
        bold: await pdfDoc.embedFont(StandardFonts.HelveticaBold)
    };
    const logo = await embedLogo(pdfDoc);

    const pageWidth = 595.28;
    const pageHeight = 841.89;
    const margin = 36;
    const contentWidth = pageWidth - margin * 2;
    const createdBy = displayValue(options.createdBy, '');

    const ctx = {
        fonts,
        logo,
        header,
        lines,
        pageWidth,
        pageHeight,
        margin,
        contentWidth,
        createdBy
    };

    renderDispatchCopy(pdfDoc, ctx, 'ORIGINAL');
    renderDispatchCopy(pdfDoc, ctx, 'DUPLICATE');

    return pdfDoc.save();
}

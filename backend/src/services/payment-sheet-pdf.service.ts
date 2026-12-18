import PDFDocument from 'pdfkit';
import { recordedLine } from '../utils/recordedWording';
import sharp from 'sharp';
import { getStorageService } from './storage.service';

const PAGE_W = 595;
const PAGE_H = 842;
const LEFT = 42;
const RIGHT = PAGE_W - LEFT;
const WIDTH = RIGHT - LEFT;

const DARK = '#263238';
const MUTED = '#78909C';
const BORDER = '#B0BEC5';
const COL_GAP = 3;

const fmtMoney = (n: number) => `Rs. ${Number(n).toFixed(2)}`;
const text = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
const fmtDate = (d: unknown) =>
  d ? new Date(d as string).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—';
const fmtDateTime = (d: unknown) =>
  d ? new Date(d as string).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—';

/** Truncate a value to fit a column width with ellipsis — PDFKit does not clip overflow. */
const fitCell = (doc: PDFKit.PDFDocument, v: string, w: number): string => {
  if (doc.widthOfString(v) <= w) return v;
  let t = v;
  while (t.length > 0 && doc.widthOfString(t + '…') > w) t = t.slice(0, -1);
  return t.length > 0 ? t + '…' : '…';
};

/** Ledger groups that represent money accounts — not the "party" side of a voucher. */
const ACCOUNT_GROUPS = new Set(['BANK', 'CASH']);

/**
 * Display label for a voucher-linked entry: the non-bank/cash ledger names
 * (the party/expense side), falling back to the voucher description.
 */
const voucherParty = (v: any): string => {
  const les: any[] = v?.ledgerEntries ?? [];
  const partyNames = les
    .filter((l) => !ACCOUNT_GROUPS.has(l.ledger?.group))
    .map((l) => l.ledger?.name)
    .filter(Boolean);
  const names = partyNames.length ? partyNames : les.map((l) => l.ledger?.name).filter(Boolean);
  return names.length ? [...new Set<string>(names)].join(', ') : text(v?.description);
};

/** Draws the branded top header box (logo + project + date box). Returns the y below it. */
function drawHeader(doc: PDFKit.PDFDocument, logoBuffer: Buffer | null, project: any, date: Date): number {
  const headerTop = 24;
  const headerH = 78;
  const dateBoxW = 120;
  const dateBoxX = RIGHT - dateBoxW - 12;

  doc.roundedRect(LEFT, headerTop, WIDTH, headerH, 6).fill('#ffffff').stroke(BORDER);

  const sepX = dateBoxX - 6;
  doc.moveTo(sepX, headerTop + 12).lineTo(sepX, headerTop + headerH - 12).stroke(BORDER);

  if (logoBuffer) {
    try {
      doc.image(logoBuffer, LEFT + 12, headerTop + 8, { fit: [70, 62] });
    } catch {
      // logo failed to render — leave header text-only
    }
  }

  const titleX = LEFT + (logoBuffer ? 94 : 16);
  const titleWidth = 245;
  const title = text(project?.name ?? 'Hospital Construction ERP');

  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(17);
  const titleH = doc.heightOfString(title, { width: titleWidth });
  doc.text(title, titleX, headerTop + 12, { width: titleWidth });

  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
    .text(text(project?.officeAddress), titleX, headerTop + 14 + titleH + 4, { width: titleWidth });

  doc.roundedRect(dateBoxX, headerTop + 10, dateBoxW, 58, 4).fill('#ffffff').stroke(BORDER);
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(9)
    .text('SHEET DATE', dateBoxX, headerTop + 22, { width: dateBoxW, align: 'center' });
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(13)
    .text(fmtDate(date), dateBoxX, headerTop + 40, { width: dateBoxW, align: 'center' });

  return headerTop + headerH + 12;
}

/** Label: value pair used on the left column of a detail block. Returns new y. */
function drawLabelPair(doc: PDFKit.PDFDocument, labelText: string, value: string, xx: number, yy: number, ww: number): number {
  doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(`${labelText}:`, xx, yy, { width: 82 });
  const valueW = ww - 90;
  const valueH = doc.heightOfString(value, { width: valueW });
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8).text(value, xx + 86, yy, { width: valueW });
  return yy + Math.max(13, valueH + 3);
}

/** Draws one entry's full detail block: source-doc details + payment box. Returns new y. */
function drawEntryDetails(doc: PDFKit.PDFDocument, e: any, startY: number): number {
  let y = e.voucher ? drawVoucherDetails(doc, e, startY) : drawPoDetails(doc, e, startY);
  return drawPaymentBox(doc, e, y);
}

/** PO detail block: PO meta + vendor box + items table. Returns new y. */
function drawPoDetails(doc: PDFKit.PDFDocument, e: any, startY: number): number {
  const po = e.purchaseOrder;
  let y = startY;

  doc.moveTo(LEFT, y).lineTo(RIGHT, y).stroke(BORDER);
  y += 8;
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(11)
    .text(`PO DETAILS — ${text(po?.poNumber)}`, LEFT, y);
  y += 16;

  const leftW = 240;
  const gap = 10;
  const rightW = WIDTH - leftW - gap;
  const rightCol = LEFT + leftW + gap;
  const blockTop = y;

  const drawLabel = (labelText: string, value: string, xx: number, yy: number, ww: number) => {
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(`${labelText}:`, xx, yy, { width: 82 });
    const valueW = ww - 90;
    const valueH = doc.heightOfString(value, { width: valueW });
    doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8).text(value, xx + 86, yy, { width: valueW });
    return yy + Math.max(13, valueH + 3);
  };

  const paymentTypeLabel =
    po?.paymentType === 'ADVANCE' ? 'Against Advance'
    : po?.paymentType === 'FULL_PAYMENT' ? 'Against Full Payment'
    : 'After Delivery';

  y = drawLabel('PO Date', fmtDate(po?.date), LEFT, y, leftW);
  y = drawLabel('Payment Type', paymentTypeLabel, LEFT, y, leftW);
  y = drawLabel('Payment Terms', text(po?.paymentTerms), LEFT, y, leftW);
  y = drawLabel('Delivery Due', fmtDate(po?.deliveryDate), LEFT, y, leftW);
  y = drawLabel('Budget Head', text(po?.budgetHead?.particulars), LEFT, y, leftW);
  y = drawLabel('PO Created By', text(po?.createdByUser?.name), LEFT, y, leftW);
  y = drawLabel('Grand Total', fmtMoney(Number(po?.grandTotal)), LEFT, y, leftW);
  y = drawLabel('Net Payable', fmtMoney(Number(po?.netPayable)), LEFT, y, leftW);

  // Vendor box
  const vBoxH = 80;
  doc.roundedRect(rightCol, blockTop, rightW, vBoxH, 4).stroke(BORDER);
  doc.rect(rightCol, blockTop, rightW, 20).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9.5)
    .text('VENDOR DETAILS:', rightCol + 8, blockTop + 5);

  const vData = [
    ['Name', text(po?.vendor?.name)],
    ['Code', text(po?.vendor?.vendorCode)],
    ['Contact', text(po?.vendor?.phone ?? po?.vendor?.contactPersonPhone)],
    ['Address', text(po?.vendor?.address)],
  ];
  let vy = blockTop + 26;
  for (const [k, v] of vData) {
    const vLabelW = 52;
    const vValueW = rightW - vLabelW - 18;
    const vh = doc.heightOfString(v, { width: vValueW });
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(`${k}:`, rightCol + 8, vy, { width: vLabelW });
    doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8).text(v, rightCol + 8 + vLabelW, vy, { width: vValueW });
    vy += Math.max(12, vh + 2);
  }

  y = Math.max(y, blockTop + vBoxH + 10);

  // PO items table
  const items = (po?.items ?? []).map(recordedLine);
  if (items.length > 0) {
    const iCols = [
      { label: 'S.No', w: 24 },
      { label: 'Material', w: 0 },
      { label: 'Qty', w: 40 },
      { label: 'Unit', w: 44 },
      { label: 'Unit Price', w: 80 },
      { label: 'Amount', w: 85 },
    ];
    iCols[1].w = WIDTH - iCols.filter((_, i2) => i2 !== 1).reduce((s, c) => s + c.w + COL_GAP, 0);
    const iX = iCols.map((_, i2) => LEFT + iCols.slice(0, i2).reduce((s, c2) => s + c2.w + COL_GAP, 0));

    doc.rect(LEFT, y, WIDTH, 18).fill('#ffffff').stroke(BORDER);
    doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8);
    iCols.forEach((c, i2) => {
      const align = c.label === 'S.No' ? 'center' : c.label === 'Unit Price' || c.label === 'Amount' ? 'right' : 'left';
      doc.text(c.label, iX[i2] + 4, y + 5, { width: c.w - 8, align });
    });
    y += 18;

    const iRowH = 15;
    items.forEach((it: any, i2: number) => {
      doc.rect(LEFT, y, WIDTH, iRowH).stroke(BORDER);
      doc.fillColor(DARK).font('Helvetica').fontSize(8);
      const vals = [
        String(i2 + 1),
        text(it.materialName),
        text(it.quantity),
        text(it.unit),
        fmtMoney(Number(it.unitPrice)),
        fmtMoney(Number(it.amount)),
      ];
      iCols.forEach((c, ci) => {
        const align = c.label === 'S.No' ? 'center' : c.label === 'Unit Price' || c.label === 'Amount' ? 'right' : 'left';
        doc.text(fitCell(doc, vals[ci], c.w - 8), iX[ci] + 4, y + 3, { width: c.w - 8, align, lineBreak: false });
      });
      y += iRowH;
    });
    y += 8;
  }

  return y;
}

/** Voucher detail block: voucher meta + ledger lines table. Returns new y. */
function drawVoucherDetails(doc: PDFKit.PDFDocument, e: any, startY: number): number {
  const v = e.voucher;
  let y = startY;

  doc.moveTo(LEFT, y).lineTo(RIGHT, y).stroke(BORDER);
  y += 8;
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(11)
    .text(`VOUCHER DETAILS — ${text(v?.jvNumber)}`, LEFT, y);
  y += 16;

  const leftW = 240;
  const gap = 10;
  const rightW = WIDTH - leftW - gap;
  const rightCol = LEFT + leftW + gap;
  const blockTop = y;

  y = drawLabelPair(doc, 'Voucher Date', fmtDate(v?.date), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Voucher Type', text(v?.voucherType), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Voucher Status', text(v?.status), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Cheque No.', text(v?.chequeNumber), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Cheque Date', fmtDate(v?.chequeDate), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Created By', text(v?.createdByUser?.name), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Total Debit', fmtMoney(Number(v?.totalDebit)), LEFT, y, leftW);
  y = drawLabelPair(doc, 'Total Credit', fmtMoney(Number(v?.totalCredit)), LEFT, y, leftW);

  // Particulars box — mirrors the PO block's vendor box position.
  const pBoxH = 80;
  doc.roundedRect(rightCol, blockTop, rightW, pBoxH, 4).stroke(BORDER);
  doc.rect(rightCol, blockTop, rightW, 20).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9.5)
    .text('PARTICULARS:', rightCol + 8, blockTop + 5);
  doc.fillColor(DARK).font('Helvetica').fontSize(8.5)
    .text(text(v?.description), rightCol + 8, blockTop + 26, { width: rightW - 16, height: pBoxH - 30 });

  y = Math.max(y, blockTop + pBoxH + 10);

  // Ledger lines table
  const lines = v?.ledgerEntries ?? [];
  if (lines.length > 0) {
    const lCols = [
      { label: 'S.No', w: 24 },
      { label: 'Ledger', w: 0 },
      { label: 'Cost Center', w: 110 },
      { label: 'Debit', w: 80 },
      { label: 'Credit', w: 85 },
    ];
    lCols[1].w = WIDTH - lCols.filter((_, i2) => i2 !== 1).reduce((s, c) => s + c.w + COL_GAP, 0);
    const lX = lCols.map((_, i2) => LEFT + lCols.slice(0, i2).reduce((s, c2) => s + c2.w + COL_GAP, 0));

    doc.rect(LEFT, y, WIDTH, 18).fill('#ffffff').stroke(BORDER);
    doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8);
    lCols.forEach((c, i2) => {
      const align = c.label === 'S.No' ? 'center' : c.label === 'Debit' || c.label === 'Credit' ? 'right' : 'left';
      doc.text(c.label, lX[i2] + 4, y + 5, { width: c.w - 8, align });
    });
    y += 18;

    const lRowH = 15;
    lines.forEach((l: any, i2: number) => {
      doc.rect(LEFT, y, WIDTH, lRowH).stroke(BORDER);
      doc.fillColor(DARK).font('Helvetica').fontSize(8);
      const vals = [
        String(i2 + 1),
        text(l.ledger?.name),
        text(l.budgetHead?.particulars),
        Number(l.debit) > 0 ? fmtMoney(Number(l.debit)) : '—',
        Number(l.credit) > 0 ? fmtMoney(Number(l.credit)) : '—',
      ];
      lCols.forEach((c, ci) => {
        const align = c.label === 'S.No' ? 'center' : c.label === 'Debit' || c.label === 'Credit' ? 'right' : 'left';
        doc.text(fitCell(doc, vals[ci], c.w - 8), lX[ci] + 4, y + 3, { width: c.w - 8, align, lineBreak: false });
      });
      y += lRowH;
    });
    y += 8;
  }

  return y;
}

/** Payment made box (highlighted) — shared by PO and voucher entries. Returns new y. */
function drawPaymentBox(doc: PDFKit.PDFDocument, e: any, y: number): number {
  const payBoxH = e.notes ? 62 : 50;
  doc.roundedRect(LEFT, y, WIDTH, payBoxH, 4).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text('PAYMENT MADE:', LEFT + 10, y + 6);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text(`Amount: ${fmtMoney(Number(e.amount))}    Mode: ${text(e.paymentMode)}`,
      LEFT + 10, y + 20, { width: WIDTH - 20 });
  doc.fillColor(DARK).font('Helvetica').fontSize(7.5)
    .text(`Status: ${text(e.status)}    Recorded By: ${text(e.createdByUser?.name)}    Recorded At: ${fmtDateTime(e.createdAt)}`,
      LEFT + 10, y + 33, { width: WIDTH - 20 });
  if (e.notes) {
    doc.fillColor(DARK).font('Helvetica').fontSize(7.5)
      .text(`Notes: ${text(e.notes)}`, LEFT + 10, y + 46, { width: WIDTH - 20 });
  }
  return y + payBoxH + 16;
}

/** Signature block — Signature / T.Vinod Kumar, bottom-right. */
function drawSignature(doc: PDFKit.PDFDocument, y: number): number {
  const sigY = Math.max(y + 16, PAGE_H - 120);
  const sigW = 180;
  const sigX = RIGHT - sigW;

  doc.moveTo(sigX, sigY).lineTo(RIGHT, sigY).stroke(DARK);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text('Signature', sigX, sigY + 6, { width: sigW, align: 'center' });
  doc.fillColor(MUTED).font('Helvetica').fontSize(8.5)
    .text('T.Vinod Kumar', sigX, sigY + 20, { width: sigW, align: 'center' });

  return sigY;
}

/** Entries summary table + day total row. Returns new y. */
function drawSummaryTable(doc: PDFKit.PDFDocument, entries: any[], _date: Date, startY: number, showDescription = false): number {
  let y = startY;

  const cols = [
    { label: 'S.No', w: 36, align: 'center' as const },
    { label: 'PO / Voucher', w: 88, align: 'left' as const },
    { label: 'Vendor / Particulars', w: 115, align: 'left' as const },
    { label: 'Mode', w: 85, align: 'left' as const },
    { label: 'Status', w: 72, align: 'left' as const },
    { label: 'Amount', w: 0, align: 'right' as const }, // remainder
  ];
  const descIdx = cols.findIndex((c) => c.w === 0);
  cols[descIdx].w = WIDTH - cols.filter((_, i) => i !== descIdx).reduce((s, c) => s + c.w + COL_GAP, 0);
  const colX = cols.map((_, i) => LEFT + cols.slice(0, i).reduce((s, c2) => s + c2.w + COL_GAP, 0));

  doc.rect(LEFT, y, WIDTH, 20).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8.5);
  cols.forEach((c, i) => {
    doc.text(c.label, colX[i] + 4, y + 6, { width: c.w - 8, align: c.align, lineBreak: false });
  });
  y += 20;

  const sumRowH = 16;
  // The description secondary row spans from the PO Number column's left edge
  // up to (but not under) the Amount column — the S.No column stays outside it.
  // +4 / -8 match the standard text inset used by every cell.
  const descX = colX[1] + 4;
  const descW = colX[descIdx] - 8 - descX;
  if (entries.length === 0) {
    // Empty-day sheet — still render a clear "no payments" row so the
    // exported PDF isn't just a bare header.
    doc.rect(LEFT, y, WIDTH, sumRowH).stroke(BORDER);
    doc.fillColor(MUTED).font('Helvetica-Oblique').fontSize(8)
      .text('No payments recorded on this date', LEFT + 4, y + 4, { width: WIDTH - 8, align: 'center' });
    y += sumRowH;
  }
  entries.forEach((e, i) => {
    // Description (notes) gets its own secondary line under the entry row.
    const desc = showDescription ? String(e.notes ?? '').trim() : '';
    const descH = desc ? doc.heightOfString(desc, { width: descW, align: 'justify' }) + 6 : 0;
    const entryH = sumRowH + descH;

    doc.rect(LEFT, y, WIDTH, entryH).stroke(BORDER);
    doc.fillColor(DARK).font('Helvetica').fontSize(8);
    const vals = [
      String(i + 1),
      text(e.purchaseOrder?.poNumber ?? e.voucher?.jvNumber),
      e.purchaseOrder ? text(e.purchaseOrder.vendor?.name) : voucherParty(e.voucher),
      text(e.paymentMode),
      text(e.status),
      fmtMoney(Number(e.amount)),
    ];
    cols.forEach((c, ci) => {
      doc.font(c.label === 'Amount' ? 'Helvetica-Bold' : 'Helvetica').fontSize(c.label === 'Amount' ? 9.5 : 8);
      doc.text(fitCell(doc, vals[ci], c.w - 8), colX[ci] + 4, y + 4, { width: c.w - 8, align: c.align, lineBreak: false });
    });
    if (desc) {
      doc.fillColor(MUTED).font('Helvetica-Oblique').fontSize(7.5)
        .text(desc, descX, y + sumRowH, { width: descW, align: 'justify' });
    }
    y += entryH;
  });

  const totalAmount = entries.reduce(
    (sum, e) => (e.status === 'PENDING' ? sum : sum + Number(e.amount)),
    0,
  );
  const payableAmount = entries.reduce(
    (sum, e) => (e.status === 'PENDING' ? sum + Number(e.amount) : sum),
    0,
  );
  const grandTotal = totalAmount + payableAmount;
  doc.rect(LEFT, y, WIDTH, 22).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text('GRAND TOTAL', LEFT + 8, y + 6, { width: WIDTH - 110 });
  doc.text(fmtMoney(grandTotal), LEFT + 8, y + 6, { width: WIDTH - 16, align: 'right' });
  y += 22;
  doc.rect(LEFT, y, WIDTH, 22).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text('TOTAL PAID', LEFT + 8, y + 6, { width: WIDTH - 110 });
  doc.text(fmtMoney(totalAmount), LEFT + 8, y + 6, { width: WIDTH - 16, align: 'right' });
  y += 22;
  doc.rect(LEFT, y, WIDTH, 22).fill('#ffffff').stroke(BORDER);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(9)
    .text('TOTAL PAYABLE', LEFT + 8, y + 6, { width: WIDTH - 110 });
  doc.text(fmtMoney(payableAmount), LEFT + 8, y + 6, { width: WIDTH - 16, align: 'right' });
  y += 22;

  return y;
}

/** Draws the day-level narration box (label + wrapped text). Returns the y below it.
 *  Narration is visually capped at 2 lines so a long note never stretches the
 *  voucher — the stored value is untouched; overflow is clipped with "…". */
function drawNarration(doc: PDFKit.PDFDocument, narration: string, y: number): number {
  const body = String(narration ?? '').trim();
  const innerW = WIDTH - 16;
  doc.font('Helvetica').fontSize(9);
  const lineH = Math.max(doc.currentLineHeight(true), 10);
  const maxTextH = lineH * 2;
  let shown = body;
  if (body && doc.heightOfString(body, { width: innerW }) > maxTextH) {
    // Longest prefix that still fits two lines, then an ellipsis marker.
    let lo = 0;
    let hi = body.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (doc.heightOfString(body.slice(0, mid) + '…', { width: innerW }) <= maxTextH) lo = mid;
      else hi = mid - 1;
    }
    shown = `${body.slice(0, lo).trimEnd()}…`;
  }
  const textH = shown ? Math.min(doc.heightOfString(shown, { width: innerW }), maxTextH) : 12;
  const boxH = 16 + Math.max(textH, 12) + 8;
  if (y + boxH > PAGE_H - 110) {
    doc.addPage();
    y = 40;
  }
  doc.rect(LEFT, y, WIDTH, boxH).stroke(BORDER);
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7)
    .text('NARRATION', LEFT + 8, y + 5);
  doc.fillColor(DARK).font('Helvetica').fontSize(9)
    .text(shown, LEFT + 8, y + 16, { width: innerW, height: maxTextH, ellipsis: true });
  return y + boxH;
}

/**
 * Streams the Payment Sheet PDF.
 * - summaryOnly (day sheet): one page — header, all entries as rows with a
 *   description column, day total, signature.
 * - default (per-entry PDF): full detail — summary + PO/vendor details +
 *   payment box + signature.
 */
export async function streamPaymentSheetPdf(
  res: NodeJS.WritableStream,
  date: Date,
  entries: any[],
  project: any,
  options: { summaryOnly?: boolean; narration?: string } = {},
) {
  const doc = new PDFDocument({ margin: 0, size: 'A4', bufferPages: true });
  doc.pipe(res as unknown as any);

  // ── Load logo if present ──
  let logoBuffer: Buffer | null = null;
  if (project?.logoUrl) {
    try {
      const raw = await getStorageService().getFile(project.logoUrl);
      logoBuffer = await sharp(raw)
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .png({ compressionLevel: 9 })
        .resize({ width: 800, height: 400, fit: 'inside', withoutEnlargement: true })
        .toBuffer();
      // Pre-validate the PNG renders; fall back to JPEG bytes if not
      try {
        await sharp(logoBuffer).stats();
      } catch {
        logoBuffer = await sharp(logoBuffer).jpeg({ quality: 95 }).toBuffer();
      }
    } catch (err: any) {
      console.error('[PaymentSheet PDF] Failed to load/process logo:', err?.message ?? err);
      logoBuffer = null;
    }
  }

  // ── Page 1: header + summary ──
  let y = drawHeader(doc, logoBuffer, project, date);
  doc.fillColor(DARK).font('Helvetica-Bold').fontSize(15).text('PAYMENT SHEET', LEFT, y);
  y += 20;
  y = drawSummaryTable(doc, entries, date, y, options.summaryOnly);

  if (options.summaryOnly) {
    // Day sheet — narration box (if any), then signature at the bottom.
    if (options.narration !== undefined && options.narration !== null) {
      y = drawNarration(doc, options.narration, y + 10);
    }
    drawSignature(doc, y);
  } else {
    for (const e of entries) {
      if (y > PAGE_H - 220) { doc.addPage(); y = 40; }
      y = drawEntryDetails(doc, e, y + 12);
    }
    drawSignature(doc, y);
  }

  // ── Footer on every page ──
  const pageRange = doc.bufferedPageRange();
  for (let i = pageRange.start; i < pageRange.start + pageRange.count; i++) {
    doc.switchToPage(i);
    doc.moveTo(LEFT, PAGE_H - 42).lineTo(RIGHT, PAGE_H - 42).stroke(BORDER);
    doc.fillColor(MUTED).font('Helvetica').fontSize(7)
      .text(`Generated from Hospital Construction ERP — ${new Date().toLocaleDateString('en-IN')}`,
        LEFT, PAGE_H - 34, { width: WIDTH, align: 'center' });
  }

  doc.end();
}

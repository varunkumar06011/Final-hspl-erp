import { lineLabel } from '@hospital-erp/shared';
import { recordedLine } from '../utils/recordedWording';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { getStorageService } from './storage.service';
import { prisma } from '../config/prisma';
import { getRoleLabel } from '@hospital-erp/shared';
import { PO_SIGNING_ROLES, signatureBuffer } from './signature.service';

/**
 * One-off internal adjustments: these POs are printed with a different bill-to / vendor
 * (the PO record itself is untouched). Keyed by PO number.
 */
const INTERNAL_PDF_OVERRIDES: Record<string, { billToName: string; vendorName: string }> = {
  'VGH-PO108': { billToName: 'Vgrand Infra', vendorName: 'Vgrand Infra' },
};

export async function streamPurchaseOrderPdf(res: NodeJS.WritableStream, po: any) {
  const override = INTERNAL_PDF_OVERRIDES[String(po.poNumber ?? '').toUpperCase()];
  const doc = new PDFDocument({ margin: 0, size: 'A4', bufferPages: true });
  doc.pipe(res as unknown as any);

  const pageW = 595;
  const pageH = 842;
  const left = 42;
  const right = pageW - left;
  const width = right - left;

  const primary = '#0F4C4C';
  const primaryLight = '#E8F5F5';
  const dark = '#263238';
  const muted = '#78909C';
  const border = '#B0BEC5';

  const fmtMoney = (n: number) => `Rs. ${Number(n).toFixed(2)}`;
  const text = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));

  // ── Load logo if present ──
  let logoBuffer: Buffer | null = null;
  if (po.project?.logoUrl) {
    try {
      const raw = await getStorageService().getFile(po.project.logoUrl);
      logoBuffer = await sharp(raw)
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .png({ compressionLevel: 9 })
        .resize({ width: 800, height: 400, fit: 'inside', withoutEnlargement: true })
        .toBuffer();
    } catch (err: any) {
      console.error('[PO PDF] Failed to load/process logo:', err?.message ?? err);
    }
  }

  // ── Find the project head (shown in the meta block) ──
  const head = await prisma.user.findFirst({
    where: { isActive: true, role: 'PROJECT_HEAD' },
    select: { name: true },
  });

  // ── Top header box (repeated on every page) ──
  const drawHeader = async () => {
  const headerTop = 22;
  const headerH = 82;
  const poBoxW = 130;
  const poBoxX = right - poBoxW - 16;

  doc.roundedRect(left, headerTop, width, headerH, 6).fill('#ffffff').stroke(border);

  // Vertical separator between company info and PO number
  const sepX = poBoxX - 8;
  doc.moveTo(sepX, headerTop + 15).lineTo(sepX, headerTop + headerH - 15).stroke(border);

  // Logo on the left
  const logoW = 66;
  const logoH = 60;
  if (logoBuffer) {
    try {
      doc.image(logoBuffer, left + 12, 30, { fit: [logoW, logoH] });
    } catch (err: any) {
      console.error('[PO PDF] PNG logo failed to render, falling back to JPEG:', err?.message ?? err);
      try {
        const jpegBuffer = await sharp(logoBuffer).jpeg({ quality: 95 }).toBuffer();
        doc.image(jpegBuffer, left + 14, 36, { fit: [logoW, logoH] });
      } catch (err2: any) {
        console.error('[PO PDF] JPEG logo fallback also failed:', err2?.message ?? err2);
      }
    }
  }

  const titleX = left + (logoBuffer ? 92 : 18);
  const titleWidth = 250;
  const title = text(po.project?.name ?? 'Hospital Construction ERP');

  // Title block
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(16);
  const titleH = doc.heightOfString(title, { width: titleWidth });
  doc.text(title, titleX, 30, { width: titleWidth });

  const addrY = 32 + titleH + 4;
  doc.font('Helvetica').fontSize(7.5).fillColor(muted).text(text(po.project?.officeAddress ?? 'V Grand Health Care Pvt. Ltd.'), titleX, addrY, { width: titleWidth });

  // PO number box on the right
  doc.roundedRect(poBoxX, headerTop + 8, poBoxW, 66, 4).fill('#ffffff').stroke(border);
  doc.fillColor(primary).font('Helvetica-Bold').fontSize(9).text('PO NUMBER', poBoxX, headerTop + 20, { width: poBoxW, align: 'center' });
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(13).text(po.poNumber, poBoxX, headerTop + 40, { width: poBoxW, align: 'center' });
  };

  // Contracts: a sub-PO is titled as such and names its contract and period; a contract's own PO says so too.
  const isSubPo = !!po.contractPo || !!po.contractPoId;
  // Balance sub-PO of a normal PO: part payment, linked to its main PO by parentPoId.
  const isPartPo = !!po.parentPoId && (po.regenerationNumber ?? 0) === 0;
  const docTitle = isSubPo || isPartPo ? 'SUB PURCHASE ORDER' : po.isContract ? 'CONTRACT PURCHASE ORDER' : 'PURCHASE ORDER';
  const periodText = po.periodLabel
    ? `${po.periodLabel}${po.periodFrom ? ` (${new Date(po.periodFrom).toLocaleDateString('en-IN')}${po.periodTo ? ` - ${new Date(po.periodTo).toLocaleDateString('en-IN')}` : ''})` : ''}`
    : '';

  await drawHeader();
  let y = 116;

  // ── Subtitle header ──
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(14).text(docTitle, left, y);
  const isRejected = po.status === 'REJECTED';
  if (isRejected) {
    doc.fillColor('#D32F2F').font('Helvetica-Bold').fontSize(16).text('REJECTED', right - 150, y, { width: 150, align: 'right', lineBreak: false });
  }
  y += 22;

  // ── Left info column ──
  const leftW = 235;
  const gap = 10;
  const rightW = width - leftW - gap;
  const leftCol = left;
  const rightCol = left + leftW + gap;

  const drawLabel = (labelText: string, value: string, xx: number, yy: number, ww: number) => {
    doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(`${labelText}:`, xx, yy, { width: 88 });
    const valueW = ww - 96;
    doc.font('Helvetica-Bold').fontSize(8);
    const valueH = doc.heightOfString(value, { width: valueW });
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(8).text(value, xx + 92, yy, { width: valueW });
    return yy + Math.max(14, valueH + 3);
  };

  const paymentTerms = po.paymentTerms || 'After Delivery & Inspection';

  const paymentTypeLabel =
    po.paymentType === 'ADVANCE' ? 'Against Advance'
    : po.paymentType === 'FULL_PAYMENT' ? 'Against Full Payment'
    : 'After Delivery';

  const vBoxTop = y;
  y = drawLabel('Date', new Date(po.createdAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }), leftCol, y, leftW);
  if (isSubPo) {
    y = drawLabel('Contract PO', text(po.contractPo?.poNumber ?? po.poNumber.replace(/-SUB\d+$/, '')), leftCol, y, leftW);
    if (po.contractPo?.contractTitle) y = drawLabel('Contract', text(po.contractPo.contractTitle), leftCol, y, leftW);
    if (periodText) y = drawLabel('Period', text(periodText), leftCol, y, leftW);
  } else if (isPartPo) {
    y = drawLabel('Main PO', text(po.parentPo?.poNumber ?? po.poNumber.replace(/-SUB\d+$/, '')), leftCol, y, leftW);
  } else if (po.isContract && po.contractTitle) {
    y = drawLabel('Contract', text(po.contractTitle), leftCol, y, leftW);
  }
  y = drawLabel('Created By', text(po.createdByUser?.name), leftCol, y, leftW);
  y = drawLabel('Delivery Due Date', po.deliveryDate ? new Date(po.deliveryDate).toLocaleDateString('en-IN') : '—', leftCol, y, leftW);
  y = drawLabel('Payment Type', paymentTypeLabel, leftCol, y, leftW);
  y = drawLabel('Payment Terms', text(paymentTerms), leftCol, y, leftW);
  y = drawLabel('Project Head', text(head?.name), leftCol, y, leftW);

  // ── Vendor Details box on the right ──
  const vBoxH = 96;
  doc.roundedRect(rightCol, vBoxTop, rightW, vBoxH, 4).stroke(border);
  doc.rect(rightCol, vBoxTop, rightW, 24).fill(primary);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9.5).text('VENDOR DETAILS:', rightCol + 8, vBoxTop + 5);

  const vData = [
    ['Name', text(override ? override.vendorName : po.vendor?.name)],
    ['Contact', text(override ? null : (po.vendor?.phone ?? po.vendor?.contactPersonPhone))],
    ['Bank A/C', text(override ? null : po.vendor?.bankAccountNumber)],
    ['IFSC', text(override ? null : po.vendor?.ifscCode)],
  ];

  let vy = vBoxTop + 29;
  for (const [k, v] of vData) {
    const vLabelW = 60;
    const vValueW = rightW - vLabelW - 22;
    doc.font('Helvetica-Bold').fontSize(7.5);
    const vh = doc.heightOfString(v, { width: vValueW });
    doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(`${k}:`, rightCol + 8, vy, { width: vLabelW });
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(7.5).text(v, rightCol + 8 + vLabelW, vy, { width: vValueW });
    vy += Math.max(13, vh + 2);
  }

  y = Math.max(y, vBoxTop + vBoxH + 10);

  // ── Bill To & Delivery address boxes ──
  const midGap = 10;
  const boxW = (width - midGap) / 2;

  // Measure address heights so boxes are tall enough and do not overlap text
  doc.font('Helvetica').fontSize(8.5);
  const billAddress = text(po.project?.officeAddress);
  const deliveryAddress = text(po.project?.hospitalAddress);
  const billAddrH = doc.heightOfString(billAddress, { width: boxW - 28 });
  const delAddrH = doc.heightOfString(deliveryAddress, { width: boxW - 38 });
  const billMeta = `GSTIN: ${text(po.project?.gstNumber)}  |  PAN: ${text(po.project?.panNumber)}`;
  doc.font('Helvetica').fontSize(7.5);
  const billMetaH = doc.heightOfString(billMeta, { width: boxW - 26 });
  const boxH = Math.max(74, 46 + billAddrH + 6 + billMetaH + 8, 34 + delAddrH + 16);

  // Bill To
  const billBoxX = left;
  doc.roundedRect(billBoxX, y, boxW, boxH, 4).stroke(border);
  doc.rect(billBoxX, y, boxW, 24).fill(primary);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(11).text('BILL TO:', billBoxX + 10, y + 6);
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(9.5).text(text(override ? override.billToName : po.project?.name), billBoxX + 10, y + 32);
  doc.fillColor(dark).font('Helvetica').fontSize(8.5).text(billAddress, billBoxX + 10, y + 46, { width: boxW - 28 });
  doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(billMeta, billBoxX + 10, y + 46 + billAddrH + 6, { width: boxW - 26 });

  // Delivery
  const delBoxX = left + boxW + midGap;
  doc.roundedRect(delBoxX, y, boxW, boxH, 4).stroke(border);
  doc.rect(delBoxX, y, boxW, 24).fill(primary);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(11).text('DELIVERY ADDRESS (Hospital Site):', delBoxX + 10, y + 6);
  doc.fillColor(dark).font('Helvetica').fontSize(8.5).text(deliveryAddress, delBoxX + 10, y + 34, { width: boxW - 38 });

  y += boxH + 10;

  // ── Items table ──
  const colGap = 4;
  const wSno = 24;
  const wDesc = 120;
  const wQty = 34;
  const wUnit = 44;
  const wPrice = 85;
  const wGst = 84;
  const wTotal = 96;

  const colSno = left;
  const colDesc = left + wSno + colGap;
  const colQty = colDesc + wDesc + colGap;
  const colUnit = colQty + wQty + colGap;
  const colPrice = colUnit + wUnit + colGap;
  const colGst = colPrice + wPrice + colGap;
  const colTotal = colGst + wGst + colGap;

  const drawTableHead = () => {
    doc.rect(left, y, width, 26).fill(primary);
    doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9);
    doc.text('S.No', colSno, y + 7, { width: wSno, align: 'center' });
    doc.text('Item Description', colDesc + 4, y + 7, { width: wDesc - 8 });
    doc.text('Qty', colQty, y + 7, { width: wQty, align: 'center' });
    doc.text('Unit', colUnit, y + 7, { width: wUnit, align: 'center' });
    doc.text('Unit Price', colPrice + 4, y + 7, { width: wPrice - 8, align: 'right' });
    doc.text('GST', colGst + 4, y + 7, { width: wGst - 8, align: 'right' });
    doc.text('Total (Inc. GST)', colTotal + 4, y + 7, { width: wTotal - 8, align: 'right' });
    y += 26;
  };

  const drawRow = (i: number, rowH: number, rowFontSize: number, rowTextOffset: number) => {
    const item = recordedLine(po.items[i]);
    if (i % 2 === 0) doc.rect(left, y, width, rowH).fill(primaryLight);
    doc.rect(left, y, width, rowH).stroke(border);

    const itemGstRate = Number(item.gstRate ?? 0);
    const itemTax = Number(item.amount) * itemGstRate / 100;
    const itemIncTotal = Number(item.amount) + itemTax;

    doc.fillColor(dark).font('Helvetica').fontSize(rowFontSize);
    doc.text(String(i + 1), colSno, y + rowTextOffset, { width: wSno, align: 'center', lineBreak: false });
    let description = text(lineLabel(item)); // "Steel - 12mm TMT Bar"
    while (description.length > 3 && doc.widthOfString(description) > wDesc - 8) {
      description = `${description.slice(0, -4).trimEnd()}...`;
    }
    doc.text(description, colDesc + 4, y + rowTextOffset, { width: wDesc - 8, lineBreak: false });
    doc.text(String(item.quantity), colQty, y + rowTextOffset, { width: wQty, align: 'center', lineBreak: false });
    doc.text(text(item.unit), colUnit, y + rowTextOffset, { width: wUnit, align: 'center', lineBreak: false });
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(rowFontSize);
    doc.text(fmtMoney(Number(item.unitPrice)), colPrice + 4, y + rowTextOffset, { width: wPrice - 8, align: 'right', lineBreak: false });
    doc.fillColor(dark).font('Helvetica').fontSize(Math.max(6, rowFontSize - 0.5));
    doc.text(`${itemGstRate}% (Rs. ${itemTax.toLocaleString('en-IN', { maximumFractionDigits: 2 })})`, colGst + 4, y + rowTextOffset, { width: wGst - 8, align: 'right', lineBreak: false });
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(rowFontSize);
    doc.text(fmtMoney(itemIncTotal), colTotal + 4, y + rowTextOffset, { width: wTotal - 8, align: 'right', lineBreak: false });
    y += rowH;
  };

  // ── Approval & Authorization boxes (drawn on every page) ──
  // One box per signing role. A box is filled from the approval step the role actually
  // decided: the approver's name, the full date, and — when they had a saved digital
  // signature at that moment — the signature picture (a snapshot, so a later change to
  // their signature never alters this document).
  const signRoles = [...PO_SIGNING_ROLES];
  type SignStep = {
    approverRole: string;
    status: string;
    approverUser?: { name: string } | null;
    decidedAt?: Date | string | null;
    digitallySigned?: boolean;
    signature?: { imageData: string } | null;
  };
  const steps: SignStep[] = po.approvalWorkflow?.steps ?? [];
  const boxes = signRoles.map((role) => {
    const step = steps.find((st) => st.approverRole === role && st.status === 'APPROVED' && st.approverUser);
    return {
      roleName: getRoleLabel(role),
      name: step?.approverUser ? String(step.approverUser.name) : null,
      decidedAt: step?.decidedAt ? new Date(step.decidedAt) : null,
      image: step?.digitallySigned ? signatureBuffer(step.signature?.imageData) : null,
    };
  });
  const fmtSignedAt = (d: Date) =>
    d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  const sigGap = 8;
  const sigW = (width - sigGap * (boxes.length - 1)) / boxes.length;
  const sigH = 84;
  const approvalHeadingH = 20;
  const approvalBlockH = approvalHeadingH + sigH + 6;

  const drawApproval = (yy: number) => {
    doc.fillColor(primary).font('Helvetica-Bold').fontSize(10.5).text('APPROVAL & AUTHORIZATION:', left, yy, { lineBreak: false });
    yy += approvalHeadingH;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const sx = left + i * (sigW + sigGap);
      doc.roundedRect(sx, yy, sigW, sigH, 4).stroke(border);
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(b.roleName, sx + 4, yy + 4, { width: sigW - 8, align: 'center', lineBreak: false });
      if (!b.name) continue;
      if (b.image) {
        try {
          doc.image(b.image, sx + 6, yy + 13, { fit: [sigW - 12, 32], align: 'center', valign: 'center' });
        } catch (err) {
          console.error('[PO PDF] Could not draw signature:', err instanceof Error ? err.message : err);
        }
      }
      doc.moveTo(sx + 8, yy + 47).lineTo(sx + sigW - 8, yy + 47).lineWidth(0.4).stroke(border);
      doc.lineWidth(1);
      doc.fillColor(dark).font('Helvetica-Bold').fontSize(8).text(text(b.name), sx + 4, yy + 51, { width: sigW - 8, align: 'center', lineBreak: false });
      if (b.decidedAt) {
        doc.fillColor(dark).font('Helvetica').fontSize(6.5).text(fmtSignedAt(b.decidedAt), sx + 2, yy + 63, { width: sigW - 4, align: 'center', lineBreak: false });
      }
      if (b.image) {
        doc.fillColor(muted).font('Helvetica-Oblique').fontSize(5.5).text('This document was digitally signed', sx + 2, yy + 74, { width: sigW - 4, align: 'center', lineBreak: false });
      }
    }
    return yy + sigH + 6;
  };

  // ── Notes, totals, approval, referred-by and footer ("tail") ──
  const poNotes = (po as { notes?: string | null }).notes;
  const hasNotes = !!(poNotes && poNotes.trim().length > 0);
  const deductionRows = Array.isArray((po as { deductions?: unknown }).deductions) ? (po as { deductions: { amount: number; reason: string }[] }).deductions : [];
  const hasAdvance = deductionRows.length === 0 && po.advanceAmount !== null && po.advanceAmount !== undefined && Number(po.advanceAmount) > 0;

  let notesBoxH = 0;
  if (hasNotes) {
    doc.font('Helvetica-Bold').fontSize(8.5);
    notesBoxH = Math.max(30, 18 + doc.heightOfString(poNotes!.trim(), { width: width - 24, align: 'left' }) + 10);
  }
  const tailH =
    (hasNotes ? 5 + notesBoxH + 6 : 0) +
    6 + 62 +
    (deductionRows.length > 0 ? 6 + deductionRows.length * 20 + 20 + 22 : 0) +
    (hasAdvance ? 5 + 22 + 20 : 0) +
    10 + approvalBlockH + 26 + 2 + 14;

  const drawTail = () => {
    // ── PO Description / Notes (highlighted) ──
    if (hasNotes) {
      y += 5;
      const notesW = width;
      doc.rect(left, y, notesW, notesBoxH).fill('#FFF8E1').stroke('#FFB300');
      doc.fillColor('#E65100').font('Helvetica-Bold').fontSize(8.5).text('Description', left + 8, y + 6, { width: notesW - 16 });
      doc.fillColor(dark).font('Helvetica').fontSize(9).text(poNotes!.trim(), left + 8, y + 18, { width: notesW - 24, align: 'left' });
      y += notesBoxH + 6;
    }

    // ── Totals ──
    const totalsW = 240;
    const totalsX = right - totalsW;

    const drawTotal = (lbl: string, val: string, yy: number, bg = false) => {
      const rowHeight = bg ? 22 : 20;
      if (bg) doc.rect(totalsX, yy, totalsW, rowHeight).fill(primary);
      else doc.rect(totalsX, yy, totalsW, rowHeight).fill(primaryLight).stroke(border);
      const labelW = 165;
      const valueW = totalsW - labelW - 16;
      doc.fillColor(bg ? '#fff' : muted).font('Helvetica').fontSize(7.5).text(lbl, totalsX + 8, yy + 5, { width: labelW, lineBreak: false });
      doc.fillColor(bg ? '#fff' : dark).font('Helvetica-Bold').fontSize(8).text(val, totalsX + 8 + labelW, yy + 5, { width: valueW, align: 'right', lineBreak: false });
      return yy + rowHeight;
    };

    // Highlighted advance row — amber background to draw attention to the amount payable now
    const advanceHighlight = '#E65100';
    const drawAdvanceTotal = (lbl: string, val: string, yy: number) => {
      doc.rect(totalsX, yy, totalsW, 22).fill(advanceHighlight);
      const labelW = 140;
      const valueW = totalsW - labelW - 16;
      doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8).text(lbl, totalsX + 8, yy + 6, { width: labelW, lineBreak: false });
      doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8.5).text(val, totalsX + 8 + labelW, yy + 6, { width: valueW, align: 'right', lineBreak: false });
      return yy + 22;
    };

    y += 6;
    y = drawTotal('Subtotal (Excl. GST):', fmtMoney(Number(po.totalAmount)), y);
    const gstRate = po.items.length > 0 ? Number(po.items[0]?.gstRate ?? 0) : 0;
    const gstLabel = Number(po.gstAmount) > 0 ? `GST (${gstRate}%):` : 'GST (No Gst Applicable):';
    y = drawTotal(gstLabel, Number(po.gstAmount) > 0 ? fmtMoney(Number(po.gstAmount)) : 'Rs. 0.00', y);
    y = drawTotal('GRAND TOTAL (Inclusive of all taxes):', fmtMoney(Number(po.grandTotal)), y, true);

    // ── Deductions breakdown ──
    if (deductionRows.length > 0) {
      y += 6;
      deductionRows.forEach((d) => {
        y = drawTotal(`Less: ${d.reason}`, `-${fmtMoney(Number(d.amount))}`, y);
      });
      y = drawTotal('Total Deductions:', fmtMoney(Number(po.totalDeductions)), y);
      y = drawTotal('NET PAYABLE:', fmtMoney(Number(po.netPayable)), y, true);
    }

    // For ADVANCE / FULL_PAYMENT POs, show the advance breakdown.
    // Skip when deductions exist — NET PAYABLE already represents the final amount.
    if (hasAdvance) {
      const advanceVal = Number(po.advanceAmount);
      const outstandingVal = Math.max(0, Number(po.grandTotal) - advanceVal);
      y += 5;
      y = drawAdvanceTotal('ADVANCE NOW PAY:', fmtMoney(advanceVal), y);
      y = drawTotal('Outstanding (after advance):', fmtMoney(outstandingVal), y);
    }
    y += 10;

    y = drawApproval(y);

    // ── Referred By — a separate field below the signature boxes. ──
    const refName = po.referredBy?.trim();
    doc.fillColor(muted).font('Helvetica-Bold').fontSize(8.5).text('Referred By:', left, y + 10, { width: 90 });
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(9.5).text(text(refName || '—'), left + 92, y + 10, { width: width - 92, lineBreak: false });
    y += 26;

    // ── Footer ──
    y += 2;
    doc.moveTo(left, y).lineTo(right, y).stroke(primary);
    doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(`Generated from Hospital Construction ERP — ${new Date().toLocaleDateString('en-IN')}`, left, y + 4, { width, align: 'center', lineBreak: false });
  };

  drawTableHead();

  const maxBottom = pageH - 14;
  const singleRowH = Math.min(21, (maxBottom - y - tailH) / Math.max(1, po.items.length));

  if (singleRowH >= 10) {
    // Everything fits on one sheet: original compact layout.
    const rowH = singleRowH;
    const rowFontSize = rowH < 14 ? 6.5 : rowH < 17 ? 7 : 8;
    const rowTextOffset = Math.max(2, (rowH - rowFontSize) / 2 - 1);
    for (let i = 0; i < po.items.length; i++) drawRow(i, rowH, rowFontSize, rowTextOffset);
    drawTail();
  } else {
    // Too many items for one sheet: continue on further sheets. Every sheet
    // carries the header and its own Approval & Authorization boxes.
    const rowH = 18;
    const rowFontSize = 8;
    const rowTextOffset = 5;
    const approvalTop = pageH - 26 - approvalBlockH;
    const startNewSheet = async () => {
      doc.addPage();
      await drawHeader();
      y = 116;
      doc.fillColor(dark).font('Helvetica-Bold').fontSize(11).text(`${docTitle} (continued)`, left, y, { lineBreak: false });
      y += 22;
      drawTableHead();
    };

    let i = 0;
    while (i < po.items.length) {
      // Rows on this sheet must leave room for the approval boxes.
      while (i < po.items.length && y + rowH <= approvalTop - 8) {
        drawRow(i, rowH, rowFontSize, rowTextOffset);
        i++;
      }
      if (i < po.items.length) {
        drawApproval(approvalTop);
        await startNewSheet();
      }
    }
    if (y + tailH > maxBottom) {
      drawApproval(approvalTop);
      await startNewSheet();
    }
    drawTail();
  }

  // ── Page numbers (multi-sheet only) ──
  const range = doc.bufferedPageRange();
  if (range.count > 1) {
    for (let p = 0; p < range.count; p++) {
      doc.switchToPage(range.start + p);
      doc.fillColor(muted).font('Helvetica').fontSize(7).text(`Page ${p + 1} of ${range.count}`, right - 100, pageH - 16, { width: 100, align: 'right', lineBreak: false });
    }
  }

  // ── Rejected watermark ──
  if (isRejected) {
    const wmRange = doc.bufferedPageRange();
    for (let p = 0; p < wmRange.count; p++) {
      doc.switchToPage(wmRange.start + p);
      doc.save();
      doc.fillOpacity(0.15).fillColor('#D32F2F').font('Helvetica-Bold').fontSize(110);
      doc.rotate(-35, { origin: [pageW / 2, pageH / 2] });
      doc.text('REJECTED', 0, pageH / 2 - 55, { width: pageW, align: 'center', lineBreak: false });
      doc.restore();
    }
  }

  doc.end();
}

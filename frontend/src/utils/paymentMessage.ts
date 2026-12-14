/** The "payment done" WhatsApp / SMS wording (outside the translated screens by design). */

export interface PaymentFacts {
  projectName: string;
  paymentCode: string;
  vendorName: string;
  amount: number;
  poNumber: string | null;
  invoiceCode: string | null;
  materials?: string[];
  suppliedOn?: string | null;
  paidOn: string;
  vendorBank?: string | null;
  vendorAccountLast4?: string | null;
  mode: string | null;
  reference: string | null;
}

/** Digits only, with the India code added to a bare 10-digit number (wa.me / sms: want no "+"). */
export function dialNumber(raw: string | null | undefined): string | undefined {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (!digits) return undefined;
  return digits.length === 10 ? `91${digits}` : digits;
}

function fmtDay(v: string | null | undefined): string | null {
  return v ? new Date(v).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : null;
}

/** `forStaff` adds the "don't raise another PO" line, which is not meant for the vendor. */
export function confirmationText(c: PaymentFacts, forStaff: boolean): string {
  const account = c.vendorAccountLast4 ? `${c.vendorBank ? `${c.vendorBank} ` : ''}a/c ending ${c.vendorAccountLast4}` : null;
  const lines = [
    `✅ *Payment done — ${c.projectName}*`,
    ``,
    `${c.projectName} has paid ₹${Number(c.amount).toLocaleString('en-IN')} to ${c.vendorName}${account ? ` (${account})` : ''}`,
    c.materials?.length ? `For: ${c.materials.join(', ')}` : null,
    c.poNumber ? `PO: ${c.poNumber}` : null,
    c.invoiceCode ? `Invoice: ${c.invoiceCode}` : null,
    fmtDay(c.suppliedOn) ? `Supplied on: ${fmtDay(c.suppliedOn)}` : null,
    `Payment done on: ${fmtDay(c.paidOn)}`,
    c.mode ? `Mode: ${c.mode.replace(/_/g, ' ')}` : null,
    c.reference ? `Ref / UTR: ${c.reference}` : null,
    `Payment ref: ${c.paymentCode}`,
    forStaff ? `` : null,
    forStaff ? `This payment is complete. Please do not raise another PO for it.` : null,
  ];
  return lines.filter((l) => l !== null).join('\n');
}

export function smsText(c: PaymentFacts): string {
  return `${c.projectName}: payment of Rs ${Number(c.amount).toLocaleString('en-IN')} has been made to ${c.vendorName}${c.poNumber ? ` for ${c.poNumber}` : ''}${c.reference ? `. Ref ${c.reference}` : ''}. Ref no ${c.paymentCode}.`;
}

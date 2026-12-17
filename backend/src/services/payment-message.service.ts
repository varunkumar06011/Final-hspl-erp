/**
 * The "payment done" message and who should get it.
 *  - vendor: ticked by default. A one-off shop (Amazon...) has no vendor row; whoever paid on its
 *    behalf is told instead (the site-bill payers, else the person who raised the request).
 *  - heads: Project Head, Head of Construction and Avinash for site work; office spending
 *    (electricity, rent...) goes to the Project Head only, so site people never see it.
 */
import { UserRole } from '@hospital-erp/shared';

export interface PaymentMessageFacts {
  projectName: string;
  amount: number;
  vendorName: string;
  vendorBank: string | null;
  vendorAccountLast4: string | null;
  materials: string[];
  poNumber: string | null;
  suppliedOn: Date | string | null;
  paidOn: Date | string;
  mode: string | null;
}

export type RecipientRole = 'LEAD' | 'VENDOR' | 'PAYER' | 'PROJECT_HEAD' | 'HEAD_OF_CONSTRUCTION' | 'SUPERVISOR';
export const STAFF_NOTE = 'This payment is complete. Please do not raise another PO for it.';

export function isStaffRole(role: string): boolean {
  return role !== 'VENDOR' && role !== 'PAYER' && role !== 'OTHER';
}

function day(v: Date | string | null): string | null {
  return v
    ? new Date(v).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })
    : null;
}

/** The message text. `staff` adds the "do not raise another PO" line, which the vendor never gets. */
export function paymentMessageText(f: PaymentMessageFacts, staff: boolean): string {
  const account = f.vendorAccountLast4 ? ` (${f.vendorBank ? `${f.vendorBank} ` : ''}a/c ending ${f.vendorAccountLast4})` : '';
  const lines = [
    `${f.projectName} has paid ₹${Number(f.amount).toLocaleString('en-IN')} to ${f.vendorName}${account}`,
    f.materials.length ? `For: ${f.materials.join(', ')}` : null,
    f.poNumber ? `PO: ${f.poNumber}` : null,
    day(f.suppliedOn) ? `Supplied on: ${day(f.suppliedOn)}` : null,
    `Payment done on: ${day(f.paidOn)}`,
    f.mode ? `Mode: ${f.mode.replace(/_/g, ' ')}` : null,
    staff ? `` : null,
    staff ? STAFF_NOTE : null,
  ];
  return lines.filter((l) => l !== null).join('\n');
}

export const OFFICE_WORDS = /\b(office|electricity|stationery|rent|internet|broadband|water bill|telephone|mobile bill)\b/i;

/** Office spending is told to the Project Head only; everything else is site work. */
export function paymentScope(texts: Array<string | null | undefined>): 'OFFICE' | 'SITE' {
  return OFFICE_WORDS.test(texts.filter(Boolean).join(' | ')) ? 'OFFICE' : 'SITE';
}

export interface StaffUser { name: string; phone: string | null; role: string }

export interface Recipient {
  key: string;
  role: RecipientRole;
  name: string;
  phone: string | null;
  /** Ticked when the window opens (the vendor / the person who paid for the shop). */
  checked: boolean;
}

export function pickRecipients(args: {
  scope: 'OFFICE' | 'SITE';
  vendor: { name: string; phone: string | null } | null;
  payers: Array<{ id: string; name: string; phone: string | null }>;
  staff: StaffUser[];
}): Recipient[] {
  const out: Recipient[] = [];
  if (args.vendor) out.push({ key: 'vendor', role: 'VENDOR', name: args.vendor.name, phone: args.vendor.phone, checked: true });
  else for (const p of args.payers) out.push({ key: `payer:${p.id}`, role: 'PAYER', name: p.name, phone: p.phone, checked: true });
  const roles: string[] = args.scope === 'OFFICE' ? [UserRole.PROJECT_HEAD] : [UserRole.PROJECT_HEAD, UserRole.HEAD_OF_CONSTRUCTION, UserRole.SUPERVISOR];
  for (const u of args.staff) {
    if (roles.includes(u.role)) out.push({ key: `${u.role}:${u.name}`, role: u.role as RecipientRole, name: u.name, phone: u.phone, checked: false });
  }
  return out;
}

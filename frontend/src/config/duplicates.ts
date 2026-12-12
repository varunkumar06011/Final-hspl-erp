/**
 * Duplicate protection on the wire: an Idempotency-Key on every create / pay request, and a hook
 * for the dialog that shows a refused duplicate.
 */
export interface ExistingBill {
  reference: string;
  billNumber: string | null;
  vendorName: string | null;
  billDate: string;
  amount: number;
  status: string | null;
  duplicateStatus: string;
  paymentStatus: string | null;
  paidAmount: number;
  vouchers: string[];
  url: string | null;
}

export interface DuplicateRefusal {
  code: 'DUPLICATE_BILL' | 'SUSPECTED_DUPLICATE_BILL' | 'DUPLICATE_BILL_HELD';
  error: string;
  duplicate?: { reason: string; existing: ExistingBill | null; canReview: boolean };
}

/** Resolves true when the user asks for the suspected bill to be saved for review. */
type Handler = (refusal: DuplicateRefusal) => Promise<boolean>;
let handler: Handler | null = null;
export const setDuplicateHandler = (next: Handler | null) => { handler = next; };
export const duplicateHandler = () => handler;

const GUARDED =
  /^\/(invoices|site-bills|vouchers|payment-sheets)\/?$|^\/site-bills\/generate-po$|^\/payments\/(po-advance|invoice-payment|expense|voucher-payment|link-voucher-multi)$|^\/payments\/[^/]+\/(pay|link-voucher)$/;
/** A repeat of the identical request within this time is treated as the same click. */
const SAME_CLICK_MS = 10_000;
const recent = new Map<string, { key: string; at: number }>();

function signature(url: string, data: unknown): string {
  if (typeof FormData !== 'undefined' && data instanceof FormData) {
    const parts: string[] = [];
    data.forEach((v, k) => parts.push(typeof v === 'string' ? `${k}=${v}` : `${k}=${v.name}:${v.size}:${v.lastModified}`));
    return `${url}|${parts.sort().join('&')}`;
  }
  return `${url}|${typeof data === 'string' ? data : JSON.stringify(data ?? '')}`;
}

export function idempotencyKeyFor(method: string, url: string, data: unknown): string | null {
  if (method.toLowerCase() !== 'post' || !GUARDED.test(url.split('?')[0])) return null;
  const sig = signature(url, data);
  const now = Date.now();
  const last = recent.get(sig);
  const key = last && now - last.at < SAME_CLICK_MS ? last.key : `${now.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  recent.set(sig, { key, at: now });
  if (recent.size > 50) recent.delete(recent.keys().next().value as string);
  return key;
}

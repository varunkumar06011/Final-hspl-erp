/**
 * The duplicate bill rules, with no database access so they can be tested on their own.
 *
 * CONFIRMED (never allowed):
 *   - the identical document file is already on another bill, or
 *   - same vendor (or same GSTIN), same bill number (ignoring case, spacing and punctuation)
 *     and same financial year.
 * SUSPECTED (held until a finance reviewer releases it):
 *   - the numbers differ only in leading zeros / how they are split,
 *   - same number and amount but another financial year (a mistyped date),
 *   - same vendor or shop, same amount, same bill date,
 *   - same vendor, PO and amount where both together exceed the PO,
 *   - the document text is the same although the file is not.
 * Amount or date on its own never confirms a duplicate.
 */

export type BillSourceType = 'VENDOR_INVOICE' | 'SITE_BILL' | 'VOUCHER' | 'REQUEST_RECEIPT' | 'EXPENSE';
export type DuplicateLevel = 'CONFIRMED' | 'SUSPECTED';

export interface BillFacts {
  sourceType: BillSourceType;
  vendorId: string | null;
  gstin: string | null;
  nameKey: string | null;
  numberKey: string | null;
  looseKey: string | null;
  financialYear: string;
  billDate: Date;
  amount: number;
  poId: string | null;
  fileHashes: string[];
  textHashes: string[];
}

const tokens = (value: string | null | undefined): string[] => String(value ?? '').toUpperCase().match(/\p{L}+|\p{N}+/gu) ?? [];

/** "inv-001", "INV 001 " and "Inv/001" are one number; "1/23" and "12/3" stay different. */
export function numberKey(value: string | null | undefined): string | null {
  const t = tokens(value);
  return t.length ? t.join('-') : null;
}

/** Looser form, for suspicion only: also ignores leading zeros and where the number is split. */
export function looseKey(value: string | null | undefined): string | null {
  const t = tokens(value).map((x) => x.replace(/^0+(?=\p{N})/u, ''));
  return t.length ? t.join('') : null;
}

export function nameKey(value: string | null | undefined): string | null {
  return tokens(value).join('') || null;
}

export function gstinKey(value: string | null | undefined): string | null {
  const v = String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return v.length === 15 ? v : null;
}

const IST_MS = 5.5 * 60 * 60 * 1000;

/** Calendar day of a bill in India. */
export const billDay = (date: Date): string => new Date(date.getTime() + IST_MS).toISOString().slice(0, 10);

/** Indian financial year, April to March: "2026-27". */
export function financialYear(date: Date): string {
  const [y, m] = billDay(date).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** The database-unique identity of a bill, or null when it has no usable number. */
export function identityKey(f: Pick<BillFacts, 'vendorId' | 'gstin' | 'nameKey' | 'numberKey' | 'financialYear'>): string | null {
  if (!f.numberKey) return null;
  const party = f.gstin ? `G:${f.gstin}` : f.vendorId ? `V:${f.vendorId}` : f.nameKey ? `N:${f.nameKey}` : null;
  return party ? `${party}|${f.financialYear}|${f.numberKey}` : null;
}

const paise = (n: number) => Math.round(n * 100);
const overlap = (a: string[], b: string[]) => a.some((x) => b.includes(x));

export const REASONS = {
  SAME_FILE: 'The same document file is already on that bill',
  SAME_NUMBER: 'Same vendor, bill number and financial year',
  SIMILAR_NUMBER: 'Same vendor and a bill number that differs only in zeros or spacing',
  SAME_NUMBER_OTHER_YEAR: 'Same vendor, bill number and amount, dated in another financial year',
  SAME_AMOUNT_DATE: 'Same vendor, amount and bill date',
  PO_ALREADY_BILLED: 'Same purchase order and amount, and together they exceed the order',
  SAME_DOCUMENT_TEXT: 'The text of the uploaded document is the same',
} as const;
export type ReasonCode = keyof typeof REASONS;

export function compareBills(a: BillFacts, b: BillFacts, poTotal?: number | null): { level: DuplicateLevel; codes: ReasonCode[] } | null {
  const sameVendor = (!!a.vendorId && a.vendorId === b.vendorId) || (!!a.gstin && a.gstin === b.gstin);
  const sameName = !!a.nameKey && a.nameKey === b.nameKey;
  // Names identify a party only when one side has no vendor record (a site bill's shop).
  const sameParty = sameVendor || (sameName && (!a.vendorId || !b.vendorId));
  const sameAmount = paise(a.amount) === paise(b.amount);

  const confirmed: ReasonCode[] = [];
  const suspected: ReasonCode[] = [];
  if (overlap(a.fileHashes, b.fileHashes)) confirmed.push('SAME_FILE');
  if (sameParty && a.numberKey && a.numberKey === b.numberKey) {
    if (a.financialYear === b.financialYear) confirmed.push('SAME_NUMBER');
    else if (sameAmount) suspected.push('SAME_NUMBER_OTHER_YEAR');
  } else if (sameParty && a.looseKey && a.looseKey === b.looseKey && a.financialYear === b.financialYear) {
    suspected.push('SIMILAR_NUMBER');
  }
  // A request's receipt carries an estimate, so only its document is compared.
  if (sameAmount && a.amount > 0 && a.sourceType !== 'REQUEST_RECEIPT' && b.sourceType !== 'REQUEST_RECEIPT') {
    if ((sameVendor || sameName) && billDay(a.billDate) === billDay(b.billDate)) suspected.push('SAME_AMOUNT_DATE');
    else if (sameVendor && a.poId && a.poId === b.poId && poTotal != null && 2 * paise(a.amount) > paise(poTotal) + 1) {
      suspected.push('PO_ALREADY_BILLED');
    }
  }
  if (overlap(a.textHashes, b.textHashes)) suspected.push('SAME_DOCUMENT_TEXT');

  if (confirmed.length) return { level: 'CONFIRMED', codes: [...confirmed, ...suspected] };
  if (suspected.length) return { level: 'SUSPECTED', codes: suspected };
  return null;
}

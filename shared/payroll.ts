// Payroll: who may see it, and what each person has been paid in a month.
// Pure rules; the data is read in backend/src/services/payroll.service.ts.
//
// Salary is fixed (Staff.baseSalary; attendance plays no part). Money reaches a
// person through the normal chain: a request against the Non-vendor that carries
// their name -> approval -> PO -> approval -> payment. A request whose line says
// "salary" (and not "advance") is salary; every other one is an advance. The
// month is the one the request was raised in (India time).

import { SUPER_ADMIN_GRANT, UserRole, isAdminRole } from './enums.js';

/** Audit-log record type that holds advances typed into Payroll (given outside a PO). */
export const PAYROLL_ADVANCE_ENTITY = 'PAYROLL_ADVANCE';

/** Audit-log record type that marks a request as not counted in Payroll (latest row wins). */
export const PAYROLL_SKIP_ENTITY = 'PAYROLL_SKIP';

/** Payroll exists only in the hospital project. */
export const PAYROLL_PROJECT_CODE = 'VGH';

/** Admins, super admins and the Accountant. */
export function canViewPayroll(role: string, extraPermissions?: readonly string[] | null): boolean {
  return isAdminRole(role) || role === UserRole.ACCOUNTANT || !!extraPermissions?.includes(SUPER_ADMIN_GRANT);
}

/** Matches a person with their Non-vendor: same words, ignoring case, dots and spacing. */
export function payrollNameKey(name: string): string {
  return name.toLowerCase().replace(/[\s.]+/g, ' ').trim();
}

export type PayrollKind = 'ADVANCE' | 'SALARY';

export function payrollKind(lineNames: readonly string[]): PayrollKind | null {
  const text = lineNames.join(' ').toLowerCase();
  if (/advance|అడ్వాన్స్/.test(text)) return 'ADVANCE';
  // Anything else raised in the person's name (a purchase, a reimbursement) is not payroll.
  return /salary|జీతం/.test(text) ? 'SALARY' : null;
}

export interface PayrollEntry {
  kind: PayrollKind;
  /** The PO's payable, or the request's amount while it has no PO yet. */
  amount: number;
  paid: number;
}

export type PayrollStatus = 'IN_PROCESS' | 'PAID' | '';

export interface PayrollSums {
  advancePaid: number;
  salaryPaid: number;
  inProcess: number;
  balance: number;
  /** How far paid + in process goes above the salary. */
  over: number;
  status: PayrollStatus;
}

const paise = (n: number) => Math.round(n * 100);
/** Differences up to ₹1 are rounding, as in payment matching. */
const TOLERANCE = 100;

export function payrollSums(salary: number, entries: readonly PayrollEntry[]): PayrollSums {
  let advance = 0;
  let paidSalary = 0;
  let pending = 0;
  for (const e of entries) {
    const paid = paise(e.paid);
    if (e.kind === 'SALARY') paidSalary += paid;
    else advance += paid;
    const left = paise(e.amount) - paid;
    if (left > TOLERANCE) pending += left;
  }
  const total = paise(salary);
  const balance = Math.max(0, total - advance - paidSalary);
  const over = advance + paidSalary + pending - total;
  return {
    advancePaid: advance / 100,
    salaryPaid: paidSalary / 100,
    inProcess: pending / 100,
    balance: balance / 100,
    over: over > TOLERANCE ? over / 100 : 0,
    status: pending > 0 ? 'IN_PROCESS' : total > 0 && balance <= TOLERANCE ? 'PAID' : '',
  };
}

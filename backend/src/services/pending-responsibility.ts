import {
  Permission,
  QUOTATION_FINALIZER_ROLES,
  UserRole,
  hasPermission,
  isAdminRole,
  isWorkflowOpenToRole,
  type ModuleAccessMap,
} from '@hospital-erp/shared';
import type { PendingModule } from './universal-pending.service';

// Who has to act on a pending record. Pure rules, no database: they mirror the approval rules
// themselves (same step order and role checks), and are used by the All Pending table.

export interface Candidate {
  id: string;
  name: string;
  role: string;
  extraPermissions: string[];
  moduleAccess: ModuleAccessMap | null;
}

interface Step { approverRole: string; approverUserId: string | null; status: string }
export interface Workflow { approvalPolicy: string | null; steps: Step[] }

export const MODULE_SWITCH: Partial<Record<PendingModule, string>> = {
  MPR: 'mpr', SITE_BILL: 'siteBills', QUOTATION: 'quotations', PO: 'purchaseOrders', INVOICE: 'invoices',
  PAYMENT: 'payments', VOUCHER: 'vouchers', BUDGET_REVISION: 'budgetHeads',
};

export const own = (u: Candidate) => u.extraPermissions.filter((p) => p !== '*');

/** People holding a step that is open for them now. */
export function approversOf(wf: Workflow | null): (users: Candidate[]) => Candidate[] {
  return (users) => {
    if (!wf) return [];
    const decided = new Set(wf.steps.filter((s) => s.approverUserId && s.status !== 'PENDING').map((s) => s.approverUserId));
    const out = new Map<string, Candidate>();
    for (const step of wf.steps.filter((s) => s.status === 'PENDING')) {
      // An admin step stays hidden until a head has approved (HEAD_THEN_ADMIN).
      if (!isWorkflowOpenToRole(wf, step.approverRole, [])) continue;
      for (const u of users) {
        const holds = step.approverUserId ? u.id === step.approverUserId : u.role === step.approverRole;
        if (holds && !decided.has(u.id)) out.set(u.id, u);
      }
    }
    return [...out.values()];
  };
}

export const finalizers = (users: Candidate[]) =>
  users.filter((u) => (QUOTATION_FINALIZER_ROLES as readonly string[]).includes(u.role));
export const adminFinance = (users: Candidate[]) =>
  users.filter((u) => isAdminRole(u.role) && hasPermission(u.role, Permission.VIEW_FINANCIALS, own(u)));
export const accountants = (users: Candidate[]) =>
  users.filter((u) => u.role === UserRole.ACCOUNTANT || own(u).includes(Permission.CREATE_PAYMENT));
/** Fallback for a payment request without a workflow: holders of a payment approval step. */
export const paymentApprovers = (users: Candidate[]) =>
  users.filter(
    (u) =>
      hasPermission(u.role, Permission.APPROVE_PAYMENT_STEP_1, own(u)) ||
      hasPermission(u.role, Permission.APPROVE_PAYMENT_STEP_2, own(u)),
  );

export const hasOpenStep = (wf: Workflow | null) => !!wf && wf.steps.some((s) => s.status === 'PENDING');

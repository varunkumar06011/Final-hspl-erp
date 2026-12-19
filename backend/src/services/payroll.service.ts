// Reads one month of payroll. Read-only: requests, POs and payments are made
// and approved through their own modules.
import {
  AuditAction, MPRStatus, PAYROLL_ADVANCE_ENTITY, PAYROLL_SKIP_ENTITY, POStatus, PaymentStatus, VendorType,
  payrollKind, payrollNameKey, payrollSums,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { allocationsAsPayments } from './voucher-settlement.service';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DEAD_PO: string[] = [POStatus.REJECTED, POStatus.CANCELLED, POStatus.DELETED];

/** "2026-12" -> that month in India time, as UTC instants [from, to). */
export function monthRange(month: string): { from: Date; to: Date } {
  const [y, m] = month.split('-').map(Number);
  return {
    from: new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS),
    to: new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS),
  };
}

export interface ManualAdvance {
  id: string;
  staffId: string;
  amount: number;
  date: Date;
  note: string;
}

/**
 * Advances typed into Payroll. They live in the append-only audit log (there is no
 * table for them): a CREATE row is the advance, a DELETE row cancels it.
 */
export async function manualAdvances(projectId: string, month: string, staffIds: string[]): Promise<ManualAdvance[]> {
  if (staffIds.length === 0) return [];
  const logs = await prisma.auditLog.findMany({
    where: { projectId, entityType: PAYROLL_ADVANCE_ENTITY, entityId: { in: staffIds } },
    orderBy: { timestamp: 'asc' },
  });
  const cancelled = new Set(
    logs.filter((l) => l.action === AuditAction.DELETE).map((l) => (l.oldValue as { advanceId?: string } | null)?.advanceId),
  );
  return logs.flatMap((l) => {
    const v = l.newValue as { month?: string; amount?: number; note?: string } | null;
    if (l.action !== AuditAction.CREATE || cancelled.has(l.id) || v?.month !== month) return [];
    return [{ id: l.id, staffId: l.entityId, amount: Number(v.amount), date: l.timestamp, note: v.note ?? '' }];
  });
}

/** Requests switched off in Payroll; the request, PO and payment themselves stay as they are. */
export async function skippedRequests(projectId: string, requestIds: string[]): Promise<Set<string>> {
  if (requestIds.length === 0) return new Set();
  const logs = await prisma.auditLog.findMany({
    where: { projectId, entityType: PAYROLL_SKIP_ENTITY, entityId: { in: requestIds } },
    orderBy: { timestamp: 'asc' },
  });
  const latest = new Map(logs.map((l) => [l.entityId, (l.newValue as { skipped?: boolean } | null)?.skipped === true]));
  return new Set([...latest].filter(([, skipped]) => skipped).map(([id]) => id));
}

export async function getPayroll(projectId: string, month: string) {
  const { from, to } = monthRange(month);
  const [staff, payees] = await Promise.all([
    prisma.staff.findMany({
      where: { projectId, deletedAt: null, active: true, baseSalary: { gt: 0 } },
      orderBy: { name: 'asc' },
    }),
    prisma.vendor.findMany({
      where: { projectId, deletedAt: null, vendorType: VendorType.NON_VENDOR },
      select: { id: true, name: true },
    }),
  ]);

  const names = new Set(staff.map((s) => payrollNameKey(s.name)));
  const mine = payees.filter((v) => names.has(payrollNameKey(v.name)));

  const requests = mine.length
    ? await prisma.materialPurchaseRequest.findMany({
        where: {
          projectId,
          deletedAt: null,
          isSiteBill: false,
          vendorId: { in: mine.map((v) => v.id) },
          status: { notIn: [MPRStatus.DRAFT, MPRStatus.REJECTED, MPRStatus.CANCELLED] },
          createdAt: { gte: from, lt: to },
        },
        select: {
          id: true,
          mprNumber: true,
          vendorId: true,
          createdAt: true,
          estimatedSubtotal: true,
          items: { select: { materialName: true } },
          purchaseOrders: {
            where: { deletedAt: null },
            select: { id: true, poNumber: true, status: true, grandTotal: true, netPayable: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      })
    : [];

  const poIds = requests.flatMap((r) => r.purchaseOrders.map((p) => p.id));
  const invoices = poIds.length
    ? await prisma.vendorInvoice.findMany({
        where: { projectId, deletedAt: null, poId: { in: poIds } },
        select: { id: true, poId: true },
      })
    : [];
  const invoicePo = new Map(invoices.map((i) => [i.id, i.poId]));
  const payments = poIds.length
    ? await prisma.paymentRequest.findMany({
        where: {
          projectId,
          deletedAt: null,
          OR: [{ poId: { in: poIds } }, { invoiceId: { in: invoices.map((i) => i.id) } }],
        },
        select: { poId: true, invoiceId: true, amount: true, status: true },
      })
    : [];
  const viaVouchers = poIds.length
    ? await allocationsAsPayments(projectId, { poIds, invoiceIds: invoices.map((i) => i.id) })
    : [];

  const paidByPo = new Map<string, number>();
  for (const p of [...payments, ...viaVouchers]) {
    if (p.status !== PaymentStatus.PAID) continue;
    const poId = p.poId ?? (p.invoiceId ? invoicePo.get(p.invoiceId) : null);
    if (poId) paidByPo.set(poId, (paidByPo.get(poId) ?? 0) + Number(p.amount));
  }

  const entries = requests.flatMap((r) => {
    const live = r.purchaseOrders.filter((p) => !DEAD_PO.includes(p.status));
    // Its only PO was rejected or cancelled: nothing is on the way any more.
    if (r.purchaseOrders.length > 0 && live.length === 0) return [];
    const amount = live.length
      ? live.reduce((s, p) => s + (Number(p.netPayable ?? 0) || Number(p.grandTotal)), 0)
      : Number(r.estimatedSubtotal);
    const kind = payrollKind(r.items.map((i) => i.materialName));
    if (!kind) return [];
    return [
      {
        vendorId: r.vendorId as string,
        requestId: r.id,
        number: live[0]?.poNumber ?? r.mprNumber,
        date: r.createdAt,
        kind,
        amount,
        paid: live.reduce((s, p) => s + (paidByPo.get(p.id) ?? 0), 0),
      },
    ];
  });

  const skipped = await skippedRequests(projectId, entries.map((e) => e.requestId));
  const manual = await manualAdvances(projectId, month, staff.map((s) => s.id));

  const rows = staff.map((s) => {
    const key = payrollNameKey(s.name);
    const ids = mine.filter((v) => payrollNameKey(v.name) === key).map((v) => v.id);
    const own = entries.filter((e) => ids.includes(e.vendorId));
    const typed = manual
      .filter((m) => m.staffId === s.id)
      .map((m) => ({ requestId: m.id, number: m.note, date: m.date, kind: 'ADVANCE' as const, amount: m.amount, paid: m.amount, manual: true, skipped: false }));
    const salary = Number(s.baseSalary);
    return {
      id: s.id,
      name: s.name,
      role: s.role,
      salary,
      hasPayee: ids.length > 0,
      payeeId: ids[0] ?? null,
      ...payrollSums(salary, [...own.filter((e) => !skipped.has(e.requestId)), ...typed]),
      entries: [
        ...own.map(({ vendorId: _vendorId, ...e }) => ({ ...e, manual: false, skipped: skipped.has(e.requestId) })),
        ...typed,
      ],
    };
  });

  return { month, data: rows };
}

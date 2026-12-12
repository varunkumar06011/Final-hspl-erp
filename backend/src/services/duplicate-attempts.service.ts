/** Records every refused or held duplicate, tells finance, and describes the matching bill. */
import type { BillIdentity } from '@prisma/client';
import { Permission, canReviewDuplicateBills, hasPermission } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { notifyUsers } from './push.service';
import type { BillDuplicateError } from './bill-registry.service';

/** Attempts by one person within a week at which an administrator is asked to look. */
export const REPEAT_ATTEMPTS = 3;

type Viewer = { id: string; role: string; directPermissions?: string[] | null; extraPermissions?: string[] | null; name?: string | null };
const grantsOf = (u: Viewer) => u.directPermissions ?? u.extraPermissions ?? [];

export async function notifyFinance(projectId: string, excludeUserId: string | null, title: string, body: string): Promise<void> {
  try {
    const users = await prisma.user.findMany({
      where: { isActive: true, OR: [{ role: 'ACCOUNTS_HEAD' }, { role: { startsWith: 'ADMIN' } }], ...(excludeUserId ? { id: { not: excludeUserId } } : {}) },
      select: { id: true },
    });
    if (!users.length) return;
    const ids = users.map((u) => u.id);
    await prisma.appNotification.createMany({
      data: ids.map((userId) => ({ userId, projectId, type: 'DUPLICATE_FLAG', title, body, url: '/duplicate-bills', entityType: 'DUPLICATE_FLAG' })),
    });
    await notifyUsers(ids, { entityType: 'DUPLICATE_FLAG', entityId: '', title, body, url: '/duplicate-bills' }, 'entity_created');
  } catch (err) {
    console.error('[Duplicates] finance notification failed:', err);
  }
}

export async function recordAttempt(
  user: Viewer,
  args: { projectId: string; module: string; action: string; vendorName?: string | null; billReference?: string | null; amount?: number | null; matchReference?: string | null; reason: string },
): Promise<void> {
  try {
    await prisma.duplicateAttempt.create({ data: { ...args, userId: user.id } });
    const who = user.name ?? 'Someone';
    const what = `${args.billReference ?? 'a bill'}${args.vendorName ? ` from ${args.vendorName}` : ''}`;
    if (args.action === 'BLOCKED_CONFIRMED' || args.action === 'BLOCKED_PAYMENT') {
      await notifyFinance(args.projectId, user.id, 'Duplicate bill blocked', `${who} tried ${what} in ${args.module}. ${args.reason}.`);
    } else if (args.action === 'HELD_FOR_REVIEW') {
      await notifyFinance(args.projectId, user.id, 'Bill waiting for duplicate review', `${who} saved ${what}; it matches ${args.matchReference}.`);
    }
    const week = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const count = await prisma.duplicateAttempt.count({
      where: { projectId: args.projectId, userId: user.id, createdAt: { gte: week }, action: { not: 'HELD_FOR_REVIEW' } },
    });
    if (count === REPEAT_ATTEMPTS) {
      await notifyFinance(args.projectId, user.id, 'Repeated duplicate attempts', `${who} has had ${count} duplicate bill attempts refused in 7 days. Please review; this may be a simple mistake.`);
    }
  } catch (err) {
    console.error('[Duplicates] could not record attempt:', err);
  }
}

const URLS: Record<string, (id: string) => string> = {
  VENDOR_INVOICE: (id) => `/invoices?id=${id}`,
  SITE_BILL: () => `/site-bills`,
  REQUEST_RECEIPT: (id) => `/material-purchase-requests?id=${id}`,
  VOUCHER: (id) => `/vouchers?id=${id}`,
  EXPENSE: (id) => `/payments?id=${id}`,
};

const VIEW: Record<string, Permission> = {
  VENDOR_INVOICE: Permission.VIEW_FINANCIALS,
  SITE_BILL: Permission.VIEW_MPR,
  REQUEST_RECEIPT: Permission.VIEW_MPR,
  VOUCHER: Permission.VIEW_FINANCIALS,
  EXPENSE: Permission.VIEW_FINANCIALS,
};

/** What the warning shows about the other bill. The link is given only to people who may open it. */
export async function describeBill(row: BillIdentity, viewer: Viewer) {
  let status: string | null = null;
  let paymentStatus: string | null = null;
  let paid = 0;
  let vouchers: string[] = [];
  if (row.sourceType === 'VENDOR_INVOICE') {
    const inv = await prisma.vendorInvoice.findUnique({
      where: { id: row.sourceId },
      select: {
        verificationStatus: true,
        paymentStatus: true,
        advancePaid: true,
        paymentRequests: { where: { deletedAt: null, status: 'PAID' }, select: { amount: true, paymentCode: true } },
      },
    });
    status = inv?.verificationStatus ?? null;
    paymentStatus = inv?.paymentStatus ?? null;
    paid = Number(inv?.advancePaid ?? 0) + (inv?.paymentRequests.reduce((s, p) => s + Number(p.amount), 0) ?? 0);
    const [jvs, allocated] = await Promise.all([
      prisma.journalVoucher.findMany({ where: { sourceInvoiceId: row.sourceId, status: 'POSTED', deletedAt: null }, select: { jvNumber: true } }),
      prisma.paymentAllocation.aggregate({ where: { invoiceId: row.sourceId, paymentRequest: { status: 'PAID', deletedAt: null } }, _sum: { amount: true } }),
    ]);
    vouchers = jvs.map((j) => j.jvNumber);
    paid += Number(allocated._sum.amount ?? 0);
  } else if (row.sourceType === 'VOUCHER') {
    const jv = await prisma.journalVoucher.findUnique({
      where: { id: row.sourceId },
      select: {
        jvNumber: true,
        status: true,
        paymentAllocations: { where: { paymentRequest: { status: 'PAID', deletedAt: null } }, select: { amount: true } },
      },
    });
    status = jv?.status ?? null;
    vouchers = jv ? [jv.jvNumber] : [];
    paid = jv?.paymentAllocations.reduce((s, a) => s + Number(a.amount), 0) ?? 0;
    paymentStatus = paid <= 0 ? 'PENDING' : paid + 0.01 >= Number(row.amount) ? 'PAID' : 'PARTIALLY_PAID';
  } else if (row.sourceType === 'EXPENSE') {
    const pr = await prisma.paymentRequest.findUnique({ where: { id: row.sourceId }, select: { status: true } });
    status = pr?.status ?? null;
    paymentStatus = status === 'PAID' ? 'PAID' : 'PENDING';
    paid = status === 'PAID' ? Number(row.amount) : 0;
  } else {
    const mpr = await prisma.materialPurchaseRequest.findUnique({ where: { id: row.sourceId }, select: { status: true, voucherNumber: true, sitePoId: true } });
    status = mpr?.status ?? null;
    vouchers = mpr?.voucherNumber ? [mpr.voucherNumber] : [];
    if (mpr?.sitePoId) {
      const sum = await prisma.paymentRequest.aggregate({ where: { poId: mpr.sitePoId, status: 'PAID', deletedAt: null }, _sum: { amount: true } });
      paid = Math.min(Number(row.amount), Number(sum._sum.amount ?? 0));
      paymentStatus = paid <= 0 ? 'PENDING' : paid + 0.01 >= Number(row.amount) ? 'PAID' : 'PARTIALLY_PAID';
    }
  }
  const mayOpen = hasPermission(viewer.role, VIEW[row.sourceType], grantsOf(viewer));
  return {
    identityId: row.id,
    sourceType: row.sourceType,
    reference: row.reference,
    billNumber: row.billNumber,
    vendorName: row.vendorName,
    billDate: row.billDate,
    amount: Number(row.amount),
    status,
    duplicateStatus: row.status,
    paymentStatus,
    paidAmount: Math.round(paid * 100) / 100,
    vouchers,
    url: mayOpen ? URLS[row.sourceType](row.sourceId) : null,
  };
}

const MODULES: Array<[RegExp, string]> = [
  [/\/invoices/, 'Invoices'],
  [/\/site-bills/, 'Site bills'],
  [/\/vouchers/, 'Vouchers'],
  [/\/payment-sheets/, 'Payment sheets'],
  [/\/payments/, 'Payments'],
  [/\/material-purchase-requests/, 'Material requests'],
  [/\/purchase-orders/, 'Purchase orders'],
];

/** The 409 answer for a duplicate; also writes the attempt. */
export async function duplicateResponse(err: BillDuplicateError, viewer: Viewer, path: string) {
  const existing = err.match ? await describeBill(err.match, viewer).catch(() => null) : null;
  const module = MODULES.find(([re]) => re.test(path))?.[1] ?? 'Other';
  const paying = module === 'Payments' || module === 'Payment sheets';
  await recordAttempt(viewer, {
    projectId: err.bill.projectId,
    module,
    action:
      err.code === 'SUSPECTED_DUPLICATE_BILL' ? 'BLOCKED_SUSPECTED' : paying ? 'BLOCKED_PAYMENT' : err.code === 'DUPLICATE_BILL' ? 'BLOCKED_CONFIRMED' : 'BLOCKED_PROCESSING',
    vendorName: err.bill.vendorName,
    billReference: err.bill.billNumber || err.bill.reference,
    amount: err.bill.amount,
    matchReference: err.match?.reference,
    reason: err.reason,
  });
  return {
    error: err.message,
    code: err.code,
    duplicate: { reason: err.reason, existing, canReview: canReviewDuplicateBills(viewer.role, grantsOf(viewer)) },
  };
}

/** Loads what the "payment done" message needs, and sends it by itself where that is switched on. */
import { PaymentStatus, UserRole } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { paymentScope, pickRecipients, type PaymentMessageFacts } from './payment-message.service';
import { sendPaymentDone, waNumber, whatsappConfigured } from './whatsapp-send.service';

/** Whoever paid out of pocket for a shop that is not a vendor: the site-bill payers, else who raised the request. */
async function payerIds(
  po: { id: string; createdBy: string; isSiteBillBatch: boolean } | null,
  mpr: { createdBy: string; requestRaisedById: string | null } | null
): Promise<string[]> {
  if (po?.isSiteBillBatch) {
    const bills = await prisma.materialPurchaseRequest.findMany({
      where: { sitePoId: po.id, deletedAt: null },
      select: { createdBy: true, requestRaisedById: true },
    });
    return [...new Set(bills.map((b) => b.requestRaisedById ?? b.createdBy))];
  }
  const one = mpr?.requestRaisedById ?? mpr?.createdBy ?? po?.createdBy;
  return one ? [one] : [];
}

// Everything the "payment done" message needs: the vendor's number for the
// WhatsApp/SMS buttons and the Head of Construction's number (confirmations go
// to him as well). Works for an APPROVED request (money sent, voucher still to
// be recorded) and for a PAID one.
export async function loadConfirmation(projectId: string, id: string) {
  const pr = await prisma.paymentRequest.findFirst({
    where: { id, projectId, deletedAt: null },
    include: {
      project: { select: { name: true } },
      vendor: {
        select: {
          name: true, vendorCode: true, vendorType: true, phone: true, contactPersonPhone: true, bankName: true, bankAccountNumber: true,
          accountHolderName: true, ifscCode: true,
          bankAccounts: { where: { isPrimary: true, deletedAt: null }, select: { updatedAt: true } },
        },
      },
      invoice: { select: { invoiceCode: true, date: true, purchaseOrder: { select: { id: true, poNumber: true, date: true, mprId: true, createdBy: true, isSiteBillBatch: true, notes: true, budgetHead: { select: { particulars: true } }, items: { select: { recordedName: true, recordedSpecification: true, materialName: true, specification: true } } } } } },
      purchaseOrder: { select: { id: true, poNumber: true, date: true, mprId: true, createdBy: true, isSiteBillBatch: true, notes: true, budgetHead: { select: { particulars: true } }, items: { select: { recordedName: true, recordedSpecification: true, materialName: true, specification: true } } } },
      payments: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: {
          bankAccount: { select: { accountName: true } },
          cashAccount: { select: { name: true } },
          journalVoucher: { select: { jvNumber: true } },
        },
      },
    },
  });
  if (!pr) return null;
  if (pr.status !== PaymentStatus.APPROVED && pr.status !== PaymentStatus.PAID) return { pr, error: 'A payment confirmation is available once the request is approved' };
  const p = pr.payments[0];
  const po = pr.purchaseOrder ?? pr.invoice?.purchaseOrder ?? null;
  const materials = [...new Set((po?.items ?? []).map((i) => (i.specification ? `${i.materialName} - ${i.specification}` : i.materialName)))];
  // The account the money went to: the one chosen on the request, else the vendor's primary account.
  const payeeMpr = po?.mprId
    ? await prisma.materialPurchaseRequest.findUnique({ where: { id: po.mprId }, select: { createdBy: true, requestRaisedById: true, description: true, paymentBankAccount: { select: { bankName: true, accountNumber: true, accountHolderName: true, ifscCode: true, updatedAt: true } } } })
    : null;
  // The frozen details win. Without them (older payments) the account on file is shown only if it
  // has not changed since the money was sent.
  const frozen = (p?.payeeSnapshot ?? pr.payeeSnapshot) as
    | { bankName: string | null; accountNumber: string; accountHolderName?: string | null; ifscCode?: string | null }
    | null
    | undefined;
  const live = payeeMpr?.paymentBankAccount ?? (pr.vendor
    ? { bankName: pr.vendor.bankName, accountNumber: pr.vendor.bankAccountNumber, accountHolderName: pr.vendor.accountHolderName, ifscCode: pr.vendor.ifscCode, updatedAt: pr.vendor.bankAccounts?.[0]?.updatedAt }
    : null);
  const changedSince = !!p && !!live?.updatedAt && live.updatedAt > p.createdAt;
  const payee = frozen ?? (live && !changedSince ? live : { bankName: null, accountNumber: null, accountHolderName: null, ifscCode: null });
  const account = payee.accountNumber ? String(payee.accountNumber).replace(/\s/g, '') : null;
  return {
    pr,
    data: {
      projectName: pr.project.name,
      paymentCode: pr.paymentCode,
      vendorName: pr.vendor?.name ?? pr.description ?? 'Payee',
      vendorCode: pr.vendor?.vendorCode ?? null,
      amount: Number(pr.amount),
      type: pr.type,
      poNumber: pr.purchaseOrder?.poNumber ?? null,
      invoiceCode: pr.invoice?.invoiceCode ?? null,
      description: pr.description ?? null,
      materials,
      suppliedOn: pr.invoice?.date ?? po?.date ?? null,
      vendorBank: payee.bankName ?? null,
      vendorAccountLast4: account && account.length >= 4 ? account.slice(-4) : null,
      vendorAccountHolder: payee.accountHolderName ?? null,
      vendorIfsc: payee.ifscCode ?? null,
      vendorPhone: pr.vendor?.phone?.trim() || pr.vendor?.contactPersonPhone?.trim() || null,
      isOneOffShop: pr.vendor?.vendorType === 'NON_VENDOR' || !pr.vendor || !!po?.isSiteBillBatch,
      scope: paymentScope([po?.budgetHead?.particulars, po?.notes, payeeMpr?.description, pr.description, ...materials]),
      payerIds: await payerIds(po, payeeMpr),
      mode: p?.mode ?? pr.paymentMode ?? null,
      reference: p?.reference ?? pr.chequeNumber ?? null,
      account: p?.bankAccount?.accountName ?? p?.cashAccount?.name ?? null,
      voucherNumber: p?.journalVoucher?.jvNumber ?? null,
      paidOn: p?.date ?? new Date(),
    },
  };
}

export type ConfirmationData = NonNullable<Awaited<ReturnType<typeof loadConfirmation>>> extends infer L ? (L extends { data: infer D } ? D : never) : never;

export function messageFacts(d: ConfirmationData): PaymentMessageFacts {
  return {
    projectName: d.projectName, amount: d.amount, vendorName: d.vendorName, vendorBank: d.vendorBank,
    vendorAccountLast4: d.vendorAccountLast4, materials: d.materials, poNumber: d.poNumber,
    suppliedOn: d.suppliedOn, paidOn: d.paidOn, mode: d.mode,
  };
}

export async function confirmationRecipients(d: ConfirmationData) {
  const [staff, payers] = await Promise.all([
    prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          { role: { in: [UserRole.PROJECT_HEAD, UserRole.HEAD_OF_CONSTRUCTION] } },
          { role: UserRole.SUPERVISOR, name: { contains: 'avinash', mode: 'insensitive' } },
        ],
      },
      select: { name: true, phone: true, role: true },
      orderBy: { createdAt: 'asc' },
    }),
    d.isOneOffShop && d.payerIds.length
      ? prisma.user.findMany({ where: { id: { in: d.payerIds } }, select: { id: true, name: true, phone: true } })
      : Promise.resolve([]),
  ]);
  const everyone = autoRecipients().map((r) => ({
    key: `auto:${waNumber(r.phone)}`, role: 'LEAD' as const, name: r.name, phone: r.phone, checked: true,
  }));
  return [...everyone, ...pickRecipients({
    scope: d.scope,
    vendor: d.isOneOffShop ? null : { name: d.vendorName, phone: d.vendorPhone },
    payers,
    staff: staff.map((u) => ({ name: u.name, phone: u.phone, role: u.role as string })),
  })];
}


/**
 * People who hear about EVERY payment, by themselves: PAYMENT_DONE_AUTO_RECIPIENTS="Kaushal:7989745925,Other:9000000000" (default: Kaushal; set it empty to turn off).
 * They get the staff wording. Needs automatic WhatsApp sending to be switched on; never throws.
 */
export function autoRecipients(): Array<{ name: string; phone: string }> {
  return (process.env.PAYMENT_DONE_AUTO_RECIPIENTS ?? 'Kaushal:7989745925')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.indexOf(':');
      return { name: i > 0 ? x.slice(0, i).trim() : 'Team', phone: (i > 0 ? x.slice(i + 1) : x).trim() };
    })
    .filter((r) => waNumber(r.phone));
}

export async function autoSendPaymentDone(projectId: string, paymentRequestIds: string[]): Promise<void> {
  try {
    const list = autoRecipients();
    if (!whatsappConfigured() || !list.length) return;
    for (const id of paymentRequestIds) {
      const loaded = await loadConfirmation(projectId, id);
      if (!loaded || 'error' in loaded || loaded.pr.status !== PaymentStatus.PAID) continue;
      const facts = messageFacts(loaded.data);
      for (const r of list) {
        await sendPaymentDone(r.phone, facts, true).catch((err) => console.error('[Payments] auto WhatsApp to', r.name, 'failed:', err instanceof Error ? err.message : err));
      }
    }
  } catch (err) {
    console.error('[Payments] auto WhatsApp failed:', err);
  }
}

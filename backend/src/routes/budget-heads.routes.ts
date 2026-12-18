import { Router, Response, NextFunction } from 'express';
import { Permission, AuditAction, JournalAccountType, JVType } from '@hospital-erp/shared';
import { Prisma } from '@prisma/client';
import {
  createBudgetHeadSchema,
  updateBudgetHeadSchema,
  listBudgetHeadsSchema,
  importBudgetSchema,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { createCrudRouter } from '../utils/crudFactory';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware, rbacFinanceManager } from '../middleware/rbac';
import { EXCLUDE_PART_POS } from '../services/part-po.service';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';

// ── Base CRUD via factory ──
const crudRouter = createCrudRouter({
  entityType: 'BUDGET_HEAD',
  model: 'budgetHead',
  createPermission: Permission.MANAGE_FINANCE,
  createGuard: rbacFinanceManager,
  viewPermission: Permission.VIEW_FINANCIALS,
  createSchema: createBudgetHeadSchema,
  updateSchema: updateBudgetHeadSchema,
  listSchema: listBudgetHeadsSchema,
  searchFields: ['particulars'],
  defaultSort: { slNo: 'asc' },
  transformCreate: async (body, _userId, projectId) => ({
    projectId,
    slNo: body.slNo as number,
    particulars: body.particulars as string,
    allocatedAmount: body.allocatedAmount as number,
  }),
  transformUpdate: async (body) => {
    const data: Record<string, unknown> = {};
    for (const key of ['slNo', 'particulars', 'allocatedAmount', 'status']) {
      if (body[key] !== undefined) data[key] = body[key];
    }
    return data;
  },
});

const router = Router();
router.use(authMiddleware);

// ── Custom routes (mounted BEFORE CRUD router so /:id does not shadow them) ──

// ── Import budget from JSON (draft budget format) ──
// Body: { items: [{ sl_no, particulars, amount }] }
router.post(
  '/import',
  rbacFinanceManager,
  validateMiddleware(importBudgetSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const items = req.body.items as Array<{ sl_no: number; particulars: string; amount: number }>;

      // Upsert budget heads by slNo, preserving existing IDs so that historical
      // transactions (POs, payments, JVs, GRNs) keep their budgetHeadId linkage.
      // Previously this route soft-deleted every head and created new ones with
      // new UUIDs, orphaning all committed/actual/paid history.
      const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.budgetHead.findMany({
          where: { projectId, deletedAt: null },
          select: { id: true, slNo: true },
        });
        const existingBySlNo = new Map(existing.map((h) => [h.slNo, h]));

        const updated: typeof existing = [];
        for (const item of items) {
          const match = existingBySlNo.get(item.sl_no);
          if (match) {
            // Update in place — keeps the same id, preserving all FK references
            await tx.budgetHead.update({
              where: { id: match.id },
              data: {
                particulars: item.particulars,
                allocatedAmount: item.amount,
                deletedAt: null, // revive if it was previously soft-deleted
              },
            });
            updated.push(match);
            existingBySlNo.delete(item.sl_no);
          } else {
            // New head — create it
            const created = await tx.budgetHead.create({
              data: {
                projectId,
                slNo: item.sl_no,
                particulars: item.particulars,
                allocatedAmount: item.amount,
              },
            });
            updated.push(created);
          }
        }
        // NOTE: existing heads whose slNo is not in the import are intentionally
        // left untouched — they may have linked transactions and must not be
        // silently deleted.

        return updated;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'BUDGET_HEAD',
        entityId: projectId, // project-level import
        projectId,
        newValue: { importedCount: result.length },
      });

      res.status(201).json({ imported: result.length, budgetHeads: result });
    } catch (error) {
      next(error);
    }
  },
);

// ── POST / — create a single budget head with auto-assigned slNo ──
// Overrides the CRUD factory's create route to:
// 1. Auto-assign slNo = max(existing slNo) + 1 (no manual entry needed)
// 2. Prevent duplicate budget heads (same particulars, case-insensitive)
// 3. Ensure allocated amount is added once, not duplicated
router.post(
  '/',
  rbacFinanceManager,
  validateMiddleware(createBudgetHeadSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { particulars, allocatedAmount, slNo: manualSlNo } = req.body;

      // ── Prevent duplicate budget heads (same particulars, case-insensitive) ──
      // This stops the same budget head from being created twice, which would
      // double-count its allocatedAmount in the total.
      const existing = await prisma.budgetHead.findFirst({
        where: {
          projectId,
          deletedAt: null,
          particulars: { equals: String(particulars).trim(), mode: 'insensitive' },
        },
        select: { id: true, slNo: true, particulars: true, allocatedAmount: true },
      });
      if (existing) {
        res.status(409).json({
          error: `A budget head with the same particulars already exists (Sl. No. ${existing.slNo}: "${existing.particulars}", allocated ${Number(existing.allocatedAmount).toLocaleString('en-IN')}). Use the edit option to modify it instead of creating a duplicate.`,
        });
        return;
      }

      // ── Auto-assign slNo if not provided ──
      let slNo: number;
      if (manualSlNo) {
        slNo = Number(manualSlNo);
      } else {
        const maxSlNo = await prisma.budgetHead.aggregate({
          where: { projectId, deletedAt: null },
          _max: { slNo: true },
        });
        slNo = (maxSlNo._max.slNo ?? 0) + 1;
      }

      // ── Check slNo conflict ──
      const slNoConflict = await prisma.budgetHead.findFirst({
        where: { projectId, deletedAt: null, slNo },
        select: { id: true },
      });
      if (slNoConflict) {
        res.status(409).json({ error: `Sl. No. ${slNo} is already in use. Leave it blank for auto-assignment.` });
        return;
      }

      const record = await prisma.budgetHead.create({
        data: {
          projectId,
          slNo,
          particulars: String(particulars).trim(),
          allocatedAmount: Number(allocatedAmount),
        },
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'BUDGET_HEAD',
        entityId: record.id,
        projectId,
        newValue: { slNo, particulars: record.particulars, allocatedAmount: record.allocatedAmount },
      });

      res.status(201).json(record);
    } catch (error) {
      next(error);
    }
  },
);

// ── Recompute cached totals from source events ──
// Rebuilds committedAmount, actualAmount, paidAmount for all budget heads in
// the project from the immutable financial events (POs, Payments, JVs).
// This provides a financial audit trail: if cached totals ever drift due to
// bugs or manual edits, they can be reconstructed from the source data.
router.post(
  '/recompute',
  rbacFinanceManager,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      // ── C24: Wrap the entire recompute in a transaction ──
      // If any update fails, all changes roll back, preventing a partially
      // recomputed cache that is inconsistent with the source data.
      const { results, driftedCount } = await prisma.$transaction(async (tx) => {
        const heads = await tx.budgetHead.findMany({
          where: { projectId, deletedAt: null },
          select: { id: true, particulars: true, allocatedAmount: true, committedAmount: true, actualAmount: true, paidAmount: true },
        });

        const results: Array<{ id: string; particulars: string; before: { committed: number; actual: number; paid: number }; after: { committed: number; actual: number; paid: number }; drifted: boolean }> = [];

        for (const head of heads) {
        // ── Recompute committed ──
        // committed = sum of grandTotal for genuinely committed POs
        //           − sum of payments already made against those POs
        // (a payment releases the PO's commitment and moves the amount into
        // actual/paid; GRNs no longer affect budget — they are inventory only)
        // ── C22: Only count genuinely committed POs (APPROVED, PARTIALLY_DELIVERED, DELIVERED) ──
        // Previously excluded only REJECTED, so DRAFT/PENDING_APPROVAL/CANCELLED POs
        // inflated committedAmount and hid available budget.
        const pos = await tx.purchaseOrder.findMany({
          where: { projectId, budgetHeadId: head.id, deletedAt: null, status: { in: ['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'] }, ...EXCLUDE_PART_POS },
          select: {
            id: true,
            poNumber: true,
            grandTotal: true,
            status: true,
            editedAt: true,
          },
        });

        let committed = 0;
        for (const po of pos) {
          committed += Number(po.grandTotal);
          // Subtract payments already made against this PO (advance/invoice
          // payments release the commitment as money leaves the bank).
          const poPayments = await tx.payment.aggregate({
            where: { budgetHeadId: head.id, status: { not: 'CANCELLED' }, paymentRequest: { poId: po.id, deletedAt: null } },
            _sum: { amount: true },
          });
          committed -= Number(poPayments._sum.amount) || 0;
          // Voucher payments against this PO's payable release the commitment too.
          const viaVouchers = await tx.paymentAllocation.aggregate({
            where: { poId: po.id, budgetHeadId: head.id, budgetPosted: true, paymentRequest: { status: 'PAID', deletedAt: null } },
            _sum: { amount: true },
          });
          committed -= Number(viaVouchers._sum.amount) || 0;
        }
        committed = Math.max(0, committed);

        // ── Recompute actual ──
        // actual = cash/bank outflows from vouchers tagged with this budget head
        //        + JV budget head debits (− credits)
        // Every payment (payment-module or manual voucher) creates a bank/cash
        // outflow tagged with the budget head, so counting outflows captures all
        // payments without double-counting. Payment records are NOT counted
        // separately because they would duplicate the outflow. GRNs no longer
        // contribute — they are inventory only.
        let actual = 0;

        // Cash/bank outflows from vouchers tagged with this budget head.
        const [cashOutAgg, cashReversalInAgg, bankOutAgg, bankReversalInAgg] = await Promise.all([
          tx.cashTransaction.aggregate({
            where: { status: 'POSTED', type: 'OUT', budgetHeadId: head.id, cashAccount: { projectId, deletedAt: null } },
            _sum: { amount: true },
          }),
          tx.cashTransaction.aggregate({
            where: { status: 'POSTED', type: 'REVERSAL_IN', budgetHeadId: head.id, cashAccount: { projectId, deletedAt: null } },
            _sum: { amount: true },
          }),
          tx.bankTransaction.aggregate({
            where: { status: 'POSTED', type: 'WITHDRAWAL', budgetHeadId: head.id, bankAccount: { projectId, deletedAt: null } },
            _sum: { amount: true },
          }),
          tx.bankTransaction.aggregate({
            where: { status: 'POSTED', type: 'REVERSAL_IN', budgetHeadId: head.id, bankAccount: { projectId, deletedAt: null } },
            _sum: { amount: true },
          }),
        ]);
        const cashBankOut =
          (Number(cashOutAgg._sum.amount) || 0) - (Number(cashReversalInAgg._sum.amount) || 0) +
          (Number(bankOutAgg._sum.amount) || 0) - (Number(bankReversalInAgg._sum.amount) || 0);
        actual += cashBankOut;

        // JV budget head debits (increase actual) and credits (decrease actual)
        const [jvDebits, jvCredits] = await Promise.all([
          prisma.journalEntry.aggregate({
            where: {
              budgetHeadId: head.id,
              debit: { gt: 0 },
              journalVoucher: { projectId, status: 'POSTED', deletedAt: null },
            },
            _sum: { debit: true },
          }),
          prisma.journalEntry.aggregate({
            where: {
              budgetHeadId: head.id,
              credit: { gt: 0 },
              journalVoucher: { projectId, status: 'POSTED', deletedAt: null },
            },
            _sum: { credit: true },
          }),
        ]);
        actual += Number(jvDebits._sum.debit) || 0;
        actual -= Number(jvCredits._sum.credit) || 0;

        // ── Recompute paid ──
        // paid = cash/bank outflows (same as actual's outflow component)
        //       + JV entries where cash moved (proportionally allocated)
        let paid = 0;
        paid += cashBankOut;

        // JV entries where cash moved: debits increase paid, credits decrease paid
        const jvEntriesAll = await tx.journalEntry.findMany({
          where: {
            budgetHeadId: head.id,
            OR: [{ debit: { gt: 0 } }, { credit: { gt: 0 } }],
            journalVoucher: { projectId, status: 'POSTED', deletedAt: null },
          },
          select: {
            debit: true,
            credit: true,
            journalVoucher: {
              select: {
                type: true,
                entries: { select: { accountType: true, debit: true, credit: true } },
              },
            },
          },
        });
        for (const entry of jvEntriesAll) {
          const jv = entry.journalVoucher;
          // Allocate cash outflow proportionally across all budget-head debits
          // in this JV, so a cash credit funding one head does not mark an
          // unrelated accrual debit in the same JV as paid.
          const isCashType = (t: string) => t === JournalAccountType.BANK || t === JournalAccountType.CASH;
          if (Number(entry.debit) > 0) {
            const cashOutflow = jv.entries.reduce((sum, e) => {
              if (isCashType(e.accountType) && Number(e.credit) > 0) return sum + Number(e.credit);
              if (jv.type === JVType.OWNER_EXPENSE && e.accountType === JournalAccountType.OWNER && Number(e.credit) > 0) return sum + Number(e.credit);
              return sum;
            }, 0);
            const totalBhDebit = jv.entries.reduce(
              (sum, e) => (e.accountType === JournalAccountType.BUDGET_HEAD && Number(e.debit) > 0 ? sum + Number(e.debit) : sum),
              0,
            );
            const share = totalBhDebit > 0 ? Number(entry.debit) * Math.min(1, cashOutflow / totalBhDebit) : 0;
            paid += share;
          } else if (Number(entry.credit) > 0) {
            const cashInflow = jv.entries.reduce((sum, e) => {
              if (isCashType(e.accountType) && Number(e.debit) > 0) return sum + Number(e.debit);
              if (jv.type === JVType.OWNER_REPAYMENT && e.accountType === JournalAccountType.OWNER && Number(e.debit) > 0) return sum + Number(e.debit);
              return sum;
            }, 0);
            const totalBhCredit = jv.entries.reduce(
              (sum, e) => (e.accountType === JournalAccountType.BUDGET_HEAD && Number(e.credit) > 0 ? sum + Number(e.credit) : sum),
              0,
            );
            const share = totalBhCredit > 0 ? Number(entry.credit) * Math.min(1, cashInflow / totalBhCredit) : 0;
            // ── C23: Floor paid at 0 to prevent negative paidAmount ──
            // Credit JVs reduce paid (cash returned), but without a floor the
            // recompute can drive paid below zero when cash inflow is
            // mis-attributed or when payments were deleted after the JV posted.
            paid = Math.max(0, paid - share);
          }
        }

        const before = {
          committed: Number(head.committedAmount),
          actual: Number(head.actualAmount),
          paid: Number(head.paidAmount),
        };
        const after = { committed, actual, paid };
        const drifted =
          Math.abs(before.committed - after.committed) > 0.01 ||
          Math.abs(before.actual - after.actual) > 0.01 ||
          Math.abs(before.paid - after.paid) > 0.01;

        if (drifted) {
          // ── C24: Use tx instead of prisma so all updates are atomic ──
          await tx.budgetHead.update({
            where: { id: head.id },
            data: { committedAmount: committed, actualAmount: actual, paidAmount: paid },
          });
        }

        results.push({ id: head.id, particulars: head.particulars, before, after, drifted });
      }

        const driftedCount = results.filter((r) => r.drifted).length;
        return { results, driftedCount };
      }, { timeout: 60000, maxWait: 90000 });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'BUDGET_HEAD',
        entityId: projectId,
        projectId,
        newValue: { action: 'recompute', headsChecked: results.length, driftedCount, results },
      });

      res.json({
        headsChecked: results.length,
        driftedCount,
        results,
      });
    } catch (error) {
      next(error);
    }
  },
);

// ── Budget summary: total allocated, committed, actual, paid, available ──
router.get(
  '/summary',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const heads = await prisma.budgetHead.findMany({
        where: { projectId, deletedAt: null },
        select: {
          allocatedAmount: true,
          committedAmount: true,
          actualAmount: true,
          paidAmount: true,
        },
      });

      const sum = (field: 'allocatedAmount' | 'committedAmount' | 'actualAmount' | 'paidAmount') =>
        heads.reduce((acc, h) => acc + Number(h[field]), 0);

      const totalAllocated = sum('allocatedAmount');
      const totalCommitted = sum('committedAmount');
      const totalActual = sum('actualAmount');
      const totalPaid = sum('paidAmount');

      res.json({
        totalAllocated,
        totalCommitted,
        totalActual,
        totalPaid,
        totalAvailable: totalAllocated - totalActual,
        totalUncommittedAvailable: totalAllocated - totalCommitted - totalActual,
        headCount: heads.length,
      });
    } catch (error) {
      next(error);
    }
  },
);

// ── Budget head breakdown: what transactions make up spent amounts ──
router.get(
  '/:id/breakdown',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const head = await prisma.budgetHead.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!head) {
        res.status(404).json({ error: 'Budget head not found' });
        return;
      }

      const budgetHeadId = head.id;
      type Txn = {
        date: string;
        type: string;
        reference: string;
        description: string;
        committed: number;
        actual: number;
        paid: number;
        allocated?: number;
      };
      const transactions: Txn[] = [];

      // 1. Approved POs with this budget head → committed events
      // ── C29: Only include genuinely committed POs, not drafts/pending/cancelled ──
      const pos = await prisma.purchaseOrder.findMany({
        where: { projectId, budgetHeadId, deletedAt: null, status: { in: ['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'] }, ...EXCLUDE_PART_POS },
        select: {
          id: true,
          poNumber: true,
          grandTotal: true,
          status: true,
          date: true,
          editedAt: true,
          parentPoId: true,
          items: { select: { recordedName: true, recordedSpecification: true, materialName: true } },
        },
        orderBy: { date: 'asc' },
      });
      for (const po of pos) {
        transactions.push({
          date: po.date.toISOString(),
          type: po.parentPoId ? 'PO (Regenerated)' : 'PO Approval',
          reference: po.poNumber,
          // Show what the PO actually contains instead of a generic label.
          description: po.items.length > 0
            ? po.items.map((it) => it.materialName).join(', ')
            : `Committed on approved PO ${po.poNumber}`,
          committed: Number(po.grandTotal),
          actual: 0,
          paid: 0,
        });
      }

      // 2. Payments linked to this budget head → paid + actual events
      //    A payment releases the PO's commitment (committed −= amount) and
      //    moves the amount into actual/paid. GRNs no longer appear here —
      //    they are inventory only.
      const payments = await prisma.payment.findMany({
        where: {
          budgetHeadId,
          status: { not: 'CANCELLED' },
          paymentRequest: { deletedAt: null },
        },
        select: {
          id: true,
          amount: true,
          date: true,
          mode: true,
          paymentRequest: {
            select: {
              paymentCode: true,
              type: true,
              description: true,
            },
          },
        },
        orderBy: { date: 'asc' },
      });
      for (const pmt of payments) {
        const amt = Number(pmt.amount);
        transactions.push({
          date: pmt.date.toISOString(),
          type: 'Payment',
          reference: pmt.paymentRequest.paymentCode,
          description: pmt.paymentRequest.description ?? `Payment (${pmt.paymentRequest.type})`,
          committed: -amt,
          actual: amt,
          paid: amt,
        });
      }

      // 2b. Receipt vouchers tagged with this budget head → allocated augmentation
      //     A receipt increases allocatedAmount (more budget available to spend).
      //     These are bank/cash DEPOSITS tagged with the budget head from RECEIPT vouchers.
      const receiptBankTxns = await prisma.bankTransaction.findMany({
        where: {
          status: 'POSTED',
          type: 'DEPOSIT',
          budgetHeadId,
          bankAccount: { projectId, deletedAt: null },
        },
        include: { bankAccount: { select: { accountName: true } } },
        orderBy: { date: 'asc' },
      });
      for (const t of receiptBankTxns) {
        transactions.push({
          date: t.date.toISOString(),
          type: 'Receipt (Bank)',
          reference: t.bankAccount?.accountName ?? 'Bank',
          description: t.description ?? 'Bank receipt (budget augmentation)',
          committed: 0,
          actual: 0,
          paid: 0,
          allocated: Number(t.amount),
        });
      }
      const receiptCashTxns = await prisma.cashTransaction.findMany({
        where: {
          status: 'POSTED',
          type: 'IN',
          budgetHeadId,
          cashAccount: { projectId, deletedAt: null },
        },
        include: { cashAccount: { select: { name: true } } },
        orderBy: { date: 'asc' },
      });
      for (const t of receiptCashTxns) {
        transactions.push({
          date: t.date.toISOString(),
          type: 'Receipt (Cash)',
          reference: t.cashAccount?.name ?? 'Cash',
          description: t.description ?? 'Cash receipt (budget augmentation)',
          committed: 0,
          actual: 0,
          paid: 0,
          allocated: Number(t.amount),
        });
      }

      // 3. Posted JV entries affecting this budget head → actual/paid events
      const jvEntries = await prisma.journalEntry.findMany({
        where: {
          budgetHeadId,
          OR: [{ debit: { gt: 0 } }, { credit: { gt: 0 } }],
          journalVoucher: { projectId, status: 'POSTED', deletedAt: null },
        },
        select: {
          id: true,
          debit: true,
          credit: true,
          description: true,
          journalVoucher: {
            select: {
              id: true,
              jvNumber: true,
              date: true,
              type: true,
              description: true,
              entries: {
                select: { accountType: true, debit: true, credit: true },
              },
            },
          },
        },
        orderBy: { journalVoucher: { date: 'asc' } },
      });
      for (const entry of jvEntries) {
        const jv = entry.journalVoucher;
        const isDebit = Number(entry.debit) > 0;
        const amount = isDebit ? Number(entry.debit) : Number(entry.credit);
        const isCashType = (t: string) => t === JournalAccountType.BANK || t === JournalAccountType.CASH;
        if (isDebit) {
          const cashOutflow = jv.entries.reduce((sum, e) => {
            if (isCashType(e.accountType) && Number(e.credit) > 0) return sum + Number(e.credit);
            if (jv.type === JVType.OWNER_EXPENSE && e.accountType === JournalAccountType.OWNER && Number(e.credit) > 0) return sum + Number(e.credit);
            return sum;
          }, 0);
          const totalBhDebit = jv.entries.reduce(
            (sum, e) => (e.accountType === JournalAccountType.BUDGET_HEAD && Number(e.debit) > 0 ? sum + Number(e.debit) : sum),
            0,
          );
          const paidPortion = totalBhDebit > 0 ? amount * Math.min(1, cashOutflow / totalBhDebit) : 0;
          transactions.push({
            date: jv.date.toISOString(),
            type: 'Journal Voucher',
            reference: jv.jvNumber,
            description: entry.description ?? jv.description ?? `JV ${jv.jvNumber}`,
            committed: 0,
            actual: amount,
            paid: paidPortion,
          });
        } else {
          const cashInflow = jv.entries.reduce((sum, e) => {
            if (isCashType(e.accountType) && Number(e.debit) > 0) return sum + Number(e.debit);
            if (jv.type === JVType.OWNER_REPAYMENT && e.accountType === JournalAccountType.OWNER && Number(e.debit) > 0) return sum + Number(e.debit);
            return sum;
          }, 0);
          const totalBhCredit = jv.entries.reduce(
            (sum, e) => (e.accountType === JournalAccountType.BUDGET_HEAD && Number(e.credit) > 0 ? sum + Number(e.credit) : sum),
            0,
          );
          const reversedPortion = totalBhCredit > 0 ? amount * Math.min(1, cashInflow / totalBhCredit) : 0;
          transactions.push({
            date: jv.date.toISOString(),
            type: 'Journal Voucher (Reversal)',
            reference: jv.jvNumber,
            description: entry.description ?? jv.description ?? `JV ${jv.jvNumber}`,
            committed: 0,
            actual: -amount,
            paid: -reversedPortion,
          });
        }
      }

      // Sort all transactions by date
      transactions.sort((a, b) => a.date.localeCompare(b.date));

      res.json({
        budgetHead: {
          id: head.id,
          particulars: head.particulars,
          allocatedAmount: Number(head.allocatedAmount),
          committedAmount: Number(head.committedAmount),
          actualAmount: Number(head.actualAmount),
          paidAmount: Number(head.paidAmount),
          available: Number(head.allocatedAmount) - Number(head.actualAmount),
          uncommittedAvailable: Number(head.allocatedAmount) - Number(head.committedAmount) - Number(head.actualAmount),
        },
        transactions,
      });
    } catch (error) {
      next(error);
    }
  },
);

// ── List: filters, sort and paging all run in the database ──
// Query params (all optional):
//   search     – particulars contains text
//   minAmount / maxAmount – range on allocatedAmount (inclusive)
//   usage      – 'used' (committed/actual/paid > 0) | 'unused'
//   sort       – 'slNo' (default) | 'amount_asc' | 'amount_desc' (ties by slNo)
// Default order is Sl. No., so the page matches the number column. Replaces the
// CRUD factory's list route.
const parseAmountParam = (raw: unknown): number | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(String(raw).replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const USED_ANY: Prisma.BudgetHeadWhereInput[] = [
  { committedAmount: { gt: 0 } },
  { actualAmount: { gt: 0 } },
  { paidAmount: { gt: 0 } },
];

router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { page = 1, pageSize = 20, search, minAmount, maxAmount, usage, sort } =
        req.query as Record<string, unknown>;

      const where: Prisma.BudgetHeadWhereInput = { projectId, deletedAt: null };
      if (search) {
        where.particulars = { contains: String(search), mode: 'insensitive' };
      }
      const min = parseAmountParam(minAmount);
      const max = parseAmountParam(maxAmount);
      if (min !== undefined || max !== undefined) {
        where.allocatedAmount = {
          ...(min !== undefined ? { gte: min } : {}),
          ...(max !== undefined ? { lte: max } : {}),
        };
      }
      if (usage === 'used') where.OR = USED_ANY;
      else if (usage === 'unused') where.NOT = { OR: USED_ANY };

      const orderBy: Prisma.BudgetHeadOrderByWithRelationInput[] =
        sort === 'amount_asc' ? [{ allocatedAmount: 'asc' }, { slNo: 'asc' }]
        : sort === 'amount_desc' ? [{ allocatedAmount: 'desc' }, { slNo: 'asc' }]
        : [{ slNo: 'asc' }];

      const p = Number(page);
      const ps = Number(pageSize);
      const [total, data] = await Promise.all([
        prisma.budgetHead.count({ where }),
        prisma.budgetHead.findMany({
          where,
          orderBy,
          skip: (p - 1) * ps,
          take: ps,
        }),
      ]);

      res.json({
        data,
        pagination: {
          page: p,
          pageSize: ps,
          total,
          totalPages: Math.ceil(total / ps),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

// ── Delete + resequence Sl. Nos (budget heads only) ──
// Mounted before the CRUD router so DELETE /:id resolves here instead of the
// generic soft-delete. After a head is removed, every higher Sl. No. shifts
// down by one so the visible sequence stays contiguous (deleting #28 turns
// the old #29 into #28). Only slNo changes — all foreign references use the
// immutable id, so linked POs/payments/JVs are unaffected.
router.delete(
  '/:id',
  rbacFinanceManager,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.budgetHead.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'BUDGET_HEAD not found' });
        return;
      }

      await prisma.$transaction(
        async (tx) => {
          // The unique index (projectId, slNo) also covers soft-deleted rows —
          // move the deleted head to a unique negative sentinel first so its
          // number is free for the shift.
          const minNeg = await tx.budgetHead.aggregate({
            where: { projectId, slNo: { lt: 0 } },
            _min: { slNo: true },
          });
          const sentinel = (minNeg._min.slNo ?? 0) - 1;
          await tx.budgetHead.update({
            where: { id: existing.id },
            data: { slNo: sentinel, deletedAt: new Date() },
          });

          // Shift every higher Sl. No. down by one. Ascending order keeps each
          // target slot free because the previous row already moved down.
          const higher = await tx.budgetHead.findMany({
            where: { projectId, deletedAt: null, slNo: { gt: existing.slNo } },
            orderBy: { slNo: 'asc' },
            select: { id: true, slNo: true },
          });
          for (const h of higher) {
            await tx.budgetHead.update({ where: { id: h.id }, data: { slNo: h.slNo - 1 } });
          }
        },
        { timeout: 15000 },
      );

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.DELETE,
        entityType: 'BUDGET_HEAD',
        entityId: req.params.id,
        projectId,
        oldValue: { slNo: existing.slNo, particulars: existing.particulars, allocatedAmount: existing.allocatedAmount },
      });

      res.json({ message: 'BUDGET_HEAD deleted' });
    } catch (error) {
      next(error);
    }
  },
);

// ── Base CRUD (mounted AFTER custom routes so /:id does not shadow
//    /import, /recompute, /summary, or /:id/breakdown) ──
router.use(crudRouter);

export default router;

// Bank payout steps for approved payments (see services/payout.service.ts). Mounted at /api/payouts.
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Permission, hasPermission, recordPaymentSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { idempotent } from '../middleware/idempotency';
import { assertRequestBillsProcessable } from '../services/bill-registry.service';
import { recordApprovedPayment } from './payment.routes';
import { paymentFlag } from '../services/payment-flag';
import { describeWaiting } from '../services/my-work.service';
import {
  PayoutError,
  PayoutPlan,
  assertNoSecrets,
  authorizePayout,
  holdersOf,
  initiatePayout,
  repayPayout,
  verifyPayout,
  type VerifyOutcome,
  permissionForNext,
} from '../services/payout.service';

const PAYOUT_INCLUDE = {
  paymentRequest: {
    select: {
      id: true, paymentCode: true, requestNumber: true, amount: true, description: true, createdAt: true, createdBy: true, poId: true, invoice: { select: { poId: true } },
      vendor: { select: { name: true } },
      approvalWorkflow: { select: { approvalPolicy: true, createdAt: true, steps: { select: { approverRole: true, approverUserId: true, status: true, decidedAt: true } } } },
    },
  },
} as const;

const router = Router();
router.use(authMiddleware);

/** Bank OTPs and passwords are refused before anything else reads the body. */
const noSecrets = (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  try {
    assertNoSecrets(req.body ?? {});
    next();
  } catch (err) {
    next(err);
  }
};

const ownError = (err: unknown, res: Response, next: NextFunction) => {
  if (err instanceof PayoutError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  next(err);
};

const planOf = (body: Record<string, unknown>): PayoutPlan => ({ ...(body as object), amount: Number(body.amount), mode: String(body.mode) }) as PayoutPlan;

// POST /:id/initiate — body is the payment details (mode, account, reference), as when recording a payment.
router.post(
  '/:id/initiate',
  idempotent,
  noSecrets,
  rbacMiddleware(Permission.INITIATE_PAYOUT),
  validateMiddleware(recordPaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      await initiatePayout({
        projectId,
        paymentRequestId: req.params.id,
        actorId: req.user!.id,
        plan: planOf(req.body),
        precheck: async () => {
          const pr = await prisma.paymentRequest.findFirst({ where: { id: req.params.id, projectId, deletedAt: null }, include: { allocations: true } });
          if (pr) await assertRequestBillsProcessable(prisma, pr);
        },
      });
      res.status(201).json({ ok: true });
    } catch (err) {
      ownError(err, res, next);
    }
  },
);

const bankRef = z.string().trim().max(100).optional();

// POST /:id/authorize — the OTP was completed at the bank; the payment is submitted. Never send an OTP here.
router.post(
  '/:id/authorize',
  idempotent,
  noSecrets,
  rbacMiddleware(Permission.AUTHORIZE_PAYOUT),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const body = z.object({ bankReference: bankRef }).safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: 'Invalid bank reference' });
        return;
      }
      await authorizePayout({ projectId: requireProjectId(req), paymentRequestId: req.params.id, actorId: req.user!.id, bankReference: body.data.bankReference });
      res.json({ ok: true });
    } catch (err) {
      ownError(err, res, next);
    }
  },
);

const verifyItem = z.object({
  id: z.string().uuid(),
  result: z.enum(['PAID', 'RETURNED']),
  bankReference: bankRef,
  reason: z.string().trim().max(500).optional(),
});

async function verifyOne(projectId: string, actorId: string, item: z.infer<typeof verifyItem>): Promise<VerifyOutcome> {
  try {
    const status = await verifyPayout({
      projectId,
      paymentRequestId: item.id,
      actorId,
      result: item.result,
      bankReference: item.bankReference,
      reason: item.reason,
      record: async (plan) => {
        await recordApprovedPayment({ projectId, paymentRequestId: item.id, body: plan, userId: actorId });
      },
    });
    return { id: item.id, ok: true, status };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not verify this payment';
    return { id: item.id, ok: false, error: message };
  }
}

// POST /verify-batch — Shafi verifies several at once; each is decided on its own and reported back.
router.post(
  '/verify-batch',
  idempotent,
  noSecrets,
  rbacMiddleware(Permission.VERIFY_PAYOUT),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const body = z.object({ items: z.array(verifyItem).min(1).max(100) }).safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'Invalid verification list', details: body.error.flatten() });
        return;
      }
      const ids = body.data.items.map((i) => i.id);
      if (new Set(ids).size !== ids.length) {
        res.status(400).json({ error: 'The same payment is listed twice' });
        return;
      }
      const projectId = requireProjectId(req);
      const results: VerifyOutcome[] = [];
      for (const item of body.data.items) results.push(await verifyOne(projectId, req.user!.id, item)); // one at a time: each posts a voucher
      res.json({ results });
    } catch (err) {
      ownError(err, res, next);
    }
  },
);

// POST /:id/verify — one payment.
router.post(
  '/:id/verify',
  idempotent,
  noSecrets,
  rbacMiddleware(Permission.VERIFY_PAYOUT),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const body = verifyItem.omit({ id: true }).safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'Invalid verification', details: body.error.flatten() });
        return;
      }
      const out = await verifyOne(requireProjectId(req), req.user!.id, { ...body.data, id: req.params.id });
      if (!out.ok) {
        res.status(409).json({ error: out.error });
        return;
      }
      res.json(out);
    } catch (err) {
      ownError(err, res, next);
    }
  },
);

// POST /:id/repay — only after the payment was verified as returned.
router.post(
  '/:id/repay',
  idempotent,
  noSecrets,
  rbacMiddleware(Permission.INITIATE_PAYOUT),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = z
        .object({
          originalNotDebited: z.boolean(),
          // A new account or reference may be given; otherwise the original details are used again.
          mode: z.string().min(1).max(50).optional(),
          bankAccountId: z.string().uuid().optional(),
          cashAccountId: z.string().uuid().optional(),
          reference: z.string().trim().max(100).optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid repayment', details: parsed.error.flatten() });
        return;
      }
      const projectId = requireProjectId(req);
      const { originalNotDebited, ...changes } = parsed.data;
      let plan: PayoutPlan | undefined;
      if (Object.keys(changes).length) {
        const current = await prisma.paymentPayout.findFirst({ where: { paymentRequestId: req.params.id, projectId }, select: { plan: true } });
        if (!current) {
          res.status(404).json({ error: 'No payout has been initiated for this payment' });
          return;
        }
        const base = current.plan as unknown as PayoutPlan;
        const moved = changes.bankAccountId || changes.cashAccountId;
        plan = {
          ...base,
          ...changes,
          ...(moved ? { bankAccountId: changes.bankAccountId ?? null, cashAccountId: changes.cashAccountId ?? null } : {}),
        };
      }
      await repayPayout({ projectId, paymentRequestId: req.params.id, actorId: req.user!.id, plan, originalNotDebited });
      res.status(201).json({ ok: true });
    } catch (err) {
      ownError(err, res, next);
    }
  },
);

// GET / — the Payments Initiated view: every payout in progress, and the ones paid in the last 30 days.
router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    if (!hasPermission(user.role, Permission.VIEW_FINANCIALS, user.extraPermissions) && ![Permission.INITIATE_PAYOUT, Permission.AUTHORIZE_PAYOUT, Permission.VERIFY_PAYOUT].some((p) => hasPermission(user.role, p, user.extraPermissions))) {
      res.status(403).json({ error: 'Not allowed to see payments' });
      return;
    }
    const projectId = requireProjectId(req);
    // Everything still open, plus the 500 most recently verified Paid payments.
    const base = { projectId, paymentRequest: { deletedAt: null } };
    const [open, paid] = await Promise.all([
      prisma.paymentPayout.findMany({ where: { ...base, stage: { not: 'PAID' } }, orderBy: { initiatedAt: 'asc' }, include: PAYOUT_INCLUDE }),
      prisma.paymentPayout.findMany({ where: { ...base, stage: 'PAID' }, orderBy: { verifiedAt: 'desc' }, take: 500, include: PAYOUT_INCLUDE }),
    ]);
    const payouts = [...open, ...paid];
    const people = await prisma.user.findMany({
      where: { id: { in: [...new Set(payouts.flatMap((p) => [p.initiatedBy, p.authorizedBy, p.verifiedBy, p.paymentRequest.createdBy].filter((v): v is string => !!v)))] } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    const [initiators, authorizers, verifiers] = await Promise.all([holdersOf(Permission.INITIATE_PAYOUT), holdersOf(Permission.AUTHORIZE_PAYOUT), holdersOf(Permission.VERIFY_PAYOUT)]);
    const pendingOnFor = (stage: string) => {
      const permission = permissionForNext(stage);
      return permission === Permission.AUTHORIZE_PAYOUT ? authorizers : permission === Permission.VERIFY_PAYOUT ? verifiers : permission === Permission.INITIATE_PAYOUT ? initiators : [];
    };
    const now = Date.now();
    res.json({
      data: payouts.map((p) => {
        const since = describeWaiting(p.paymentRequest.approvalWorkflow, p.paymentRequest.createdAt).since.toISOString();
        return {
          id: p.paymentRequestId,
          number: p.paymentRequest.paymentCode,
          requestNumber: p.paymentRequest.requestNumber,
          vendor: p.paymentRequest.vendor?.name ?? null,
          description: p.paymentRequest.description,
          amount: Number(p.paymentRequest.amount),
          requestedBy: nameOf.get(p.paymentRequest.createdBy) ?? null,
          initiatedBy: nameOf.get(p.initiatedBy) ?? null,
          initiatedAt: p.initiatedAt.toISOString(),
          authorizedBy: p.authorizedBy ? nameOf.get(p.authorizedBy) ?? null : null,
          verifiedBy: p.verifiedBy ? nameOf.get(p.verifiedBy) ?? null : null,
          verifiedAt: p.verifiedAt?.toISOString() ?? null,
          status: p.stage,
          attempts: p.attempts,
          pendingOn: pendingOnFor(p.stage),
          bankReference: p.bankReference,
          returnReason: p.returnReason,
          requestedAt: p.paymentRequest.createdAt.toISOString(),
          since,
          pendingDays: Math.max(0, Math.floor((now - new Date(since).getTime()) / 86_400_000)),
          ...paymentFlag(since, p.stage === 'PAID', now),
          path: `/all-pending?focus=PAYMENT:${p.paymentRequestId}`,
          poId: p.paymentRequest.poId ?? p.paymentRequest.invoice?.poId ?? null,
        };
      }),
      can: {
        initiate: hasPermission(user.role, Permission.INITIATE_PAYOUT, user.extraPermissions),
        authorize: hasPermission(user.role, Permission.AUTHORIZE_PAYOUT, user.extraPermissions),
        verify: hasPermission(user.role, Permission.VERIFY_PAYOUT, user.extraPermissions),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /:id/history — every step of every attempt, oldest first.
router.get('/:id/history', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const events = await prisma.paymentPayoutEvent.findMany({ where: { projectId, paymentRequestId: req.params.id }, orderBy: { createdAt: 'asc' } });
    const people = await prisma.user.findMany({ where: { id: { in: [...new Set(events.map((e) => e.actorId))] } }, select: { id: true, name: true } });
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    res.json({ data: events.map((e) => ({ id: e.id, type: e.type, attempt: e.attempt, by: nameOf.get(e.actorId) ?? null, at: e.createdAt.toISOString(), bankReference: e.bankReference, reason: e.reason })) });
  } catch (err) {
    next(err);
  }
});

export default router;

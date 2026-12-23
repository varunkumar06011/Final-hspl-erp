import { describe, it, expect, vi } from 'vitest';

const db = vi.hoisted(() => ({
  materialPurchaseRequest: { findMany: vi.fn() },
  purchaseOrder: { findMany: vi.fn() },
  paymentRequest: { findMany: vi.fn() },
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));

import { getPending } from '../src/services/pending.service';

const d = (iso: string) => new Date(iso);
const step = (role: string, status: string, decidedAt: Date | null) => ({ approverRole: role, approverUserId: null, status, decidedAt });

describe('All Pending: Pending Since follows the current stage', () => {
  it('counts a payment from its last approval, an approval from the last decision or the workflow start', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([{
      id: 'm1', mprNumber: 'MPR1', estimatedTotal: 1, vendor: null, items: [], updatedAt: d('2026-12-20'),
      approvalWorkflow: { approvalPolicy: null, createdAt: d('2026-12-01'), steps: [step('PROJECT_HEAD', 'PENDING', null)] },
    }]);
    db.purchaseOrder.findMany.mockResolvedValue([{
      id: 'o1', poNumber: 'PO1', grandTotal: 1, vendor: null, items: [], updatedAt: d('2026-12-20'),
      approvalWorkflow: { approvalPolicy: null, createdAt: d('2026-12-01'), steps: [step('PROJECT_HEAD', 'APPROVED', d('2026-12-05')), step('ADMIN', 'PENDING', null)] },
    }]);
    db.paymentRequest.findMany.mockResolvedValue([
      {
        id: 'p1', paymentCode: 'PAY1', amount: 1, description: null, vendor: null, createdAt: d('2026-11-01'),
        approvalWorkflow: { approvalPolicy: null, createdAt: d('2026-11-01'), steps: [step('ACCOUNTS_HEAD', 'APPROVED', d('2026-11-10')), step('ADMIN', 'APPROVED', d('2026-11-12'))] },
      },
      { id: 'p2', paymentCode: 'PAY2', amount: 1, description: null, vendor: null, createdAt: d('2026-11-03'), approvalWorkflow: null },
    ]);
    const rows = await getPending('p', { role: 'ADMIN', extraPermissions: ['*'] });
    const since = Object.fromEntries(rows.map((r) => [r.number, r.since.slice(0, 10)]));
    expect(since).toEqual({ PAY1: '2026-11-12', PAY2: '2026-11-03', MPR1: '2026-12-01', PO1: '2026-12-05' });
  });
});

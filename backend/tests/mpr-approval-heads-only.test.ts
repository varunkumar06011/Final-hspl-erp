import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/config/prisma', () => ({ prisma: {} }));
vi.mock('../src/services/push.service', () => ({
  notifyAllHeads: vi.fn(),
  notifyApprovers: vi.fn(),
  notifyUser: vi.fn(),
}));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));

import { UserRole, isMprApproverRole, createGoodsReceiptSchema } from '@hospital-erp/shared';
import { headThenAdminSteps, MPR_APPROVAL_POLICY, mprApprovalSteps } from '../src/services/approval.service';

describe('MPR approval is Project Head only', () => {
  it('has a step for the Project Head only (no Head of Construction, no admin)', () => {
    const roles = mprApprovalSteps().map((s) => s.approverRole);
    expect(roles).toEqual([UserRole.PROJECT_HEAD]);
    expect(MPR_APPROVAL_POLICY).toBe('ANY_APPROVERS');
    expect(isMprApproverRole(UserRole.PROJECT_HEAD)).toBe(true);
    expect(isMprApproverRole(UserRole.HEAD_OF_CONSTRUCTION)).toBe(false);
    // Everything else the Head of Construction approves is unchanged.
    expect(headThenAdminSteps([]).map((s) => s.approverRole)).toContain(UserRole.HEAD_OF_CONSTRUCTION);
  });
});

describe('goods receipt needs a gate pass', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const items = [{ materialName: 'Cement', deliveredQty: 5 }];
  it('rejects a receipt without a gate pass', () => {
    expect(() => createGoodsReceiptSchema.parse({ body: { poId: uuid, items } })).toThrow();
  });
  it('accepts a receipt with a gate pass', () => {
    expect(() => createGoodsReceiptSchema.parse({ body: { poId: uuid, gatePassId: uuid, items } })).not.toThrow();
  });
});

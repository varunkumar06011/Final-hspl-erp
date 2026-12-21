import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const { stepFind, userFind } = vi.hoisted(() => ({ stepFind: vi.fn(), userFind: vi.fn() }));

vi.mock('../src/config/prisma', () => ({
  prisma: { approvalStep: { findUnique: stepFind }, user: { findUnique: userFind } },
}));

import { approve, reject, ApprovalStateError } from '../src/services/approval.service';
import { errorMiddleware } from '../src/middleware/error';

const step = (over: Record<string, unknown> = {}, workflow: Record<string, unknown> = {}) => ({
  id: 's1',
  workflowId: 'w1',
  stepNumber: 1,
  approverRole: 'PROJECT_HEAD',
  status: 'PENDING',
  workflow: { id: 'w1', entityType: 'PURCHASE_ORDER', entityId: 'po1', projectId: 'p1', status: 'VERIFICATION', approvalPolicy: null, ...workflow },
  ...over,
});

async function refusal(run: () => Promise<unknown>): Promise<ApprovalStateError> {
  const err = await run().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ApprovalStateError);
  return err as ApprovalStateError;
}

describe('approval engine refusals carry a status and a message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userFind.mockResolvedValue({ id: 'u1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [] });
  });

  it('approving a workflow that is already approved is a 409 with the reason (was a 500)', async () => {
    stepFind.mockResolvedValue(step({}, { status: 'APPROVED' }));
    const err = await refusal(() => approve('s1', 'u1'));
    expect(err.status).toBe(409);
    expect(err.message).toBe('Workflow is already approved');
  });

  it('a step that was already decided is a 409', async () => {
    stepFind.mockResolvedValue(step({ status: 'APPROVED' }));
    const err = await refusal(() => approve('s1', 'u1'));
    expect(err.status).toBe(409);
    expect(err.message).toBe('Step already approved');
  });

  it('rejecting an already-rejected workflow is a 409 too', async () => {
    stepFind.mockResolvedValue(step({}, { status: 'REJECTED' }));
    const err = await refusal(() => reject('s1', 'u1', 'no'));
    expect(err.status).toBe(409);
    expect(err.message).toBe('Workflow is already rejected');
  });

  it('an unknown step is a 404 and someone of another role a 403', async () => {
    stepFind.mockResolvedValue(null);
    expect((await refusal(() => approve('missing', 'u1'))).status).toBe(404);

    stepFind.mockResolvedValue(step({ approverRole: 'ADMIN_1' }));
    const err = await refusal(() => approve('s1', 'u1'));
    expect(err.status).toBe(403);
    expect(err.message).toBe('Only ADMIN_1 can approve this step');
  });
});

describe('the error middleware shows these reasons and still hides real failures', () => {
  const run = (err: Error) => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
    errorMiddleware(err as never, {} as Request, res, vi.fn());
    return res;
  };

  it('answers the status and the message of a refused decision', () => {
    const res = run(new ApprovalStateError('Workflow is already approved'));
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Workflow is already approved' }));
  });

  it('keeps answering 500 "Internal server error" for an unexpected error', () => {
    const res = run(new Error('db exploded'));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Internal server error' }));
  });
});

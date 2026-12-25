import { describe, it, expect, vi } from 'vitest';
import { joinLoadingMiddleware, loadsRelations, isJoinRejection } from '../src/config/prisma';

describe('join loading of relations', () => {
  it('detects reads that load relations', () => {
    expect(loadsRelations(undefined)).toBe(false);
    expect(loadsRelations({})).toBe(false);
    expect(loadsRelations({ select: { id: true, name: true } })).toBe(false);
    expect(loadsRelations({ include: { items: true } })).toBe(true);
    expect(loadsRelations({ select: { id: true, vendor: { select: { name: true } } } })).toBe(true);
    expect(loadsRelations({ select: { _count: { select: { items: true } } } })).toBe(true);
  });

  it('adds the join strategy to a read with an include', async () => {
    const next = vi.fn().mockResolvedValue('rows');
    const out = await joinLoadingMiddleware({ model: 'Vendor', action: 'findMany', args: { include: { project: true } } }, next);
    expect(out).toBe('rows');
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].args).toEqual({ include: { project: true }, relationLoadStrategy: 'join' });
  });

  it('leaves writes, plain reads and explicit strategies alone', async () => {
    for (const params of [
      { model: 'Vendor', action: 'create', args: { data: {}, include: { project: true } } },
      { model: 'Vendor', action: 'findMany', args: { where: {} } },
      { model: 'Vendor', action: 'findMany', args: { include: { project: true }, relationLoadStrategy: 'query' } },
      { action: 'queryRaw', args: undefined },
    ]) {
      const next = vi.fn().mockResolvedValue(1);
      await joinLoadingMiddleware(params as never, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBe(params);
    }
  });

  it('runs the original query when Prisma rejects the join form', async () => {
    const rejection = Object.assign(new Error('bad args'), { name: 'PrismaClientValidationError' });
    const next = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValueOnce('fallback rows');
    const params = { model: 'Vendor', action: 'findMany', args: { include: { project: true } } };
    expect(await joinLoadingMiddleware(params, next)).toBe('fallback rows');
    expect(next).toHaveBeenCalledTimes(2);
    expect(next.mock.calls[1][0]).toBe(params);
  });

  it('does not retry other errors (timeouts, connection problems)', async () => {
    const boom = new Error('connection timed out');
    const next = vi.fn().mockRejectedValue(boom);
    await expect(joinLoadingMiddleware({ model: 'Vendor', action: 'findMany', args: { include: { project: true } } }, next)).rejects.toBe(boom);
    expect(next).toHaveBeenCalledTimes(1);
    expect(isJoinRejection(boom)).toBe(false);
    expect(isJoinRejection(new Error('Unknown relationLoadStrategy'))).toBe(true);
  });
});

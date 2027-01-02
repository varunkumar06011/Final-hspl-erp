import { INVESTOR_SESSION_MINUTES, INVESTOR_SIGN_INS_PER_DAY, todayIST } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';

/**
 * Investor sign-ins: INVESTOR_SIGN_INS_PER_DAY a day (India time), each a
 * session of INVESTOR_SESSION_MINUTES, one live at a time. The app token
 * carries the sign-in's id (`sid`); a token without a live one is refused.
 */

export const INVESTOR_LIMIT = {
  error: 'We have detected unusual activity in this account. Please try logging in tomorrow.',
  code: 'INVESTOR_SIGN_INS_USED',
} as const;

export const INVESTOR_SESSION_ENDED = {
  error: 'Your session has ended. Please sign in again.',
  code: 'INVESTOR_SESSION_ENDED',
} as const;

// Every request checks its session: remember a live one briefly (cleared on any sign-in here).
const CACHE_MS = process.env.VITEST ? 0 : 10_000;
const liveUntil = new Map<string, { userId: string; expiresAt: number; checkedAt: number }>();

/** Uses one of today's sign-ins and ends any other session. Null when none is left. */
export async function startInvestorSession(
  userId: string,
  device: string | undefined,
  now: Date = new Date(),
): Promise<{ id: string; expiresAt: Date } | null> {
  const day = todayIST(now);
  const session = await prisma.$transaction(async (tx) => {
    // Two sign-ins at the same moment are counted one after the other.
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
    const [used, extra] = await Promise.all([
      tx.investorSignIn.count({ where: { userId, day, kind: 'SIGN_IN' } }),
      tx.investorSignIn.count({ where: { userId, day, kind: 'EXTRA' } }),
    ]);
    if (used >= INVESTOR_SIGN_INS_PER_DAY + extra) return null;
    await tx.investorSignIn.updateMany({
      where: { userId, kind: 'SIGN_IN', endedAt: null, expiresAt: { gt: now } },
      data: { endedAt: now },
    });
    // They signed in themselves: an older screen can no longer be handed over.
    await tx.investorSignIn.deleteMany({ where: { userId, kind: 'HANDOVER' } });
    const expiresAt = new Date(now.getTime() + INVESTOR_SESSION_MINUTES * 60_000);
    const row = await tx.investorSignIn.create({
      data: { userId, day, device: device?.slice(0, 300) ?? null, createdAt: now, expiresAt },
    });
    return { id: row.id, expiresAt };
  });
  if (session) liveUntil.clear();
  return session;
}

/** True while this sign-in is the investor's current one and its time is not up. */
export async function isInvestorSessionLive(userId: string, sessionId: unknown): Promise<boolean> {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const now = Date.now();
  const hit = liveUntil.get(sessionId);
  if (hit && now - hit.checkedAt < CACHE_MS) return hit.userId === userId && hit.expiresAt > now;
  const row = await prisma.investorSignIn.findFirst({
    where: { id: sessionId, userId, kind: 'SIGN_IN', endedAt: null },
    select: { expiresAt: true },
  });
  const expiresAt = row?.expiresAt?.getTime() ?? 0;
  if (expiresAt <= now) {
    liveUntil.delete(sessionId);
    return false;
  }
  if (CACHE_MS > 0) liveUntil.set(sessionId, { userId, expiresAt, checkedAt: now });
  return true;
}

/**
 * Someone signed in under another role has just been made an investor. The next
 * request from their open screen becomes their first counted session, so they
 * move to the investor view without signing in again.
 */
export async function offerHandover(userId: string, grantedById: string, now: Date = new Date()): Promise<void> {
  await prisma.investorSignIn.deleteMany({ where: { userId, kind: 'HANDOVER' } });
  await prisma.investorSignIn.create({
    data: { userId, grantedById, day: todayIST(now), kind: 'HANDOVER', createdAt: now },
  });
}

/** The session for a token from before the role change; null when there is nothing (left) to hand over. */
export async function takeHandover(
  userId: string,
  device: string | undefined,
  now: Date = new Date(),
): Promise<{ id: string; expiresAt: Date } | null> {
  const expiresAt = new Date(now.getTime() + INVESTOR_SESSION_MINUTES * 60_000);
  // Claimed once, whichever of the screen's requests arrives first; the others find it below.
  await prisma.investorSignIn.updateMany({
    where: { userId, kind: 'HANDOVER' },
    data: { kind: 'SIGN_IN', day: todayIST(now), device: device?.slice(0, 300) ?? null, createdAt: now, expiresAt },
  });
  const row = await prisma.investorSignIn.findFirst({
    where: { userId, kind: 'SIGN_IN', grantedById: { not: null }, endedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, expiresAt: true },
  });
  return row?.expiresAt ? { id: row.id, expiresAt: row.expiresAt } : null;
}

/** One more sign-in today. */
export async function allowExtraSignIn(userId: string, grantedById: string, now: Date = new Date()): Promise<void> {
  await prisma.investorSignIn.create({ data: { userId, grantedById, day: todayIST(now), kind: 'EXTRA', createdAt: now } });
}

/** Every investor login with today's use and the latest sign-ins (super admins only). */
export async function listInvestors(now: Date = new Date()) {
  const day = todayIST(now);
  const users = await prisma.user.findMany({
    where: { role: 'INVESTOR' },
    select: { id: true, name: true, phone: true, isActive: true },
    orderBy: { name: 'asc' },
  });
  return Promise.all(
    users.map(async (u) => {
      const [today, recent] = await Promise.all([
        prisma.investorSignIn.groupBy({ by: ['kind'], where: { userId: u.id, day }, _count: true }),
        prisma.investorSignIn.findMany({
          where: { userId: u.id, kind: 'SIGN_IN' },
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: { id: true, createdAt: true, device: true, expiresAt: true, endedAt: true },
        }),
      ]);
      const count = (kind: string) => today.find((g) => g.kind === kind)?._count ?? 0;
      return {
        ...u,
        usedToday: count('SIGN_IN'),
        allowedToday: INVESTOR_SIGN_INS_PER_DAY + count('EXTRA'),
        signIns: recent.map((r) => ({
          id: r.id,
          at: r.createdAt,
          device: r.device,
          active: !r.endedAt && !!r.expiresAt && r.expiresAt > now,
        })),
      };
    }),
  );
}

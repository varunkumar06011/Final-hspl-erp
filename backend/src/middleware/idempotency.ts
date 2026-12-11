/**
 * With an `Idempotency-Key` header, the same create / pay request sent twice runs once: the
 * second gets the first answer back, or 409 while the first is still running.
 */
import type { NextFunction, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import type { AuthenticatedRequest } from './auth';

const KEEP_MS = 24 * 60 * 60 * 1000;

export async function idempotent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const key = req.header?.('idempotency-key')?.slice(0, 100);
  const userId = req.user?.id;
  if (!key || !userId) {
    next();
    return;
  }
  const route = `${req.method} ${req.baseUrl}${req.path}`;
  try {
    await prisma.idempotencyKey.create({ data: { userId, key, route } });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
      next(err);
      return;
    }
    const first = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (first?.route === route && first.statusCode) {
      res.status(first.statusCode).json(first.response);
      return;
    }
    res.status(409).json({ error: 'This request is already being processed. Please wait a moment and check before trying again.', code: 'REQUEST_IN_PROGRESS' });
    return;
  }

  const json = res.json.bind(res);
  res.json = ((body?: unknown) => {
    // Only a success is remembered; after a refusal the same key may be tried again.
    const done =
      res.statusCode < 300
        ? prisma.idempotencyKey.update({
            where: { userId_key: { userId, key } },
            data: { statusCode: res.statusCode, response: JSON.parse(JSON.stringify(body ?? null)) },
          })
        : prisma.idempotencyKey.delete({ where: { userId_key: { userId, key } } });
    void done.catch((e) => console.error('[Idempotency] could not store the answer:', e));
    void prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_MS) } } }).catch(() => {});
    return json(body);
  }) as Response['json'];
  next();
}

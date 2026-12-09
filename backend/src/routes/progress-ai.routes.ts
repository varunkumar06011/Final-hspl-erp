import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { env } from '../config/env';
import { AssistantProviderError } from '../services/assistant/openai';
import {
  buildEntries,
  cachedProgress,
  fingerprint,
  refreshProgress,
  type ProgressLang,
} from '../services/progress-ai.service';

/**
 * Construction Progress "AI" section: where the work is and what usually comes next,
 * read from the descriptions typed on Site Photos. Read-only for the database; the
 * last answer is kept in memory per project and language.
 */
const router = Router();
router.use(authMiddleware);

const langOf = (v: unknown): ProgressLang => (v === 'te' ? 'te' : 'en');

async function loadEntries(projectId: string): Promise<string[]> {
  const photos = await prisma.sitePhoto.findMany({
    where: { projectId },
    select: { caption: true, zone: true, tag: true, takenAt: true },
    orderBy: { takenAt: 'asc' },
  });
  return buildEntries(photos);
}

const shape = (
  entries: string[],
  cached: ReturnType<typeof cachedProgress>,
  extra: Record<string, unknown> = {},
) => ({
  configured: Boolean(env.OPENAI_API_KEY),
  notes: entries.length,
  result: cached?.result ?? null,
  generatedAt: cached?.generatedAt ?? null,
  // New or changed photo notes since the last answer.
  stale: Boolean(cached) && cached!.fingerprint !== fingerprint(entries),
  ...extra,
});

// GET /progress-ai?lang=en|te : the last answer, if any. Never calls the AI.
router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const entries = await loadEntries(projectId);
    res.json(shape(entries, cachedProgress(projectId, langOf(req.query.lang))));
  } catch (error) {
    next(error);
  }
});

// POST /progress-ai { lang } : ask the AI again (free if nothing changed since the last answer).
router.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { lang } = z.object({ lang: z.enum(['en', 'te']).default('en') }).parse(req.body ?? {});
    const entries = await loadEntries(projectId);
    if (!entries.length) {
      return res.status(400).json({ error: 'Add photos with a description on Site Photos first.' });
    }
    if (!env.OPENAI_API_KEY) {
      return res.status(503).json({ error: 'The AI is not configured on this server.' });
    }
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } });
    const { cached, unchanged } = await refreshProgress(projectId, entries, {
      lang,
      projectName: project?.name ?? 'Construction project',
    });
    res.json(shape(entries, cached, { unchanged }));
  } catch (error) {
    if (error instanceof AssistantProviderError) {
      return res.status(error.status).json({ error: error.message });
    }
    next(error);
  }
});

export default router;

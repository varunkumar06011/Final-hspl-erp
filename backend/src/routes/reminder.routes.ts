import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { validateMiddleware } from '../middleware/validate';
import {
  REMINDER_MODULES,
  ReminderError,
  getHistory,
  getInbox,
  getSummary,
  respond,
  sendReminder,
} from '../services/reminder.service';
import type { PendingModule } from '../services/universal-pending.service';

const router = Router();
router.use(authMiddleware);

const sendSchema = z.object({
  body: z.object({
    module: z.enum(REMINDER_MODULES as [string, ...string[]]),
    id: z.string().min(1).max(100),
    kind: z.enum(['APPROVAL', 'PAYMENT']),
  }),
});

// POST /reminders — nudge whoever has to act on a pending record. Changes nothing on the record.
router.post('/', validateMiddleware(sendSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    const result = await sendReminder(
      requireProjectId(req),
      { id: user.id, name: user.name, role: user.role, extraPermissions: user.directPermissions ?? user.extraPermissions },
      { module: req.body.module as PendingModule, id: req.body.id, kind: req.body.kind },
    );
    res.status(201).json(result);
  } catch (err) {
    if (err instanceof ReminderError) {
      res.status(err.status).json({ error: err.message, code: err.code, nextAllowedAt: err.nextAllowedAt?.toISOString() });
      return;
    }
    next(err);
  }
});

// GET /reminders/summary — last reminder, count and status per record, for the buttons.
router.get('/summary', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json(await getSummary(requireProjectId(req)));
  } catch (err) {
    next(err);
  }
});

// GET /reminders/inbox — my reminders nobody has acknowledged yet.
router.get('/inbox', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await getInbox(requireProjectId(req), req.user!.id) });
  } catch (err) {
    next(err);
  }
});

// GET /reminders/history?module=&id= — every reminder sent for one record.
router.get('/history', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const module = String(req.query.module ?? '');
    const id = String(req.query.id ?? '');
    if (!REMINDER_MODULES.includes(module as PendingModule) || !id) {
      res.status(400).json({ error: 'module and id are required' });
      return;
    }
    res.json({ data: await getHistory(requireProjectId(req), module, id) });
  } catch (err) {
    next(err);
  }
});

for (const [path, how] of [['acknowledge', 'ACKNOWLEDGE'], ['dismiss', 'DISMISS']] as const) {
  router.post(`/:id/${path}`, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const ok = await respond(req.user!.id, req.params.id, how);
      if (!ok) {
        res.status(404).json({ error: 'Reminder not found' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });
}

export default router;

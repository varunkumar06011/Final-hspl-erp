import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getPending } from '../services/pending.service';
import { COLUMN_FILTERS, SORT_FIELDS, getPendingTable } from '../services/pending-table.service';

const router = Router();

// GET /api/pending — everything still waiting in the current project. Read-only,
// open to every signed-in user; each stage is filtered by what they may see.
router.get('/', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    res.json({ data: await getPending(requireProjectId(req), { role: user.role, extraPermissions: user.extraPermissions, moduleAccess: user.moduleAccess }) });
  } catch (error) {
    next(error);
  }
});

const text = z.string().max(200);
const tableQuery = z.object({
  pendingOn: z.array(text).max(100).optional(),
  requestedBy: z.array(text).max(100).optional(),
  module: z.array(z.enum(['MPR', 'PO', 'PAYMENT'])).max(3).optional(),
  pendingType: z.enum(['APPROVAL', 'PAYMENT']).optional(),
  flag: z.array(z.enum(['GREEN', 'YELLOW', 'ORANGE', 'RED', 'NONE'])).max(5).optional(),
  status: z.array(z.enum(['PENDING_APPROVAL', 'APPROVED_UNPAID', 'AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'PAID', 'PAYMENT_RETURNED', 'REPAYMENT_INITIATED'])).max(7).optional(),
  vendor: z.array(text).max(100).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  minDays: z.number().int().min(0).max(100000).optional(),
  maxDays: z.number().int().min(0).max(100000).optional(),
  q: text.optional(),
  columns: z.record(z.enum(COLUMN_FILTERS), text).optional(),
  sort: z.enum(SORT_FIELDS).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100000).optional(),
  pageSize: z.number().int().min(1).max(200).optional(),
  focus: z.string().max(120).optional(),
});

// GET /api/pending/table?query=<json> — the same records as a table: who each is pending on, who requested it,
// filtered, sorted and paged on the server. Read-only; each row is visible by the same rule as GET /pending.
router.get('/table', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    let raw: unknown = {};
    if (typeof req.query.query === 'string' && req.query.query) {
      try {
        raw = JSON.parse(req.query.query);
      } catch {
        res.status(400).json({ error: 'query must be JSON' });
        return;
      }
    }
    const parsed = tableQuery.safeParse(raw);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid filters', details: parsed.error.flatten() });
      return;
    }
    const user = req.user!;
    res.json(await getPendingTable(requireProjectId(req), { role: user.role, extraPermissions: user.extraPermissions, moduleAccess: user.moduleAccess }, parsed.data));
  } catch (error) {
    next(error);
  }
});

export default router;

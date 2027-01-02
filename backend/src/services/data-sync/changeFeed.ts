import { SocketEvents, type DataChangePayload } from '@hospital-erp/shared';
import { prisma } from '../../config/prisma';
import { emitToProject } from '../../socket';
import { currentSyncContext } from './context';
import { LEDGER_NAME_MIRRORS, mirrorForLinkType, mirrorForModel } from './mirrors';

/**
 * Unified data sync (server half).
 *
 * Every write that goes through Prisma, from any route, service, scheduler or
 * the Miko assistant, passes this one hook. It does two things:
 *
 *  1. Keeps mirrored copies of a field in step (`mirrors.ts`), e.g. a vendor
 *     renamed anywhere renames its ledger, and a ledger renamed in Accounts
 *     renames the vendor.
 *  2. Tells every connected user of the project what changed
 *     (`SocketEvents.DATA_CHANGED`). The client (`useDataSync`) refetches
 *     whatever it is showing that depends on those tables, so a correction
 *     made on one screen shows up on every other screen, for every user.
 *
 * Events are batched (one message per burst of writes) and held back while a
 * database transaction is still open, so a screen never refetches data that is
 * not committed yet. Nothing here can fail a write: all errors are swallowed.
 */

const WRITE_ACTIONS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const SINGLE_ROW_ACTIONS = new Set(['create', 'update', 'upsert', 'delete']);

/** Tables whose writes carry no business meaning for other screens (or have their own live channel). */
export const DATA_SYNC_EXCLUDED_MODELS = new Set([
  'AuditLog',
  'PushSubscription',
  'AppNotification', // has its own `notification` socket event
  'AssistantAction',
  'InvestorSignIn',
  'FileFingerprint',
  'ProofNumber',
  'IdempotencyKey',
  'PhotoUpload', // the Attachment / SitePhoto row it points at already notifies
  // Chat has its own socket events (chat:message etc.).
  'ChatConversation',
  'ChatMember',
  'ChatMessage',
  'ChatAttachment',
]);

const FLUSH_DELAY_MS = 350;
/** After a transaction ends, tell clients quickly. */
const POST_TRANSACTION_DELAY_MS = 60;
/** Never hold a batch back longer than this because of a long transaction. */
const MAX_HOLD_MS = 5000;
const MAX_IDS_PER_MODEL = 50;

interface ModelBatch {
  ids: Set<string>;
  actions: Set<string>;
}
interface ProjectBatch {
  models: Map<string, ModelBatch>;
  by: string | null;
  firstAt: number;
}

const batches = new Map<string, ProjectBatch>();
/** Mirror reconciliations waiting for the next flush: `direction:id` -> task. */
const mirrorTasks = new Map<string, () => Promise<void>>();
let timer: NodeJS.Timeout | null = null;
let timerDue = 0;
let openTransactions = 0;
let hooked = false;

interface WriteParams {
  model?: string;
  action: string;
  args?: { where?: { id?: unknown }; data?: Record<string, unknown> };
}
type WriteMiddleware = (params: WriteParams, next: (p: WriteParams) => Promise<unknown>) => Promise<unknown>;

function schedule(delay: number): void {
  const due = Date.now() + delay;
  if (timer && timerDue <= due) return;
  if (timer) clearTimeout(timer);
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, delay);
  timer.unref?.();
}

/** Records one write. Exported for tests. */
export function recordChange(
  projectId: string,
  model: string,
  action: string,
  id: string | undefined,
  by: string | null,
): void {
  let batch = batches.get(projectId);
  if (!batch) {
    batch = { models: new Map(), by, firstAt: Date.now() };
    batches.set(projectId, batch);
  }
  // A burst touched by several users has no single author.
  if (batch.by !== by) batch.by = null;
  let m = batch.models.get(model);
  if (!m) {
    m = { ids: new Set(), actions: new Set() };
    batch.models.set(model, m);
  }
  m.actions.add(action);
  if (id && m.ids.size < MAX_IDS_PER_MODEL) m.ids.add(id);
  schedule(FLUSH_DELAY_MS);
}

/** Sends what has been collected. Exported for tests. */
export async function flush(): Promise<void> {
  // A transaction in flight may hold uncommitted rows: wait, but not forever.
  if (openTransactions > 0) {
    const oldest = Math.min(...[...batches.values()].map((b) => b.firstAt), Date.now());
    if (Date.now() - oldest < MAX_HOLD_MS) {
      schedule(FLUSH_DELAY_MS);
      return;
    }
  }

  const tasks = [...mirrorTasks.values()];
  mirrorTasks.clear();
  for (const task of tasks) {
    try {
      await task();
    } catch (err) {
      console.error('[DataSync] mirror failed:', err instanceof Error ? err.message : err);
    }
  }

  const ready = [...batches.entries()];
  batches.clear();
  for (const [projectId, batch] of ready) {
    const payload: DataChangePayload = {
      changes: [...batch.models.entries()].map(([model, m]) => ({
        model,
        ids: [...m.ids],
        actions: [...m.actions],
      })),
      by: batch.by,
      at: Date.now(),
    };
    try {
      emitToProject(projectId, SocketEvents.DATA_CHANGED, payload);
    } catch {
      /* best-effort */
    }
  }
}

// ── mirrors ────────────────────────────────────────────────────────────────

interface MirrorClient {
  vendor: Delegate;
  cashAccount: Delegate;
  ownerAccount: Delegate;
  ledger: {
    findUnique: (a: unknown) => Promise<{ id: string; name: string; linkedEntityType: string | null; linkedEntityId: string | null; projectId?: string } | null>;
    findMany: (a: unknown) => Promise<{ id: string; name: string; projectId: string }[]>;
    updateMany: (a: unknown) => Promise<unknown>;
  };
  auditLog: { create: (a: unknown) => Promise<unknown> };
}
/** Records a change that was made to a related record because another record was edited. */
async function auditCascade(
  who: { projectId: string | null; userId: string | null } | undefined,
  entityType: string,
  entityId: string,
  projectId: string | null,
  oldValue: Record<string, unknown>,
  newValue: Record<string, unknown>,
): Promise<void> {
  if (!who?.userId) return; // background change with no acting user: nothing to attribute
  const db = prisma as unknown as MirrorClient;
  await db.auditLog.create({
    data: { userId: who.userId, action: 'UPDATE', entityType, entityId, projectId: projectId ?? who.projectId, oldValue, newValue },
  });
}

interface Delegate {
  findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
  updateMany: (a: unknown) => Promise<unknown>;
}

/** Entity -> ledger: the ledger takes the entity's current (committed) name. */
function queueEntityToLedger(model: string, id: string): void {
  const mirror = mirrorForModel(model);
  if (!mirror) return;
  const who = currentSyncContext();
  mirrorTasks.set(`E>L:${model}:${id}`, async () => {
    const db = prisma as unknown as MirrorClient;
    const row = await db[mirror.delegate].findUnique({ where: { id }, select: { [mirror.field]: true } });
    const name = typeof row?.[mirror.field] === 'string' ? (row[mirror.field] as string).trim() : '';
    if (!name) return;
    const where = { linkedEntityType: mirror.linkType, linkedEntityId: id, deletedAt: null, name: { not: name } };
    const stale = await db.ledger.findMany({ where, select: { id: true, name: true, projectId: true } });
    if (stale.length === 0) return;
    await db.ledger.updateMany({ where, data: { name } });
    for (const l of stale) {
      await auditCascade(who, 'LEDGER', l.id, l.projectId, { name: l.name }, { name, changedBecause: `${model} ${id} renamed`, sourceModule: model });
    }
  });
}

/** Ledger -> entity: a linked ledger renamed in Accounts renames what it belongs to. */
function queueLedgerToEntity(ledgerId: string): void {
  const who = currentSyncContext();
  mirrorTasks.set(`L>E:${ledgerId}`, async () => {
    const db = prisma as unknown as MirrorClient;
    const ledger = await db.ledger.findUnique({
      where: { id: ledgerId },
      select: { id: true, name: true, linkedEntityType: true, linkedEntityId: true, projectId: true },
    });
    if (!ledger?.linkedEntityId) return;
    const mirror = mirrorForLinkType(ledger.linkedEntityType);
    if (!mirror) return;
    const name = ledger.name.trim();
    if (!name) return;
    const before = await db[mirror.delegate].findUnique({ where: { id: ledger.linkedEntityId }, select: { [mirror.field]: true } });
    const was = before?.[mirror.field];
    if (was === undefined || was === name) return;
    await db[mirror.delegate].updateMany({
      where: { id: ledger.linkedEntityId, [mirror.field]: { not: name } },
      data: { [mirror.field]: name },
    });
    await auditCascade(who, mirror.model.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase(), ledger.linkedEntityId, ledger.projectId ?? null,
      { [mirror.field]: was }, { [mirror.field]: name, changedBecause: `Ledger ${ledgerId} renamed`, sourceModule: 'Ledger' });
  });
}

function queueMirrors(params: WriteParams, result: unknown): void {
  const model = params.model;
  if (!model || (params.action !== 'update' && params.action !== 'upsert')) return;
  const id = (result as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') return;
  const data = params.args?.data;
  if (!data) return;

  const mirror = mirrorForModel(model);
  if (mirror && mirror.field in data) queueEntityToLedger(model, id);

  if (model === 'Ledger' && 'name' in data) queueLedgerToEntity(id);
}

// ── hook ───────────────────────────────────────────────────────────────────

/** Installs the hook on the shared Prisma client. Safe to call twice. */
export function startDataSync(): void {
  if (hooked) return;
  const client = prisma as unknown as {
    $use?: (fn: WriteMiddleware) => void;
    $transaction?: (...args: unknown[]) => Promise<unknown>;
  };
  if (typeof client.$use !== 'function') return;
  hooked = true;

  const transaction = client.$transaction;
  if (typeof transaction === 'function') {
    client.$transaction = async (...args: unknown[]) => {
      openTransactions += 1;
      try {
        return await transaction.apply(client, args);
      } finally {
        openTransactions = Math.max(0, openTransactions - 1);
        if (batches.size > 0 || mirrorTasks.size > 0) schedule(POST_TRANSACTION_DELAY_MS);
      }
    };
  }

  client.$use(async (params, next) => {
    const result = await next(params);
    try {
      const model = params.model;
      if (!model || !WRITE_ACTIONS.has(params.action) || DATA_SYNC_EXCLUDED_MODELS.has(model)) return result;

      const ctx = currentSyncContext();
      const row = SINGLE_ROW_ACTIONS.has(params.action) ? (result as { id?: unknown; projectId?: unknown } | null) : null;
      const projectId =
        ctx?.projectId ?? (typeof row?.projectId === 'string' ? row.projectId : null);
      if (!projectId) return result;

      const rowId = typeof row?.id === 'string' ? row.id : typeof params.args?.where?.id === 'string' ? params.args.where.id : undefined;
      recordChange(projectId, model, params.action, rowId, ctx?.userId ?? null);
      queueMirrors(params, result);
    } catch {
      /* never fail a write because of sync bookkeeping */
    }
    return result;
  });
}

/** Test helper. */
export function resetDataSyncForTests(): void {
  batches.clear();
  mirrorTasks.clear();
  if (timer) clearTimeout(timer);
  timer = null;
  timerDue = 0;
  openTransactions = 0;
  hooked = false;
}

export { LEDGER_NAME_MIRRORS };

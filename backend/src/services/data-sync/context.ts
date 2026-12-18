import { AsyncLocalStorage } from 'async_hooks';

/**
 * Who is writing, and in which project. Set once by `authMiddleware`, read by the
 * change feed (`changeFeed.ts`) so every database write made while handling a
 * request is attributed to the right project and user without any route having
 * to pass them along. Kept dependency-free so the auth middleware can import it.
 */
export interface SyncContext {
  projectId: string | null;
  userId: string | null;
}

const storage = new AsyncLocalStorage<SyncContext>();

/** Binds the rest of this request's async chain to `ctx`. */
export function enterSyncContext(ctx: SyncContext): void {
  storage.enterWith(ctx);
}

export function currentSyncContext(): SyncContext | undefined {
  return storage.getStore();
}

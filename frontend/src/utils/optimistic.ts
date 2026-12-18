import { useCallback } from 'react';
import { useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { extractErrorMessage } from '../config/api';
import { useToast } from '../components/ToastProvider';
import { isRefreshable, rootsForModels } from './entitySync';

/**
 * Optimistic updates for list caches: the screen changes the moment the user
 * clicks, the request runs behind it, and a refused request puts the cache back.
 *
 *   onMutate: (vars) => optimistic(queryClient, ['/issues'], patchRow(vars.id, { status: 'CLOSED' })),
 *   onError: (err, _vars, snapshot) => { rollback(queryClient, snapshot); setError(...) },
 *   onSettled: () => queryClient.invalidateQueries({ queryKey: ['/issues'] }),
 *
 * List caches are either a plain array or `{ data: Row[], pagination }`; any other
 * cache under the same key (a detail record, a summary) is left untouched.
 */

/** Set on a row the server has not confirmed yet: dimmed and not clickable (index.css). */
export const PENDING = '__pending';

type Row = Record<string, unknown>;
/** `activeOnly`: touch only lists on screen now (the rest refetch when next shown). */
type RowsFn = ((rows: Row[]) => Row[]) & { activeOnly?: boolean };
export type Snapshot = [QueryKey, unknown][];

function mapRows(data: unknown, fn: RowsFn): unknown {
  if (Array.isArray(data)) return fn(data as Row[]);
  const list = (data as { data?: unknown } | null | undefined)?.data;
  if (Array.isArray(list)) return { ...(data as object), data: fn(list as Row[]) };
  return data;
}

/**
 * Concurrency guard. Every optimistic write bumps a per-query version. A snapshot
 * remembers the versions it saw; if a NEWER optimistic write touched the same query
 * since, restoring this snapshot would wipe that newer change (rapid repeated clicks,
 * two edits in flight), so rollback refetches the authoritative copy instead.
 */
const versions = new Map<string, number>();
const snapshotVersions = new WeakMap<Snapshot, Map<string, number>>();
const keyId = (queryKey: QueryKey) => JSON.stringify(queryKey);

function bump(snapshot: Snapshot): void {
  const seen = new Map<string, number>();
  for (const [queryKey] of snapshot) {
    const id = keyId(queryKey);
    const next = (versions.get(id) ?? 0) + 1;
    versions.set(id, next);
    seen.set(id, next);
  }
  snapshotVersions.set(snapshot, seen);
}

/** Apply `fn` to every list cached under `keys` (prefix match); returns what to roll back to. */
export async function optimistic(qc: QueryClient, keys: QueryKey | QueryKey[], fn: RowsFn): Promise<Snapshot> {
  const list = (Array.isArray(keys[0]) ? keys : [keys]) as QueryKey[];
  await Promise.all(list.map((queryKey) => qc.cancelQueries({ queryKey })));
  const filters = (queryKey: QueryKey) => ({ queryKey, ...(fn.activeOnly && { type: 'active' as const }) });
  const snapshot = list.flatMap((queryKey) => qc.getQueriesData(filters(queryKey)));
  bump(snapshot);
  list.forEach((queryKey) => qc.setQueriesData(filters(queryKey), (old: unknown) => mapRows(old, fn)));
  return snapshot;
}

/**
 * Cross-module variant (unified data sync): patch the row with this id in EVERY cached
 * list/detail of the connected group of `models` (e.g. a vendor rename shows on POs,
 * invoices and ledgers at once). Ids are unique, so only the matching row changes.
 * Rollback restores every touched cache; `onSettled` should call `refreshForModels`
 * (the app's api-write event already does this after a successful save).
 */
export async function optimisticShared(qc: QueryClient, models: string[], id: unknown, patch: Row): Promise<Snapshot> {
  const roots = rootsForModels(models);
  const predicate = (q: { queryKey: QueryKey }) => isRefreshable(q as never, roots);
  await qc.cancelQueries({ predicate });
  const patchOne = (o: unknown) => (o && typeof o === 'object' && (o as Row).id === id ? { ...(o as Row), ...patch } : o);
  const fn: RowsFn = (rows) => rows.map((r) => (r.id === id ? { ...r, ...patch, [PENDING]: true } : r));
  const snapshot = qc.getQueriesData({ predicate });
  bump(snapshot);
  qc.setQueriesData({ predicate }, (old: unknown) => {
    const mapped = mapRows(old, fn);
    return mapped !== old ? mapped : patchOne(old);
  });
  return snapshot;
}

/** Put the caches back as they were before `optimistic` (pass the onError context). */
export function rollback(qc: QueryClient, snapshot: Snapshot | undefined): void {
  if (!snapshot) return;
  const seen = snapshotVersions.get(snapshot);
  for (const [queryKey, data] of snapshot) {
    const id = keyId(queryKey);
    if (seen && (versions.get(id) ?? 0) > (seen.get(id) ?? 0)) {
      // A newer optimistic change is on this cache: do not overwrite it, take the server's copy.
      void qc.invalidateQueries({ queryKey, exact: true });
    } else {
      qc.setQueryData(queryKey, data);
    }
  }
}

/** Change one row in place (marked pending until the refetch replaces it). */
export const patchRow =
  (id: unknown, patch: Row): RowsFn =>
  (rows) =>
    rows.map((r) => (r.id === id ? { ...r, ...patch, [PENDING]: true } : r));

/** Take one row out of the list. */
export const removeRow =
  (id: unknown): RowsFn =>
  (rows) =>
    rows.filter((r) => r.id !== id);

/**
 * Show a new row until the server's copy arrives: at the top (newest-first lists) or at
 * the end (oldest-first, e.g. comments). Only lists on screen get it, so a picker's
 * cached list elsewhere never offers a record that does not exist yet.
 */
export const insertRow = (row: Row, at: 'start' | 'end' = 'start'): RowsFn =>
  Object.assign(
    (rows: Row[]) => {
      const added = { createdAt: new Date().toISOString(), ...row, id: `pending-${Date.now()}`, [PENDING]: true };
      return at === 'end' ? [...rows, added] : [added, ...rows];
    },
    { activeOnly: true },
  );

/** Spread on a row element so a pending row is dimmed and inert. */
export const pendingProps = (row: unknown) =>
  (row as Row | null)?.[PENDING] ? { 'data-pending': 'true', 'aria-busy': true } : {};

/**
 * The same, bound to this screen: `apply` in onMutate, `undo` in onError (puts the
 * caches back and tells the user the save failed, with the server's reason), or
 * `restore` when a reopened dialog shows the error instead.
 */
export function useOptimistic() {
  const qc = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation();
  const apply = useCallback((keys: QueryKey | QueryKey[], fn: RowsFn) => optimistic(qc, keys, fn), [qc]);
  /** `retry`: when given, the error toast offers a Retry button that re-runs the save. */
  const undo = useCallback(
    (snapshot: Snapshot | undefined, err: unknown, retry?: () => void) => {
      rollback(qc, snapshot);
      toast.error(
        t('optimistic.notSaved', { error: extractErrorMessage(err) }),
        retry ? { label: t('optimistic.retry'), onClick: retry } : undefined,
      );
    },
    [qc, toast, t],
  );
  /** Roll back without the toast, for a dialog that reopens and shows the error itself. */
  const restore = useCallback((snapshot: Snapshot | undefined) => rollback(qc, snapshot), [qc]);
  return { apply, undo, restore };
}

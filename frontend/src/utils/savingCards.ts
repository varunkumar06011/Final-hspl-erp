import { useCallback, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';

/** What a "Saving…" card shows for a record that has been sent but not yet confirmed by the server. */
export interface SavingCardData {
  id: string;
  /** Short facts, e.g. the vendor or payee. */
  heading?: string;
  /** Small outlined tags, e.g. the kind of record or its status. */
  chips?: string[];
  /** One caption per line (description, amount, number...). */
  lines?: string[];
}

/**
 * "Saving…" cards for creates that close their dialog the moment the button is pressed.
 * They live in page state, NOT in the query cache: any refetch (another save, a sync event) replaces
 * the cache and would make the request vanish from the screen while it is still being saved.
 *
 *   onMutate:  const id = saving.add({ heading, lines }); return { id };
 *   onError:   saving.remove(ctx.id)            // and reopen the form with the reason
 *   onSettled: saving.removeAfter(ctx.id, queryClient.invalidateQueries({ queryKey }))
 */
export function useSavingCards() {
  const [cards, setCards] = useState<SavingCardData[]>([]);
  const add = useCallback((data: Omit<SavingCardData, 'id'>) => {
    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setCards((rows) => [{ id, ...data }, ...rows]);
    return id;
  }, []);
  const remove = useCallback((id?: string | null) => {
    if (id) setCards((rows) => rows.filter((r) => r.id !== id));
  }, []);
  /** A card leaves only once the refreshed list is in, so a record never disappears and then reappears. */
  const removeAfter = useCallback(
    (id: string | null | undefined, refreshed: Promise<unknown>) => {
      void refreshed.then(() => remove(id), () => remove(id));
    },
    [remove],
  );
  return { cards, add, remove, removeAfter };
}

/** The name of a vendor already loaded somewhere on screen (best effort, for the "Saving…" card only). */
export function cachedVendorName(qc: QueryClient, vendorId: string | null | undefined): string | null {
  if (!vendorId) return null;
  for (const [, cached] of qc.getQueriesData<unknown>({ queryKey: ['/vendors'] })) {
    const list = Array.isArray(cached) ? cached : (cached as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(list)) continue;
    const hit = (list as { id?: string; name?: string }[]).find((v) => v?.id === vendorId);
    if (hit?.name) return hit.name;
  }
  return null;
}

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SocketEvents, type DataChangePayload } from '@hospital-erp/shared';
import { useAuthStore } from '../stores/authStore';
import { getSocket } from './usePresence';
import { refreshForModels, modelsForApiPath } from '../utils/entitySync';

const DEBOUNCE_MS = 250;
/**
 * Other people's saves refresh this screen at most once per this long (and not at all while the tab is
 * hidden). Each refresh refetches every on-screen query; with many people saving all day, refreshing on
 * every single save sent ~100 requests a minute per person and the server's limiter answered 429.
 */
const REMOTE_MIN_GAP_MS = 30_000;

export function useDataSync(): void {
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let off: (() => void) | undefined;
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastFlushAt = 0;
    let hasLocal = false;

    const flushNow = () => {
      timer = null;
      lastFlushAt = Date.now();
      hasLocal = false;
      const batch = [...pending];
      pending.clear();
      refreshForModels(queryClient, batch);
    };
    const schedule = () => {
      if (pending.size === 0) return;
      if (document.hidden && !hasLocal) return; // refreshed when the tab is shown again
      if (timer) {
        if (!hasLocal) return;
        clearTimeout(timer); // our own save pulls a waiting refresh forward
      }
      const wait = hasLocal ? DEBOUNCE_MS : Math.max(DEBOUNCE_MS, lastFlushAt + REMOTE_MIN_GAP_MS - Date.now());
      timer = setTimeout(flushNow, wait);
    };
    const queue = (models: string[], local = false) => {
      models.forEach((m) => pending.add(m));
      if (local) hasLocal = true;
      schedule();
    };
    const onVisible = () => {
      if (!document.hidden) schedule();
    };
    document.addEventListener('visibilitychange', onVisible);

    // Our own writes: refresh immediately, whatever the socket is doing.
    const onLocalWrite = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (typeof path === 'string') queue(modelsForApiPath(path), true);
    };
    window.addEventListener('app:api-write', onLocalWrite);

    // Everyone else's writes (and ours, once more, from the server's own view).
    void getSocket().then((s) => {
      if (cancelled || !s) return;
      const onChanged = (p: DataChangePayload) => queue((p?.changes ?? []).map((c) => c.model));
      s.on(SocketEvents.DATA_CHANGED, onChanged);
      // After a dropped connection we may have missed events: refresh all of it.
      const onReconnect = () => queue(['*unknown*']);
      s.io.on('reconnect', onReconnect);
      off = () => {
        s.off(SocketEvents.DATA_CHANGED, onChanged);
        s.io.off('reconnect', onReconnect);
      };
    });

    return () => {
      cancelled = true;
      off?.();
      window.removeEventListener('app:api-write', onLocalWrite);
      document.removeEventListener('visibilitychange', onVisible);
      if (timer) clearTimeout(timer);
    };
  }, [userId, queryClient]);
}

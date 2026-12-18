import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SocketEvents, type DataChangePayload } from '@hospital-erp/shared';
import { useAuthStore } from '../stores/authStore';
import { getSocket } from './usePresence';
import { refreshForModels, modelsForApiPath } from '../utils/entitySync';

const DEBOUNCE_MS = 250;

/**
 * Mounted once in the app shell. Whatever anyone saves, on any screen, the
 * server broadcasts which tables changed and every open screen that shows
 * related data refetches (see `utils/entitySync.ts`). Our own saves also refresh
 * their whole group at once (the `app:api-write` event from `config/api.ts`), so
 * the screen we are on never waits for the broadcast or depends on the socket.
 */
export function useDataSync(): void {
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let off: (() => void) | undefined;
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const queue = (models: string[]) => {
      models.forEach((m) => pending.add(m));
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const batch = [...pending];
        pending.clear();
        refreshForModels(queryClient, batch);
      }, DEBOUNCE_MS);
    };

    // Our own writes: refresh immediately, whatever the socket is doing.
    const onLocalWrite = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (typeof path === 'string') queue(modelsForApiPath(path));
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
      if (timer) clearTimeout(timer);
    };
  }, [userId, queryClient]);
}

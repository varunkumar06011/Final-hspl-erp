import { useCallback, useState } from 'react';
import api, { extractErrorMessage } from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { resetClientState } from '../utils/sessionCleanup';
import { isNative } from '../config/appConfig';

/** Wipes everything cached for the session and loads the app afresh, so nothing of the old view survives. */
export function reloadAt(landing: string): void {
  resetClientState();
  if (isNative) {
    // HashRouter app: stay on the same document, go to the landing page, reload.
    window.location.hash = `#${landing}`;
    window.location.reload();
  } else {
    window.location.assign(landing);
  }
}

/**
 * Moves the signed-in user to another project. The backend re-issues the session
 * token with the new project; we then wipe everything cached for the old project
 * and do a full reload so no screen, query or socket can still hold old-project data.
 * `landing` is the page to open after the reload (default: home).
 */
export function useSwitchProject() {
  const { setToken, setUser } = useAuthStore();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState('');

  const switchTo = useCallback(
    async (projectId: string, landing = '/'): Promise<boolean> => {
      setSwitching(true);
      setError('');
      try {
        const res = await api.post('/auth/switch-project', { projectId });
        setToken(res.data.token);
        setUser(res.data.user);
        reloadAt(landing);
        return true;
      } catch (err: unknown) {
        setError(extractErrorMessage(err));
        setSwitching(false);
        return false;
      }
    },
    [setToken, setUser],
  );

  return { switchTo, switching, error, clearError: () => setError('') };
}

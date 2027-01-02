import { useEffect } from 'react';
import { isInvestorRole } from '@hospital-erp/shared';
import { useAuthStore } from '../stores/authStore';
import { noteSessionEnded } from '../utils/loginNotice';

/** When the signed-in token stops working, in ms, or null when it cannot be read. */
function tokenExpiry(token: string | null): number | null {
  try {
    const payload = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const exp = (JSON.parse(atob(payload)) as { exp?: number }).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Closes an investor's screen the moment their session is over, even if nothing is clicked. */
export function useInvestorSession(): void {
  const investor = useAuthStore((s) => isInvestorRole(s.user?.role));
  const token = useAuthStore((s) => s.token);
  const logout = useAuthStore((s) => s.logout);

  useEffect(() => {
    const expiry = investor ? tokenExpiry(token) : null;
    if (expiry === null) return;
    const end = () => {
      if (Date.now() < expiry) return;
      noteSessionEnded();
      logout();
    };
    end();
    const timer = setTimeout(end, Math.max(0, expiry - Date.now()) + 50);
    // Timers sleep with the phone: check again when the screen comes back.
    document.addEventListener('visibilitychange', end);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', end);
    };
  }, [investor, token, logout]);
}

const KEY = 'sessionEnded';

/** Remembers, for the login page, that the last session was closed by the server's time limit. */
export function noteSessionEnded(): void {
  try { sessionStorage.setItem(KEY, '1'); } catch { /* storage unavailable */ }
}

export function sessionEndedNoted(): boolean {
  try { return sessionStorage.getItem(KEY) === '1'; } catch { return false; }
}

export function clearSessionEnded(): void {
  try { sessionStorage.removeItem(KEY); } catch { /* storage unavailable */ }
}

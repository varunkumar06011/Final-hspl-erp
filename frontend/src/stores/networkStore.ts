import { create } from 'zustand';

interface NetworkState {
  /** Set when an API request fails due to a network error (no response). */
  apiNetworkError: boolean;
  setApiNetworkError: (value: boolean) => void;
  clearApiNetworkError: () => void;
  /** Set (epoch ms) while the server asked us to wait because of too many requests (HTTP 429). */
  busyUntil: number;
  setBusyUntil: (at: number) => void;
}

export const useNetworkStore = create<NetworkState>((set) => ({
  apiNetworkError: false,
  setApiNetworkError: (value) => set({ apiNetworkError: value }),
  clearApiNetworkError: () => set({ apiNetworkError: false }),
  busyUntil: 0,
  setBusyUntil: (at) => set({ busyUntil: at }),
}));

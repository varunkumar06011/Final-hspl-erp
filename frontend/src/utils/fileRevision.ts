import { create } from 'zustand';

/** Goes up whenever a stored file is changed (an image rotated), so pictures already on screen are fetched again. */
export const useFileRevision = create<{ revision: number; bump: () => void }>((set) => ({
  revision: 0,
  bump: () => set((s) => ({ revision: s.revision + 1 })),
}));

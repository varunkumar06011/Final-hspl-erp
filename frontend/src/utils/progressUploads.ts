import { create } from 'zustand';
import api, { extractErrorMessage } from '../config/api';
import { queryClient } from '../config/queryClient';
import { indiaDay } from './indiaDay';

/**
 * The Construction Progress upload queue. Photos are shrunk in the browser (about 1600 px
 * JPEG, a phone photo of 6 MB becomes ~400 KB), then sent a few at a time. The queue lives
 * outside any page, so it keeps going while the user moves around the app.
 */
export const MAX_ORIGINAL_BYTES = 30 * 1024 * 1024;
export const MAX_PER_BATCH = 500;
const CONCURRENCY = 3;
const MAX_SIDE = 1600;
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp'];

export type UploadState = 'queued' | 'uploading' | 'done' | 'failed';
export interface UploadJob {
  id: number;
  file: File;
  state: UploadState;
  error?: string;
  stageId: string | null;
  itemId: string | null;
  /** What the uploader wrote; its words file the photo under a matching stage / item. */
  caption: string;
  /** Only the first photo of a batch sends a notification. */
  quiet: boolean;
}

interface Store {
  jobs: UploadJob[];
  add: (files: File[], filing: { stageId: string | null; itemId: string | null; caption?: string }) => { added: number; refused: number };
  retryFailed: () => void;
  clearFinished: () => void;
}

export const isAcceptedPhoto = (f: File) => ACCEPTED.includes(f.type) && f.size <= MAX_ORIGINAL_BYTES;


/** Shrinks a photo; if the browser cannot, the original goes up as it is. */
export async function shrinkPhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1_500_000 && file.type === 'image/jpeg') {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

let nextId = 1;
let running = 0;

export const useProgressUploads = create<Store>((set, get) => {
  const patch = (id: number, change: Partial<UploadJob>) =>
    set((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...change } : j)) }));

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: ['/progress-stages'] });
      void queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
    }, 1500);
  };

  const run = async (job: UploadJob) => {
    patch(job.id, { state: 'uploading', error: undefined });
    try {
      const blob = await shrinkPhoto(job.file);
      const form = new FormData();
      form.append('file', blob, job.file.name.replace(/\.\w+$/, '') + (blob === job.file ? job.file.name.match(/\.\w+$/)?.[0] ?? '.jpg' : '.jpg'));
      if (job.stageId) form.append('stageId', job.stageId);
      if (job.itemId) form.append('itemId', job.itemId);
      if (job.caption) form.append('caption', job.caption);
      if (job.quiet) form.append('quiet', 'true');
      // The photo's own date (when the phone saved it); today is left to the server.
      const taken = job.file.lastModified ? new Date(job.file.lastModified) : null;
      if (taken && indiaDay(taken) < indiaDay(new Date())) form.append('takenAt', taken.toISOString());
      await api.post('/progress-photos/upload', form, { headers: { 'Content-Type': 'multipart/form-data' } });
      patch(job.id, { state: 'done' });
    } catch (err) {
      patch(job.id, { state: 'failed', error: extractErrorMessage(err) });
    }
  };

  const pump = () => {
    while (running < CONCURRENCY) {
      const next = get().jobs.find((j) => j.state === 'queued');
      if (!next) break;
      // Mark it before the async start so the next loop turn does not pick it again.
      patch(next.id, { state: 'uploading' });
      running += 1;
      void run(next).finally(() => {
        running -= 1;
        refreshSoon();
        pump();
      });
    }
  };

  return {
    jobs: [],
    add: (files, filing) => {
      const ok = files.filter(isAcceptedPhoto).slice(0, MAX_PER_BATCH);
      const jobs = ok.map<UploadJob>((file, i) => ({ id: nextId++, file, state: 'queued', stageId: filing.stageId, itemId: filing.itemId, caption: filing.caption?.trim() ?? '', quiet: i > 0 }));
      set((s) => ({ jobs: [...s.jobs, ...jobs] }));
      pump();
      return { added: ok.length, refused: files.length - ok.length };
    },
    retryFailed: () => {
      set((s) => ({ jobs: s.jobs.map((j) => (j.state === 'failed' ? { ...j, state: 'queued' as const, quiet: true } : j)) }));
      pump();
    },
    clearFinished: () => set((s) => ({ jobs: s.jobs.filter((j) => j.state === 'queued' || j.state === 'uploading') })),
  };
});

// Closing the tab while photos are still going up would lose them.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (useProgressUploads.getState().jobs.some((j) => j.state === 'queued' || j.state === 'uploading')) e.preventDefault();
  });
}

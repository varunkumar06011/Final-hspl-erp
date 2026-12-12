import { create } from 'zustand';
import axios from 'axios';
import type { PhotoCategory, PhotoTargetKey, PhotoUploadItem } from '@hospital-erp/shared';
import { PHOTO_UPLOAD_LIMITS } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { compressPhoto, newClientId } from '../utils/photoCompress';

/**
 * Upload queue of the Photo Upload portal. It lives outside React on purpose: the app swaps to
 * an offline screen when the connection drops, which unmounts the page; the previews and the
 * uploads in flight must survive that and carry on once the page is back.
 *
 * Every photo has its own id (`clientId`) that is also sent to the server, so a request that
 * timed out on a slow line can be repeated without the photo being stored twice.
 */

export type ItemStatus = 'preparing' | 'pending' | 'queued' | 'uploading' | 'uploaded' | 'failed';

export interface UploadMeta {
  target: PhotoTargetKey;
  targetId?: string;
  phaseId?: string;
  activityId?: string;
  zone?: string;
  title?: string;
  description?: string;
  category: PhotoCategory;
}

export interface QueueItem {
  id: string;
  name: string;
  previewUrl: string;
  blob: Blob | null;
  status: ItemStatus;
  /** 0..100 of the request being sent. */
  progress: number;
  error?: string;
  /** Settings the photo was submitted with; kept so a retry sends exactly the same thing. */
  meta?: UploadMeta;
  result?: PhotoUploadItem;
}

const CONCURRENCY = 3;
const AUTO_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 120_000;

interface State {
  items: QueueItem[];
  /** Bumps whenever a photo is confirmed by the server (screens refresh their lists on it). */
  uploadedTick: number;
  addFiles: (files: File[]) => { added: number; skipped: number };
  replaceFile: (id: string, file: File) => void;
  remove: (id: string) => void;
  clearUploaded: () => void;
  submit: (meta: UploadMeta) => void;
  retry: (id: string) => void;
  retryFailed: () => void;
}

const controllers = new Map<string, AbortController>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRetryable(err: unknown): boolean {
  if (!axios.isAxiosError(err)) return false;
  if (axios.isCancel(err)) return false;
  const status = err.response?.status;
  return !status || status >= 500 || status === 429 || status === 408;
}

export const usePhotoUploadStore = create<State>((set, get) => {
  const patch = (id: string, p: Partial<QueueItem>) =>
    set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...p } : i)) }));

  const prepare = async (id: string, file: File) => {
    const blob = await compressPhoto(file);
    // The item may have been removed or replaced while compressing.
    if (get().items.some((i) => i.id === id && i.status === 'preparing')) {
      patch(id, { blob, status: 'pending' });
    }
  };

  async function send(id: string): Promise<void> {
    const item = get().items.find((i) => i.id === id);
    if (!item || !item.blob || !item.meta) return;
    const { meta, blob } = item;
    const form = new FormData();
    form.append('file', blob, `${id}.jpg`);
    form.append('clientId', id);
    form.append('target', meta.target);
    form.append('category', meta.category);
    for (const key of ['targetId', 'phaseId', 'activityId', 'zone', 'title', 'description'] as const) {
      const v = meta[key];
      if (v) form.append(key, v);
    }
    patch(id, { status: 'uploading', progress: 0, error: undefined });
    const controller = new AbortController();
    controllers.set(id, controller);

    for (let attempt = 0; ; attempt++) {
      try {
        const res = await api.post<PhotoUploadItem>('/photo-uploader/upload', form, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: REQUEST_TIMEOUT_MS,
          signal: controller.signal,
          onUploadProgress: (e) => {
            if (e.total) patch(id, { progress: Math.min(99, Math.round((e.loaded / e.total) * 100)) });
          },
        });
        // Confirmed only now: the server has stored the file and registered it.
        patch(id, { status: 'uploaded', progress: 100, result: res.data });
        set((s) => ({ uploadedTick: s.uploadedTick + 1 }));
        break;
      } catch (err) {
        if (controller.signal.aborted) break; // removed by the user
        if (isRetryable(err) && attempt < AUTO_RETRIES) {
          await sleep(1500 * 2 ** attempt);
          patch(id, { progress: 0 });
          continue;
        }
        patch(id, { status: 'failed', progress: 0, error: extractErrorMessage(err) });
        break;
      }
    }
    controllers.delete(id);
  }

  const pump = () => {
    const { items } = get();
    let running = items.filter((i) => i.status === 'uploading').length;
    for (const i of items) {
      if (running >= CONCURRENCY) break;
      if (i.status === 'queued') {
        running++;
        void send(i.id).finally(pump);
      }
    }
  };

  return {
    items: [],
    uploadedTick: 0,

    addFiles: (files) => {
      const room = PHOTO_UPLOAD_LIMITS.maxBatch - get().items.filter((i) => i.status !== 'uploaded').length;
      const images = files.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
      const accepted = images.slice(0, Math.max(0, room));
      const created: QueueItem[] = accepted.map((f) => ({
        id: newClientId(),
        name: f.name,
        previewUrl: URL.createObjectURL(f),
        blob: null,
        status: 'preparing',
        progress: 0,
      }));
      set((s) => ({ items: [...s.items, ...created] }));
      created.forEach((c, n) => void prepare(c.id, accepted[n]));
      return { added: created.length, skipped: files.length - created.length };
    },

    replaceFile: (id, file) => {
      const old = get().items.find((i) => i.id === id);
      if (!old || old.status === 'uploading' || old.status === 'uploaded') return;
      URL.revokeObjectURL(old.previewUrl);
      // A new photo is a new upload: it gets its own id so the server does not treat it as a retry.
      const fresh: QueueItem = { id: newClientId(), name: file.name, previewUrl: URL.createObjectURL(file), blob: null, status: 'preparing', progress: 0 };
      set((s) => ({ items: s.items.map((i) => (i.id === id ? fresh : i)) }));
      void prepare(fresh.id, file);
    },

    remove: (id) => {
      controllers.get(id)?.abort();
      const item = get().items.find((i) => i.id === id);
      if (item) URL.revokeObjectURL(item.previewUrl);
      set((s) => ({ items: s.items.filter((i) => i.id !== id) }));
    },

    clearUploaded: () => {
      for (const i of get().items) if (i.status === 'uploaded') URL.revokeObjectURL(i.previewUrl);
      set((s) => ({ items: s.items.filter((i) => i.status !== 'uploaded') }));
    },

    submit: (meta) => {
      set((s) => ({
        items: s.items.map((i) => (i.status === 'pending' && i.blob ? { ...i, meta, status: 'queued' as const } : i)),
      }));
      pump();
    },

    retry: (id) => {
      patch(id, { status: 'queued', error: undefined });
      pump();
    },

    retryFailed: () => {
      set((s) => ({
        items: s.items.map((i) => (i.status === 'failed' ? { ...i, status: 'queued' as const, error: undefined } : i)),
      }));
      pump();
    },
  };
});

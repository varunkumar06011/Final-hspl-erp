import { PHOTO_UPLOAD_LIMITS } from '@hospital-erp/shared';

/** A random UUID for retry-safe uploads (crypto.randomUUID is missing on older iOS). */
export function newClientId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      // 'from-image' applies the EXIF rotation, so a portrait photo is not stored sideways.
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      /* fall through to <img> */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Shrinks a photo before it is sent (long side <= 1920 px, JPEG 82%): a 12 MP phone photo of
 * 4-6 MB becomes ~300-600 KB, which matters on a slow site connection. Small photos and
 * anything the browser cannot decode (e.g. HEIC on desktop) are sent as they are; the server
 * re-checks, strips location data and shrinks them anyway.
 */
export async function compressPhoto(file: File): Promise<Blob> {
  const max = PHOTO_UPLOAD_LIMITS.clientMaxDimension;
  try {
    const img = await decode(file);
    try {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      if (scale === 1 && file.size <= 600 * 1024 && file.type === 'image/jpeg') return file;
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img.source, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', PHOTO_UPLOAD_LIMITS.clientQuality),
      );
      canvas.width = canvas.height = 0; // free the pixel memory (iOS caps total canvas memory)
      return blob && blob.size < file.size ? blob : file;
    } finally {
      img.close();
    }
  } catch {
    return file;
  }
}

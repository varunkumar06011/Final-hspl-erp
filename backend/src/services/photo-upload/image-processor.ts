import sharp from 'sharp';
import { PHOTO_ACCEPTED_FORMATS, PHOTO_UPLOAD_LIMITS } from '@hospital-erp/shared';

export class ImageRejectedError extends Error {
  status = 415;
}

export interface ProcessedImage {
  main: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
  mimeType: 'image/jpeg';
}

/**
 * Decodes the upload (the file's own bytes decide whether it is an image, never its name or
 * claimed type), turns it upright, shrinks it, and re-encodes it as JPEG. Re-encoding drops
 * every piece of metadata (EXIF incl. GPS position, camera and owner details, thumbnails),
 * which sharp only keeps when asked to. Also makes the small thumbnail.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  let format: string | undefined;
  try {
    format = (await sharp(input, { failOn: 'error', limitInputPixels: 120_000_000 }).metadata()).format;
  } catch {
    throw new ImageRejectedError('This file is not a readable image.');
  }
  if (!format || !(PHOTO_ACCEPTED_FORMATS as readonly string[]).includes(format)) {
    throw new ImageRejectedError('Unsupported image type. Use a JPEG, PNG, WebP or HEIC photo.');
  }

  try {
    // Oriented once, shared by both outputs (EXIF orientation is applied, then discarded).
    const upright = await sharp(input, { failOn: 'error', limitInputPixels: 120_000_000 })
      .rotate()
      .resize({
        width: PHOTO_UPLOAD_LIMITS.maxDimension,
        height: PHOTO_UPLOAD_LIMITS.maxDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#ffffff' }) // transparent PNG/WebP -> white, JPEG has no alpha
      .toBuffer();

    const main = await sharp(upright).jpeg({ quality: 82, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    const thumb = await sharp(upright)
      .resize({
        width: PHOTO_UPLOAD_LIMITS.thumbDimension,
        height: PHOTO_UPLOAD_LIMITS.thumbDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer();

    return { main: main.data, thumb, width: main.info.width, height: main.info.height, mimeType: 'image/jpeg' };
  } catch {
    throw new ImageRejectedError('This image could not be processed. Try another photo.');
  }
}

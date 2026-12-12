// ═══════════════════════════════════════════════════════════
// Photo Upload portal — the contract shared by the restricted "Photo Uploader"
// login (frontend /photo-upload) and its API (/api/photo-uploader).
//
// The portal is NOT a separate photo store. A photo is saved through the ERP's own
// tables: an `Attachment` row on the chosen record (what every module's attachment
// list already reads), or a `SitePhoto` row for site progress photos (what the Site
// Photos page reads). `photo_uploads` only keeps the portal's own ledger (history,
// retry safety, duplicate guard, thumbnails) and points at that row.
// ═══════════════════════════════════════════════════════════

import { z } from 'zod';
import { UserRole } from './enums.js';

// ── What a Photo Uploader may reach ────────────────────────────────────────

/**
 * Request allow-list for the Photo Uploader role: anything not listed here is refused by
 * the auth middleware for that role, whatever the route's own permission check says.
 * `apiPath` is relative to /api (e.g. `/vendors/123`), without the query string.
 */
const PHOTO_UPLOADER_ALLOWED: readonly { methods: readonly string[]; pattern: RegExp }[] = [
  // The portal's own API (each route also checks the PHOTO_UPLOAD_PORTAL permission).
  { methods: ['GET', 'POST'], pattern: /^\/photo-uploader(\/[A-Za-z0-9._-]+)*$/ },
  // Own profile, own PIN, and switching between the projects the account is authorised for.
  { methods: ['GET'], pattern: /^\/auth\/me$/ },
  { methods: ['POST'], pattern: /^\/auth\/change-pin$/ },
  { methods: ['POST'], pattern: /^\/auth\/switch-project$/ },
];

export function isPhotoUploaderRequestAllowed(method: string, apiPath: string): boolean {
  // Deny anything odd instead of normalising it: dot segments, doubled slashes, encodings.
  if (/\.\.|\/\/|%|\\/.test(apiPath)) return false;
  const path = apiPath.length > 1 ? apiPath.replace(/\/$/, '') : apiPath;
  const m = method.toUpperCase();
  return PHOTO_UPLOADER_ALLOWED.some((rule) => rule.methods.includes(m) && rule.pattern.test(path));
}

/** The page every Photo Uploader lands on, and the only page they may open. */
export const PHOTO_UPLOAD_PATH = '/photo-upload';

export function isPhotoUploaderRole(role: string | null | undefined): boolean {
  return role === UserRole.PHOTO_UPLOADER;
}

/**
 * Projects a Photo Uploader may work in: their home project plus the extra projects an
 * administrator ticked on the account. Anyone else: not restricted here (returns null).
 */
export function photoUploaderProjectIds(user: {
  role: string;
  projectId?: string | null;
  photoProjectIds?: readonly string[] | null;
}): string[] | null {
  if (user.role !== UserRole.PHOTO_UPLOADER) return null;
  return [...new Set([...(user.projectId ? [user.projectId] : []), ...(user.photoProjectIds ?? [])])];
}

// ── Where a photo can go ───────────────────────────────────────────────────

/** Photo categories (stored as text; the UI translates them). */
export const PHOTO_CATEGORIES = [
  'PROGRESS',
  'BEFORE',
  'AFTER',
  'MATERIAL_RECEIVED',
  'QUALITY',
  'DEFECT',
  'SAFETY',
  'OTHER',
] as const;
export type PhotoCategory = (typeof PHOTO_CATEGORIES)[number];

export type PhotoTargetKey =
  | 'SITE'
  | 'GOODS_RECEIPT'
  | 'GATE_PASS'
  | 'ISSUE'
  | 'INSPECTION'
  | 'ASSET'
  | 'MPR'
  | 'PURCHASE_ORDER';

export interface PhotoTargetDef {
  key: PhotoTargetKey;
  /** English label; the UI translates it through `photoUpload:targets.<key>`. */
  label: string;
  /** `Attachment.entityType` the photo is saved under; null = a Site Photos row. */
  entityType: string | null;
  /** Which pickers the form shows for this target (nothing else is shown). */
  fields: readonly ('record' | 'phase' | 'activity' | 'zone')[];
  categories: readonly PhotoCategory[];
  defaultCategory: PhotoCategory;
}

/**
 * The whole list of places the portal can put a photo. Adding or removing a module here is
 * the only change needed (plus its lookup in backend `photo-upload/targets.ts`).
 */
export const PHOTO_TARGETS: readonly PhotoTargetDef[] = [
  {
    key: 'SITE',
    label: 'Site progress',
    entityType: null,
    fields: ['phase', 'activity', 'zone'],
    categories: ['PROGRESS', 'BEFORE', 'AFTER', 'QUALITY', 'DEFECT', 'SAFETY', 'OTHER'],
    defaultCategory: 'PROGRESS',
  },
  {
    key: 'GOODS_RECEIPT',
    label: 'Goods receipt',
    entityType: 'GOODS_RECEIPT',
    fields: ['record'],
    categories: ['MATERIAL_RECEIVED', 'QUALITY', 'DEFECT', 'OTHER'],
    defaultCategory: 'MATERIAL_RECEIVED',
  },
  {
    key: 'GATE_PASS',
    label: 'Gate pass',
    entityType: 'GATE_PASS',
    fields: ['record'],
    categories: ['MATERIAL_RECEIVED', 'OTHER'],
    defaultCategory: 'MATERIAL_RECEIVED',
  },
  {
    key: 'ISSUE',
    label: 'Site issue',
    entityType: 'ISSUE',
    fields: ['record'],
    categories: ['DEFECT', 'SAFETY', 'PROGRESS', 'OTHER'],
    defaultCategory: 'DEFECT',
  },
  {
    key: 'INSPECTION',
    label: 'Inspection',
    entityType: 'INSPECTION',
    fields: ['record'],
    categories: ['QUALITY', 'DEFECT', 'OTHER'],
    defaultCategory: 'QUALITY',
  },
  {
    key: 'ASSET',
    label: 'Asset',
    entityType: 'ASSET',
    fields: ['record'],
    categories: ['QUALITY', 'DEFECT', 'OTHER'],
    defaultCategory: 'QUALITY',
  },
  {
    key: 'MPR',
    label: 'Material request',
    entityType: 'MATERIAL_PURCHASE_REQUEST',
    fields: ['record'],
    categories: ['MATERIAL_RECEIVED', 'QUALITY', 'OTHER'],
    defaultCategory: 'OTHER',
  },
  {
    key: 'PURCHASE_ORDER',
    label: 'Purchase order',
    entityType: 'PURCHASE_ORDER',
    fields: ['record'],
    categories: ['MATERIAL_RECEIVED', 'QUALITY', 'OTHER'],
    defaultCategory: 'OTHER',
  },
];

export const PHOTO_TARGET_KEYS = PHOTO_TARGETS.map((t) => t.key) as [PhotoTargetKey, ...PhotoTargetKey[]];

export function getPhotoTarget(key: string): PhotoTargetDef | undefined {
  return PHOTO_TARGETS.find((t) => t.key === key);
}

/** Site Photos only knows BEFORE / DURING / AFTER. */
export function sitePhotoTag(category: string): 'BEFORE' | 'DURING' | 'AFTER' {
  if (category === 'BEFORE') return 'BEFORE';
  if (category === 'AFTER') return 'AFTER';
  return 'DURING';
}

// ── Limits (the server enforces them; the app uses them to prepare the file) ─

export const PHOTO_UPLOAD_LIMITS = {
  /** Largest file the server accepts (the app compresses far below this first). */
  maxUploadBytes: 15 * 1024 * 1024,
  /** Longest side of the stored image, pixels. */
  maxDimension: 2048,
  /** Longest side of the app-side compressed copy, pixels. */
  clientMaxDimension: 1920,
  clientQuality: 0.82,
  thumbDimension: 320,
  titleMax: 120,
  descriptionMax: 1000,
  zoneMax: 80,
  /** Photos in one go from the app. */
  maxBatch: 30,
} as const;

/** Types the server will decode (checked from the file's own bytes, not the name or claimed type). */
export const PHOTO_ACCEPTED_FORMATS = ['jpeg', 'png', 'webp', 'heif', 'gif', 'tiff'] as const;

// ── Request / response shapes ──────────────────────────────────────────────

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

/** Text fields of POST /photo-uploader/upload (multipart; the file travels as `file`). */
export const photoUploadFieldsSchema = z.object({
  clientId: z.string().uuid('clientId must be a UUID made by the app'),
  target: z.enum(PHOTO_TARGET_KEYS),
  targetId: z.string().uuid().optional(),
  phaseId: z.string().uuid().optional(),
  activityId: z.string().uuid().optional(),
  zone: optionalText(PHOTO_UPLOAD_LIMITS.zoneMax),
  title: optionalText(PHOTO_UPLOAD_LIMITS.titleMax),
  description: optionalText(PHOTO_UPLOAD_LIMITS.descriptionMax),
  category: z.enum(PHOTO_CATEGORIES),
  takenAt: z.coerce.date().optional(),
});
export type PhotoUploadFields = z.infer<typeof photoUploadFieldsSchema>;

export const photoUploadListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

export const photoRecordsQuerySchema = z.object({
  target: z.enum(PHOTO_TARGET_KEYS),
  q: z.string().trim().max(60).optional(),
});

export type PhotoUploadStatus = 'UPLOADED';

/** One row of the uploader's history, as the API returns it. */
export interface PhotoUploadItem {
  id: string;
  clientId: string;
  target: PhotoTargetKey;
  /** Record the photo is filed under (for SITE: the phase/activity/zone text). */
  targetLabel: string;
  projectId: string;
  projectName: string | null;
  title: string | null;
  description: string | null;
  category: PhotoCategory;
  status: PhotoUploadStatus;
  uploadedBy: { id: string; name: string };
  createdAt: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  /** True when the server recognised the file as already uploaded and did not store it again. */
  duplicate?: boolean;
}

import { createHash, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import {
  AuditAction,
  getPhotoTarget,
  sitePhotoTag,
  type PhotoCategory,
  type PhotoTargetKey,
  type PhotoUploadFields,
  type PhotoUploadItem,
} from '@hospital-erp/shared';
import { prisma } from '../../config/prisma';
import { logAudit } from '../audit.service';
import { getStorageService } from '../storage.service';
import { moduleFromEntityType, setStorageModule } from '../storage/drive-context';
import { processImage } from './image-processor';
import { resolveRecord, resolveSite } from './targets';

export class PhotoUploadError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

type Row = Prisma.PhotoUploadGetPayload<{ include: { project: { select: { name: true } }; user: { select: { id: true; name: true } } } }>;

export const photoUploadInclude = {
  project: { select: { name: true } },
  user: { select: { id: true, name: true } },
} as const;

export function toItem(row: Row, duplicate = false): PhotoUploadItem {
  return {
    id: row.id,
    clientId: row.clientId,
    target: row.target as PhotoTargetKey,
    targetLabel: row.targetLabel,
    projectId: row.projectId,
    projectName: row.project?.name ?? null,
    title: row.title,
    description: row.description,
    category: row.category as PhotoCategory,
    status: 'UPLOADED',
    uploadedBy: { id: row.user.id, name: row.user.name },
    createdAt: row.createdAt.toISOString(),
    width: row.width,
    height: row.height,
    sizeBytes: row.sizeBytes,
    ...(duplicate ? { duplicate: true } : {}),
  };
}

const sanitizeName = (s: string) => s.replace(/[^\p{L}\p{N} _.-]+/gu, '').trim().slice(0, 60);

function fileNameFor(title: string | undefined, now: Date): string {
  const safe = title ? sanitizeName(title) : '';
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return `${safe || `photo-${stamp}`}.jpg`;
}

/**
 * Saves one photo from the portal. It is filed through the ERP's own tables (an Attachment on
 * the chosen record, or a Site Photo) so every module shows it with no copying, and a
 * `photo_uploads` row records the portal side: who, when, where, the storage reference.
 * Safe to retry: the same `clientId` (or the same photo for the same record) never stores twice.
 */
export async function storePhoto(args: {
  user: { id: string; name: string };
  projectId: string;
  file: { buffer: Buffer };
  fields: PhotoUploadFields;
}): Promise<PhotoUploadItem> {
  const { user, projectId, file, fields } = args;
  const include = photoUploadInclude;

  // 1. Retry of a request that already succeeded.
  const retried = await prisma.photoUpload.findUnique({
    where: { uploadedBy_clientId: { uploadedBy: user.id, clientId: fields.clientId } },
    include,
  });
  if (retried) return toItem(retried, true);

  // 2. Where does it go? Everything is checked against the session's project.
  const def = getPhotoTarget(fields.target);
  if (!def) throw new PhotoUploadError(400, 'Unknown upload target');
  if (!def.categories.includes(fields.category)) throw new PhotoUploadError(400, 'That category is not available here');

  let entityType: string;
  let attachTo: string | null = null;
  let label: string;
  let site: { phaseId: string | null; activityId: string | null } | null = null;
  if (def.entityType === null) {
    const r = await resolveSite(projectId, fields.phaseId, fields.activityId);
    if (!r.ok) throw new PhotoUploadError(404, 'Phase or activity not found in this project');
    entityType = 'SITE_PHOTO';
    label = r.label;
    site = { phaseId: r.phaseId, activityId: r.activityId };
  } else {
    if (!fields.targetId) throw new PhotoUploadError(400, 'Choose the record this photo belongs to');
    const rec = await resolveRecord(projectId, fields.target, fields.targetId);
    if (!rec) throw new PhotoUploadError(404, 'Record not found in this project');
    entityType = def.entityType;
    attachTo = rec.id;
    label = rec.label;
  }

  // 3. The same photo already filed under the same record: hand back that one.
  const contentHash = createHash('sha256').update(file.buffer).digest('hex');
  const same = await prisma.photoUpload.findFirst({
    where: { projectId, target: fields.target, contentHash, ...(attachTo ? { entityId: attachTo } : { uploadedBy: user.id }) },
    include,
  });
  if (same) return toItem(same, true);

  // 4. Strip metadata, shrink, thumbnail.
  const img = await processImage(file.buffer);

  // 5. Store through the shared storage service (Drive / Supabase / local, duplicate guard).
  setStorageModule(def.entityType ? moduleFromEntityType(def.entityType) : 'Site Photos');
  const storage = getStorageService();
  const id = randomUUID();
  const now = new Date();
  const main = await storage.upload(img.main, `${id}.jpg`, img.mimeType, def.entityType ? 'attachments' : 'photos');
  let thumbPath: string | null = null;
  try {
    thumbPath = (await storage.upload(img.thumb, `${id}-thumb.jpg`, img.mimeType, 'thumbnails')).filePath;
  } catch (err) {
    console.error('[PhotoUpload] thumbnail not stored:', err); // history falls back to the full image
  }

  // 6. Register it. Nothing is confirmed to the app before this commits.
  const note = [fields.title, fields.description].filter(Boolean).join(' — ') || null;
  try {
    const row = await prisma.$transaction(async (tx) => {
      let attachmentId: string | null = null;
      let sitePhotoId: string | null = null;
      if (attachTo) {
        const a = await tx.attachment.create({
          data: {
            projectId,
            entityType,
            entityId: attachTo,
            fileName: fileNameFor(fields.title, now),
            filePath: main.filePath,
            mimeType: img.mimeType,
            fileType: 'IMAGE',
            description: note,
            uploadedBy: user.id,
          },
        });
        attachmentId = a.id;
      } else {
        const p = await tx.sitePhoto.create({
          data: {
            projectId,
            phaseId: site?.phaseId ?? null,
            activityId: site?.activityId ?? null,
            zone: fields.zone ?? null,
            imageUrl: main.filePath,
            caption: note,
            takenAt: fields.takenAt && fields.takenAt <= now ? fields.takenAt : now,
            tag: sitePhotoTag(fields.category),
            uploadedBy: user.id,
          },
        });
        sitePhotoId = p.id;
      }
      return tx.photoUpload.create({
        data: {
          id,
          projectId,
          uploadedBy: user.id,
          clientId: fields.clientId,
          target: fields.target,
          entityType,
          entityId: attachTo ?? sitePhotoId!,
          attachmentId,
          sitePhotoId,
          targetLabel: label,
          title: fields.title ?? null,
          description: fields.description ?? null,
          category: fields.category,
          filePath: main.filePath,
          thumbPath,
          mimeType: img.mimeType,
          sizeBytes: img.main.length,
          width: img.width,
          height: img.height,
          contentHash,
        },
        include,
      });
    });

    await logAudit({
      userId: user.id,
      action: AuditAction.CREATE,
      entityType: 'PHOTO_UPLOAD',
      entityId: row.id,
      projectId,
      newValue: {
        target: fields.target,
        module: entityType,
        recordId: row.entityId,
        attachmentId: row.attachmentId,
        sitePhotoId: row.sitePhotoId,
        description: note,
        storageReference: main.filePath,
        category: fields.category,
      },
    }).catch((err) => console.error('[PhotoUpload] audit failed:', err));

    return toItem(row);
  } catch (err) {
    // Remove what this attempt stored (also when a parallel retry won the race).
    await storage.deleteFile(main.filePath).catch(() => {});
    if (thumbPath) await storage.deleteFile(thumbPath).catch(() => {});
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const won = await prisma.photoUpload.findUnique({
        where: { uploadedBy_clientId: { uploadedBy: user.id, clientId: fields.clientId } },
        include,
      });
      if (won) return toItem(won, true);
    }
    throw err;
  }
}

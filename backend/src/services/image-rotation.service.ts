/**
 * Permanent rotation of a stored image, for every screen that shows one.
 *
 * The screen only knows the API route it loaded the picture from, so that route is what
 * identifies the file here; each route keeps its own view and edit permissions.
 *
 *  - Replace: the rotated file takes the place of the old one in every record that used it.
 *  - Save as New: a copy is added next to the old one, which stays as it was.
 *
 * No file is ever deleted: the audit log keeps each earlier one (see `IMAGE_HISTORY`). A rotation is
 * always made from the first uploaded file, so turning again never stacks up quality loss.
 */
import crypto from 'crypto';
import path from 'path';
import sharp from 'sharp';
import { PDFDocument, degrees as pdfDegrees } from 'pdf-lib';
import { AuditAction, Permission, hasPermission } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { isUnlocked } from '../routes/document.routes';
import { findAccessibleConversation } from './chat.service';
import { chainTypeOf } from './linked-files.service';
import { getDerivedStorageService, getStorageService } from './storage.service';
import { FILE_COLUMNS, IMAGE_HISTORY, historyWhere, mimeFromName, type ImageHistoryEntry } from './storage/file-refs';
import { moduleFromEntityType, setStorageModule } from './storage/drive-context';

export class RotationError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface Actor {
  userId: string;
  projectId: string;
  role: string;
  extraPermissions?: string[] | null;
  unlockToken?: string;
}

type Copy = { route: string; fileName: string };
type AddCopy = (filePath: string, fileName: string, mimeType: string, size: number) => Promise<Copy>;

interface Target {
  sourceType: string;
  sourceId: string;
  filePath: string;
  fileName: string;
  mimeType: string | null;
  canEdit: boolean;
  /** Entity type that decides the storage folder of the rotated file. */
  folder: string;
  /** Adds the rotated picture as a new record and returns where it is served from. */
  addCopy: AddCopy;
}

const UUID = '([0-9a-fA-F-]{36})';

const ROUTES: Array<[RegExp, string]> = [
  [new RegExp(`^/attachments/${UUID}/file$`), 'ATTACHMENT'],
  [new RegExp(`^/quotations/${UUID}/file$`), 'QUOTATION'],
  [new RegExp(`^/invoices/${UUID}/file$`), 'VENDOR_INVOICE'],
  [new RegExp(`^/payments/${UUID}/file$`), 'PAYMENT_REQUEST'],
  [new RegExp(`^/payment-sheets/${UUID}/file$`), 'PAYMENT_SHEET'],
  [new RegExp(`^/material-purchase-requests/${UUID}/receipt$`), 'MATERIAL_PURCHASE_REQUEST'],
  [new RegExp(`^/photos/${UUID}/file$`), 'SITE_PHOTO'],
  [new RegExp(`^/progress-photos/${UUID}/file$`), 'PROGRESS_PHOTO'],
  [new RegExp(`^/issues/${UUID}/closure-photo$`), 'ISSUE'],
  [new RegExp(`^/documents/${UUID}/file$`), 'DOCUMENT'],
  [new RegExp(`^/chat/attachments/${UUID}/file$`), 'CHAT_ATTACHMENT'],
];

const notFound = () => new RotationError('Image not found', 404);

/** The record behind a file route, after the same view checks the route itself makes. */
export async function resolveTarget(actor: Actor, fileRoute: string): Promise<Target> {
  const route = fileRoute.split('?')[0];
  const match = ROUTES.map(([re, type]) => [re.exec(route), type] as const).find(([m]) => m);
  if (!match) throw notFound();
  const id = match[0]![1];
  const type = match[1];
  const { projectId, userId } = actor;
  const can = (p: Permission) => hasPermission(actor.role, p, actor.extraPermissions);
  const view = (p: Permission) => {
    if (!can(p)) throw new RotationError('Insufficient permissions', 403);
  };

  /** A record that holds one file of its own keeps a new copy as an attachment on it. */
  const asAttachment =
    (entityType: string, entityId: string) =>
    async (filePath: string, fileName: string, mimeType: string): Promise<Copy> => {
      const row = await prisma.attachment.create({
        data: { projectId, entityType, entityId, fileName, filePath, mimeType, fileType: 'IMAGE', description: 'Rotated copy', uploadedBy: userId },
      });
      return { route: `/attachments/${row.id}/file`, fileName };
    };

  const single = (
    filePath: string | null,
    fileName: string | null,
    mimeType: string | null,
    canEdit: boolean,
    addCopy: AddCopy = asAttachment(type, id),
    folder: string = type,
  ): Target => {
    if (!filePath) throw notFound();
    return { sourceType: type, sourceId: id, filePath, fileName: fileName || path.basename(filePath), mimeType, canEdit, addCopy, folder };
  };

  const live = { id, projectId, deletedAt: null };
  switch (type) {
    case 'ATTACHMENT': {
      const a = await prisma.attachment.findFirst({ where: { id, projectId } });
      if (!a) throw notFound();
      // files of the purchase chain also need the permission their record needs
      const chain = chainTypeOf(a.entityType);
      const allowed = !chain || can(chain === 'MPR' ? Permission.VIEW_MPR : Permission.VIEW_FINANCIALS);
      return single(a.filePath, a.fileName, a.mimeType, allowed, asAttachment(a.entityType, a.entityId), a.entityType);
    }
    case 'QUOTATION': {
      view(Permission.VIEW_FINANCIALS);
      const r = await prisma.quotation.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.filePath, r.fileName, r.fileMimeType, can(Permission.CREATE_QUOTATION));
    }
    case 'VENDOR_INVOICE': {
      view(Permission.VIEW_FINANCIALS);
      const r = await prisma.vendorInvoice.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.filePath, r.fileName, r.fileMimeType, can(Permission.VERIFY_INVOICE));
    }
    case 'PAYMENT_REQUEST': {
      view(Permission.VIEW_FINANCIALS);
      const r = await prisma.paymentRequest.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.filePath, r.fileName, r.fileMimeType, true);
    }
    case 'PAYMENT_SHEET': {
      view(Permission.VIEW_FINANCIALS);
      const r = await prisma.paymentSheet.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.filePath, r.fileName, r.fileMimeType, true);
    }
    case 'MATERIAL_PURCHASE_REQUEST': {
      view(Permission.VIEW_MPR);
      const r = await prisma.materialPurchaseRequest.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.receiptFilePath, r.receiptFileName, r.receiptFileMimeType, can(Permission.CREATE_MPR));
    }
    case 'SITE_PHOTO': {
      const r = await prisma.sitePhoto.findFirst({ where: { id, projectId } });
      if (!r) throw notFound();
      return single(r.imageUrl, null, mimeFromName(r.imageUrl) ?? 'image/jpeg', can(Permission.UPLOAD_PHOTOS), async (filePath, fileName) => {
        const { phaseId, activityId, zone, caption, takenAt, tag, uploadedBy } = r;
        const row = await prisma.sitePhoto.create({ data: { projectId, phaseId, activityId, zone, caption, takenAt, tag, uploadedBy, imageUrl: filePath } });
        return { route: `/photos/${row.id}/file`, fileName };
      });
    }
    case 'PROGRESS_PHOTO': {
      const r = await prisma.progressPhoto.findFirst({ where: { id, projectId } });
      if (!r) throw notFound();
      return single(r.imageUrl, null, mimeFromName(r.imageUrl) ?? 'image/jpeg', can(Permission.UPLOAD_PHOTOS), async (filePath, fileName) => {
        const { zone, caption, takenAt, tag, uploadedBy, stageId, itemId, fileSource } = r;
        const row = await prisma.progressPhoto.create({ data: { projectId, zone, caption, takenAt, tag, uploadedBy, stageId, itemId, fileSource, imageUrl: filePath } });
        return { route: `/progress-photos/${row.id}/file`, fileName };
      });
    }
    case 'ISSUE': {
      const r = await prisma.issue.findFirst({ where: live });
      if (!r) throw notFound();
      return single(r.closurePhotoUrl, null, mimeFromName(r.closurePhotoUrl) ?? 'image/jpeg', can(Permission.MANAGE_ISSUES));
    }
    case 'DOCUMENT': {
      const r = await prisma.document.findFirst({ where: live });
      if (!r) throw notFound();
      if (r.isLocked && !isUnlocked(actor.unlockToken, r.id, userId)) throw new RotationError('This document is locked', 423);
      return single(r.filePath, r.fileName, r.mimeType, can(Permission.MANAGE_DOCUMENTS), async (filePath, fileName, mimeType) => {
        const row = await prisma.document.create({
          data: {
            projectId,
            name: `${r.name} (rotated)`,
            description: r.description,
            resolveTo: r.resolveTo,
            fileName,
            filePath,
            mimeType,
            uploadedBy: r.uploadedBy, // the lock and its PIN belong to the uploader
            isLocked: r.isLocked,
          },
        });
        return { route: `/documents/${row.id}/file`, fileName };
      });
    }
    case 'CHAT_ATTACHMENT': {
      const a = await prisma.chatAttachment.findUnique({ where: { id }, include: { message: true } });
      if (!a || a.message.deletedAt || !(await findAccessibleConversation(a.message.conversationId, userId, projectId))) throw notFound();
      // only the sender may change what a message shows
      return single(a.filePath, a.fileName, a.mimeType, a.message.senderId === userId, async (filePath, fileName, mimeType, size) => {
        const row = await prisma.chatAttachment.create({
          data: { messageId: a.messageId, fileName, filePath, mimeType, size, fileType: 'IMAGE' },
        });
        return { route: `/chat/attachments/${row.id}/file`, fileName };
      });
    }
    default:
      throw notFound();
  }
}

const ENCODABLE: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', tiff: 'image/tiff' };

/** Turns the picture clockwise as it is seen on screen (camera orientation applied first). */
export async function rotateImage(input: Buffer, degrees: number): Promise<{ data: Buffer; mimeType: string; ext: string }> {
  let meta: sharp.Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new RotationError('This file is not an image that can be rotated', 415);
  }
  const format = meta.format ?? '';
  if (!ENCODABLE[format] || (meta.pages ?? 1) > 1) {
    throw new RotationError('This image type cannot be rotated. Use a JPG, PNG, WebP or TIFF image.', 415);
  }
  const ext = format === 'jpeg' ? 'jpg' : format;
  if (degrees === 0) return { data: input, mimeType: ENCODABLE[format], ext };
  let img = sharp(input).autoOrient().rotate(degrees).keepMetadata();
  // near-lossless settings: PNG and lossless WebP stay exact, JPEG keeps full colour detail
  if (format === 'jpeg') img = img.jpeg({ quality: 97, chromaSubsampling: '4:4:4' });
  else if (format === 'webp') img = img.webp({ quality: 97, lossless: input.includes('VP8L') });
  else if (format === 'png') img = img.png({ compressionLevel: 9, palette: meta.isPalette === true });
  else img = img.tiff({ compression: 'lzw' });
  return { data: await img.toBuffer(), mimeType: ENCODABLE[format], ext };
}

/**
 * Turns a PDF clockwise by setting each page's own rotation, so nothing is redrawn or re-compressed: the content stays
 * exactly as uploaded. `total` is measured from the file as first uploaded, like the image rotation.
 */
export async function rotatePdf(input: Buffer, total: number): Promise<{ data: Buffer; mimeType: string; ext: string }> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(input, { ignoreEncryption: false });
  } catch {
    throw new RotationError('This PDF cannot be rotated (it may be protected or damaged)', 415);
  }
  for (const page of doc.getPages()) page.setRotation(pdfDegrees((((page.getRotation().angle + total) % 360) + 360) % 360));
  return { data: Buffer.from(await doc.save()), mimeType: 'application/pdf', ext: 'pdf' };
}

const isPdf = (b: Buffer) => b.subarray(0, 1024).includes('%PDF-');

/** An image or a PDF, turned `total` degrees clockwise from the file as first uploaded. */
export async function rotateFile(input: Buffer, total: number) {
  return isPdf(input) ? rotatePdf(input, total) : rotateImage(input, total);
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * The rotated file must still be recognised as the bill it is a picture of: it takes over
 * the fingerprint of the original, so uploading the original again is still caught.
 */
async function carryFingerprint(projectId: string, originalPath: string, original: Buffer, newPath: string, fileName: string, size: number, mimeType: string) {
  const prior = await prisma.fileFingerprint.findFirst({ where: { projectId, filePath: originalPath } });
  await prisma.fileFingerprint.create({
    data: {
      projectId,
      sha256: prior?.sha256 ?? sha(original),
      size,
      fileName,
      filePath: newPath,
      mimeType,
      bucket: prior?.bucket ?? 'attachments',
      uploadedBy: prior?.uploadedBy ?? null,
      proofNumber: prior?.proofNumber ?? null,
    },
  });
}

/** The newest history entry that produced `filePath`, if it was ever rotated or moved. */
async function historyOf(projectId: string, filePath: string): Promise<ImageHistoryEntry | null> {
  const row = await prisma.auditLog.findFirst({
    where: { projectId, ...historyWhere('newPath', filePath) },
    orderBy: { timestamp: 'desc' },
  });
  return (row?.newValue as unknown as ImageHistoryEntry) ?? null;
}

export async function saveRotation(actor: Actor, fileRoute: string, degrees: number, mode: 'REPLACE' | 'NEW') {
  const target = await resolveTarget(actor, fileRoute);
  if (!target.canEdit) throw new RotationError('You do not have permission to change this image', 403);
  const { projectId, userId } = actor;

  const last = await historyOf(projectId, target.filePath);
  const originalPath = last?.originalPath ?? target.filePath;
  const total = ((last?.degrees ?? 0) + degrees) % 360;

  const original = await getStorageService().getFile(originalPath);
  const rotated = await rotateFile(original, total);
  setStorageModule(moduleFromEntityType(target.folder));
  const stem = path.parse(target.fileName).name.replace(/[^\w.() -]+/g, '_').replace(/ \(rotated\)$/, '') || 'image';
  const fileName = mode === 'NEW' ? `${stem} (rotated).${rotated.ext}` : target.fileName;
  const stored = await getDerivedStorageService().upload(rotated.data, `rotated-${stem}.${rotated.ext}`, rotated.mimeType, 'attachments');
  await carryFingerprint(projectId, originalPath, original, stored.filePath, fileName, rotated.data.length, rotated.mimeType);

  const entry: ImageHistoryEntry = { mode, originalPath, previousPath: target.filePath, newPath: stored.filePath, degrees: total, fileName };
  /** The audit record is the history: it is written with the change, never on its own. */
  const record = (newValue: ImageHistoryEntry) => ({
    data: {
      userId,
      projectId,
      action: AuditAction.UPDATE,
      entityType: IMAGE_HISTORY,
      entityId: target.sourceId,
      oldValue: { sourceType: target.sourceType, filePath: target.filePath },
      newValue: { ...newValue },
    },
  });

  let copy: Copy | null = null;
  if (mode === 'NEW') {
    copy = await target.addCopy(stored.filePath, fileName, rotated.mimeType, rotated.data.length);
    await prisma.auditLog.create(record({ ...entry, newFileRoute: copy.route }));
  } else {
    await prisma.$transaction(async (tx) => {
      let moved = 0;
      // every record that shows this file, in any module
      for (const c of FILE_COLUMNS) {
        if (c.bookkeeping) continue;
        const data: Record<string, unknown> = { [c.column]: stored.filePath };
        if (c.mimeColumn) data[c.mimeColumn] = rotated.mimeType;
        const delegate = (tx as unknown as Record<string, { updateMany(a: unknown): Promise<{ count: number }> }>)[c.model];
        moved += (await delegate.updateMany({ where: { [c.column]: target.filePath }, data })).count;
      }
      if (!moved) throw new RotationError('This image was changed by someone else. Reopen it and try again.', 409);
      await tx.auditLog.create(record(entry));
    });
  }

  return { mode, copy };
}

/** What the viewer needs to know about one image: who may rotate it, its copies and its history. */
export async function imageInfo(actor: Actor, fileRoute: string) {
  const target = await resolveTarget(actor, fileRoute);
  const { projectId } = actor;
  const originalPath = (await historyOf(projectId, target.filePath))?.originalPath ?? target.filePath;
  const rows = await prisma.auditLog.findMany({
    where: { projectId, ...historyWhere('originalPath', originalPath) },
    orderBy: { timestamp: 'desc' },
  });
  const versions = rows
    .map((r) => ({ id: r.id, at: r.timestamp, userId: r.userId, ...(r.newValue as unknown as ImageHistoryEntry) }))
    .filter((v) => v.mode !== 'MOVED');
  const users = await prisma.user.findMany({ where: { id: { in: versions.map((v) => v.userId) } }, select: { id: true, name: true } });

  // copies made with "Save as New" that still exist and that this person may open
  const copies: Copy[] = [];
  for (const v of [...versions].reverse()) {
    if (v.mode !== 'NEW' || !v.newFileRoute || v.newFileRoute === fileRoute) continue;
    try {
      await resolveTarget(actor, v.newFileRoute);
      copies.push({ route: v.newFileRoute, fileName: v.fileName });
    } catch {
      /* removed since */
    }
  }

  return {
    canRotate: target.canEdit,
    copies,
    history: versions.map((v) => ({
      id: v.id,
      mode: v.mode,
      degrees: v.degrees,
      at: v.at,
      by: users.find((u) => u.id === v.userId)?.name ?? null,
    })),
  };
}

/** The file as first uploaded, for anyone who may open the image today. */
export async function originalFile(actor: Actor, fileRoute: string) {
  const target = await resolveTarget(actor, fileRoute);
  const filePath = (await historyOf(actor.projectId, target.filePath))?.originalPath ?? target.filePath;
  return { filePath, mimeType: mimeFromName(filePath) ?? target.mimeType };
}

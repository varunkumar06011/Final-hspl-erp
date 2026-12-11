import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import sharp from 'sharp';
import {
  Permission,
  UserRole,
  hasPermission,
  isPhotoUploaderRequestAllowed,
  photoUploaderProjectIds,
  getPhotoTarget,
  createUserSchema,
  updateUserSchema,
} from '@hospital-erp/shared';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const U1 = '44444444-4444-4444-8444-444444444444';
const REC = '55555555-5555-4555-8555-555555555555';
const CID = '66666666-6666-4666-8666-666666666666';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findFirst: vi.fn() },
  project: { findUnique: vi.fn(), findMany: vi.fn() },
  goodsReceipt: { findFirst: vi.fn(), findMany: vi.fn() },
  photoUpload: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  attachment: { create: vi.fn() },
  sitePhoto: { create: vi.fn() },
  phase: { findFirst: vi.fn() },
  activity: { findFirst: vi.fn() },
  $transaction: vi.fn(),
}));
const storage = vi.hoisted(() => ({
  upload: vi.fn(),
  deleteFile: vi.fn(),
}));
const audit = vi.hoisted(() => vi.fn());

vi.mock('../src/config/firebase', () => ({ verifyFirebaseToken: vi.fn() }));
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/storage.service', () => ({
  getStorageService: () => storage,
  serveFile: vi.fn(),
}));
vi.mock('../src/services/audit.service', () => ({ logAudit: audit }));

import { authMiddleware } from '../src/middleware/auth';
import { processImage, ImageRejectedError } from '../src/services/photo-upload/image-processor';
import { storePhoto, PhotoUploadError } from '../src/services/photo-upload/upload.service';

describe('Photo Uploader role definition', () => {
  it('holds only the portal permission', () => {
    expect(hasPermission(UserRole.PHOTO_UPLOADER, Permission.PHOTO_UPLOAD_PORTAL)).toBe(true);
    for (const p of Object.values(Permission)) {
      if (p === Permission.PHOTO_UPLOAD_PORTAL) continue;
      expect(hasPermission(UserRole.PHOTO_UPLOADER, p), p).toBe(false);
    }
  });

  it('is not granted to ordinary roles', () => {
    for (const r of [UserRole.SUPERVISOR, UserRole.ADMIN, UserRole.ACCOUNTANT, UserRole.SITE_SUPERVISOR]) {
      expect(hasPermission(r, Permission.PHOTO_UPLOAD_PORTAL)).toBe(false);
    }
  });

  it('lets the existing user schemas create / edit the role with authorised projects', () => {
    const base = { phone: '+919000000001', name: 'Site Camera', role: UserRole.PHOTO_UPLOADER, projectId: P1 };
    expect(createUserSchema.safeParse({ body: { ...base, photoProjectIds: [P2] } }).success).toBe(true);
    expect(createUserSchema.safeParse({ body: { ...base, photoProjectIds: ['nope'] } }).success).toBe(false);
    expect(updateUserSchema.safeParse({ params: { id: U1 }, body: { photoProjectIds: [P2], isActive: false } }).success).toBe(true);
  });

  it('computes authorised projects: home project + extras, only for this role', () => {
    expect(photoUploaderProjectIds({ role: UserRole.PHOTO_UPLOADER, projectId: P1, photoProjectIds: [P2, P1] })).toEqual([P1, P2]);
    expect(photoUploaderProjectIds({ role: UserRole.SUPERVISOR, projectId: P1, photoProjectIds: [P2] })).toBeNull();
  });
});

describe('request allow-list', () => {
  it('allows the portal API and own profile/PIN only', () => {
    expect(isPhotoUploaderRequestAllowed('GET', '/photo-uploader/config')).toBe(true);
    expect(isPhotoUploaderRequestAllowed('POST', '/photo-uploader/upload')).toBe(true);
    expect(isPhotoUploaderRequestAllowed('GET', '/photo-uploader/uploads/abc/thumb')).toBe(true);
    expect(isPhotoUploaderRequestAllowed('GET', '/auth/me')).toBe(true);
    expect(isPhotoUploaderRequestAllowed('POST', '/auth/change-pin')).toBe(true);
    expect(isPhotoUploaderRequestAllowed('POST', '/auth/switch-project')).toBe(true);
  });

  it.each([
    ['GET', '/dashboard'],
    ['GET', '/vendors'],
    ['GET', '/purchase-orders/123'],
    ['PATCH', '/purchase-orders/123'],
    ['POST', '/payments/1/pay'],
    ['GET', '/attachments'],
    ['POST', '/attachments/upload'],
    ['DELETE', '/attachments/1'],
    ['GET', '/photos'],
    ['DELETE', '/photos/1'],
    ['GET', '/auth/users'],
    ['PATCH', '/auth/users/1'],
    ['GET', '/settings'],
    ['GET', '/search'],
    ['POST', '/assistant/chat'],
    ['GET', '/audit'],
    ['DELETE', '/photo-uploader/uploads/1'],
    ['PATCH', '/photo-uploader/uploads/1'],
    ['GET', '/photo-uploader/../vendors'],
    ['GET', '/photo-uploader//../vendors'],
    ['GET', '/photo-uploader/%2e%2e/vendors'],
    ['GET', '/photo-uploader-x'],
    ['GET', '/'],
  ])('refuses %s %s', (method, path) => {
    expect(isPhotoUploaderRequestAllowed(method, path)).toBe(false);
  });
});

function uploaderUser(extra: Record<string, unknown> = {}) {
  return {
    id: U1,
    firebaseUid: 'uid',
    phone: '+919000000001',
    name: 'Site Camera',
    role: UserRole.PHOTO_UPLOADER,
    projectId: P1,
    photoProjectIds: [P2],
    isActive: true,
    termsAcceptedAt: new Date(),
    extraPermissions: [],
    moduleAccess: null,
    ...extra,
  };
}

function appWithGuard() {
  const app = express();
  app.use('/api', authMiddleware as unknown as express.RequestHandler, (req, res) => {
    res.json({ ok: true, projectId: (req as unknown as { user: { projectId: string } }).user.projectId });
  });
  return app;
}

describe('auth middleware guard for the Photo Uploader role', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findUnique.mockResolvedValue(uploaderUser());
    db.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, code: 'X', deletedAt: null }));
  });
  const auth = { Authorization: `Bearer dev-token:${U1}` };

  it.each([
    ['get', '/api/vendors'],
    ['get', '/api/dashboard'],
    ['get', '/api/purchase-orders'],
    ['get', '/api/attachments?entityType=PURCHASE_ORDER&entityId=x'],
    ['post', '/api/attachments/upload'],
    ['delete', '/api/attachments/1'],
    ['delete', '/api/photos/1'],
    ['get', '/api/auth/users'],
    ['patch', '/api/auth/users/1'],
    ['get', '/api/settings'],
    ['get', '/api/photo-uploader/../vendors'],
  ])('blocks %s %s with 403', async (method, url) => {
    const res = await (request(appWithGuard()) as unknown as Record<string, (u: string) => request.Test>)[method](url).set(auth);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PHOTO_UPLOADER_RESTRICTED');
  });

  it('lets the portal API and /auth/me through', async () => {
    for (const url of ['/api/photo-uploader/config', '/api/auth/me']) {
      const res = await request(appWithGuard()).get(url).set(auth);
      expect(res.status).toBe(200);
    }
  });

  it('does not restrict other roles', async () => {
    db.user.findUnique.mockResolvedValue(uploaderUser({ role: UserRole.SUPERVISOR }));
    const res = await request(appWithGuard()).get('/api/vendors').set(auth);
    expect(res.status).toBe(200);
  });

  it('keeps the session inside the authorised projects', async () => {
    const ok = await request(appWithGuard()).get('/api/auth/me').set({ ...auth, 'X-Project-Id': P2 });
    expect(ok.body.projectId).toBe(P2);
    const other = await request(appWithGuard()).get('/api/auth/me').set({ ...auth, 'X-Project-Id': P3 });
    expect(other.body.projectId).toBe(P1);
  });
});

async function makeJpeg(width: number, height: number, withGps = true) {
  let img = sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg();
  if (withGps) img = img.withExif({ IFD0: { Make: 'TestCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 58/1 0/1' } });
  return img.toBuffer();
}

describe('image processing', () => {
  it('strips GPS/EXIF, shrinks big photos and makes a thumbnail', async () => {
    const input = await makeJpeg(4000, 3000);
    expect((await sharp(input).metadata()).exif).toBeTruthy();
    const out = await processImage(input);
    const meta = await sharp(out.main).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(Math.max(meta.width!, meta.height!)).toBe(2048);
    expect(out.width).toBe(meta.width);
    const t = await sharp(out.thumb).metadata();
    expect(Math.max(t.width!, t.height!)).toBe(320);
    expect(out.thumb.length).toBeLessThan(out.main.length);
  });

  it('turns a rotated photo upright', async () => {
    const input = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#0a0' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const out = await processImage(input);
    expect(out.width).toBe(200);
    expect(out.height).toBe(400);
  });

  it('rejects non-images, even when named like one', async () => {
    await expect(processImage(Buffer.from('<?php echo 1; ?>'))).rejects.toBeInstanceOf(ImageRejectedError);
    await expect(processImage(Buffer.from('%PDF-1.4 fake'))).rejects.toBeInstanceOf(ImageRejectedError);
  });
});

describe('storePhoto', () => {
  const fields = { clientId: CID, target: 'GOODS_RECEIPT' as const, targetId: REC, title: 'Cement bags', description: 'unloaded', category: 'MATERIAL_RECEIVED' as const };
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'row1', clientId: CID, target: 'GOODS_RECEIPT', targetLabel: 'GRN-1', projectId: P1, title: 'Cement bags', description: 'unloaded',
    category: 'MATERIAL_RECEIVED', createdAt: new Date(), width: 10, height: 10, sizeBytes: 5, entityId: REC, attachmentId: 'att1', sitePhotoId: null,
    project: { name: 'Hospital' }, user: { id: U1, name: 'Site Camera' }, ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    db.photoUpload.findUnique.mockResolvedValue(null);
    db.photoUpload.findFirst.mockResolvedValue(null);
    db.goodsReceipt.findFirst.mockResolvedValue({ receiptNumber: 'GRN-1' });
    storage.upload.mockImplementation(async (_b: Buffer, name: string) => ({ filePath: `gdrive:${name}`, fileName: name, mimeType: 'image/jpeg', size: 1 }));
    db.attachment.create.mockResolvedValue({ id: 'att1' });
    db.sitePhoto.create.mockResolvedValue({ id: 'sp1' });
    db.photoUpload.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row({ ...data }));
    db.$transaction.mockImplementation(async (cb: (tx: typeof db) => unknown) => cb(db));
    audit.mockResolvedValue(undefined);
    storage.deleteFile.mockResolvedValue(undefined);
  });

  it('files the photo as an Attachment on the chosen record and audits it', async () => {
    const file = { buffer: await makeJpeg(800, 600) };
    const item = await storePhoto({ user: { id: U1, name: 'Site Camera' }, projectId: P1, file, fields });
    expect(db.goodsReceipt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: REC, projectId: P1 }) }));
    const att = db.attachment.create.mock.calls[0][0].data;
    expect(att).toMatchObject({ projectId: P1, entityType: 'GOODS_RECEIPT', entityId: REC, fileType: 'IMAGE', mimeType: 'image/jpeg', uploadedBy: U1, description: 'Cement bags — unloaded' });
    expect(db.photoUpload.create.mock.calls[0][0].data).toMatchObject({ attachmentId: 'att1', clientId: CID, uploadedBy: U1 });
    expect(storage.upload).toHaveBeenCalledTimes(2); // image + thumbnail
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'PHOTO_UPLOAD', userId: U1, projectId: P1 }));
    expect(item.status).toBe('UPLOADED');
    expect(item.duplicate).toBeUndefined();
  });

  it('does not store again on a retry (same clientId) or for the same photo on the same record', async () => {
    db.photoUpload.findUnique.mockResolvedValueOnce(row());
    const a = await storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file: { buffer: await makeJpeg(100, 100) }, fields });
    expect(a.duplicate).toBe(true);
    db.photoUpload.findFirst.mockResolvedValueOnce(row());
    const b = await storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file: { buffer: await makeJpeg(100, 100) }, fields: { ...fields, clientId: '77777777-7777-4777-8777-777777777777' } });
    expect(b.duplicate).toBe(true);
    expect(storage.upload).not.toHaveBeenCalled();
    expect(db.attachment.create).not.toHaveBeenCalled();
  });

  it('refuses a record of another project / unknown record', async () => {
    db.goodsReceipt.findFirst.mockResolvedValue(null);
    await expect(storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file: { buffer: await makeJpeg(100, 100) }, fields })).rejects.toMatchObject({ status: 404 });
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('refuses a category the target does not offer and a missing record', async () => {
    const file = { buffer: await makeJpeg(100, 100) };
    await expect(storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file, fields: { ...fields, category: 'SAFETY' } })).rejects.toBeInstanceOf(PhotoUploadError);
    await expect(storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file, fields: { ...fields, targetId: undefined } })).rejects.toMatchObject({ status: 400 });
  });

  it('files site progress photos as Site Photos with the right tag', async () => {
    db.phase.findFirst.mockResolvedValue({ name: 'Foundation' });
    await storePhoto({
      user: { id: U1, name: 'x' }, projectId: P1, file: { buffer: await makeJpeg(100, 100) },
      fields: { clientId: CID, target: 'SITE', phaseId: REC, category: 'AFTER', zone: 'Block A' },
    });
    expect(db.sitePhoto.create.mock.calls[0][0].data).toMatchObject({ projectId: P1, phaseId: REC, tag: 'AFTER', zone: 'Block A', uploadedBy: U1 });
    expect(db.attachment.create).not.toHaveBeenCalled();
  });

  it('removes stored files when the database write fails', async () => {
    db.$transaction.mockRejectedValue(new Error('db down'));
    await expect(storePhoto({ user: { id: U1, name: 'x' }, projectId: P1, file: { buffer: await makeJpeg(100, 100) }, fields })).rejects.toThrow('db down');
    expect(storage.deleteFile).toHaveBeenCalledTimes(2);
  });

  it('knows its targets', () => {
    expect(getPhotoTarget('SITE')?.entityType).toBeNull();
    expect(getPhotoTarget('GOODS_RECEIPT')?.entityType).toBe('GOODS_RECEIPT');
  });
});

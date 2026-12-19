/** Edit access: who must ask, when a record is locked, and the request / decision rules (Prisma mocked). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  editAccessRequest: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
  materialPurchaseRequest: { findFirst: vi.fn() },
  purchaseOrder: { findFirst: vi.fn() },
  approvalStep: { count: vi.fn() },
  user: { findMany: vi.fn() },
  appNotification: { createMany: vi.fn() },
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/push.service', () => ({ notifyUsers: vi.fn() }));

import { needsEditAccess, canDecideEditAccess, UserRole } from '@hospital-erp/shared';
import {
  EditAccessError,
  checkEditAccess,
  createEditAccessRequest,
  decideEditAccessRequest,
  grantIsLive,
  isMprLocked,
  isPoLocked,
} from '../src/services/edit-access.service';

const supervisor = { id: 'u-sup', name: 'Sup', role: UserRole.SUPERVISOR, extraPermissions: [] as string[] };
const admin = { id: 'u-adm', name: 'Kaushal', role: UserRole.ADMIN, extraPermissions: [] as string[] };

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([{ id: 'u-adm', role: 'ADMIN' }]);
  db.appNotification.createMany.mockResolvedValue({ count: 1 });
});

describe('who and when', () => {
  it('only Supervisors and Site Supervisors must ask; super admins and everyone else never', () => {
    expect(needsEditAccess(UserRole.SUPERVISOR)).toBe(true);
    expect(needsEditAccess(UserRole.SITE_SUPERVISOR)).toBe(true);
    expect(needsEditAccess(UserRole.SUPERVISOR, ['*'])).toBe(false);
    expect(needsEditAccess(UserRole.ADMIN)).toBe(false);
    expect(needsEditAccess(UserRole.PROJECT_HEAD)).toBe(false);
  });
  it('admins and super admins decide; heads and supervisors do not', () => {
    expect(canDecideEditAccess(UserRole.ADMIN)).toBe(true);
    expect(canDecideEditAccess('ADMIN_3')).toBe(true);
    expect(canDecideEditAccess(UserRole.SUPERVISOR, ['*'])).toBe(true);
    expect(canDecideEditAccess(UserRole.PROJECT_HEAD)).toBe(false);
    expect(canDecideEditAccess(UserRole.SUPERVISOR)).toBe(false);
  });
  it('a request is locked once approved; a PO once approved or once its head step is approved', () => {
    expect(isMprLocked('DRAFT')).toBe(false);
    expect(isMprLocked('SUBMITTED')).toBe(false);
    expect(isMprLocked('APPROVED')).toBe(true);
    expect(isMprLocked('QUOTATIONS_RECEIVED')).toBe(true);
    expect(isPoLocked('PENDING_APPROVAL', false)).toBe(false);
    expect(isPoLocked('PENDING_APPROVAL', true)).toBe(true);
    expect(isPoLocked('REJECTED', true)).toBe(false);
    expect(isPoLocked('APPROVED', false)).toBe(true);
    expect(isPoLocked('DELIVERED', false)).toBe(true);
  });
  it('a grant is live only while approved and not expired', () => {
    const later = new Date(Date.now() + 1000);
    const earlier = new Date(Date.now() - 1000);
    expect(grantIsLive({ status: 'APPROVED', expiresAt: later })).toBe(true);
    expect(grantIsLive({ status: 'APPROVED', expiresAt: earlier })).toBe(false);
    expect(grantIsLive({ status: 'PENDING', expiresAt: later })).toBe(false);
    expect(grantIsLive(null)).toBe(false);
  });
});

describe('checkEditAccess', () => {
  it('lets a Supervisor edit an unapproved record, and everyone else edit anything', async () => {
    expect(await checkEditAccess(supervisor, 'MATERIAL_PURCHASE_REQUEST', 'm1', false)).toEqual({ ok: true, viaGrant: false });
    expect(await checkEditAccess(admin, 'MATERIAL_PURCHASE_REQUEST', 'm1', true)).toEqual({ ok: true, viaGrant: false });
    expect(db.editAccessRequest.findFirst).not.toHaveBeenCalled();
  });
  it('refuses a Supervisor on an approved record with no grant', async () => {
    db.editAccessRequest.findFirst.mockResolvedValue(null);
    const r = await checkEditAccess(supervisor, 'PURCHASE_ORDER', 'p1', true);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.code).toBe('EDIT_ACCESS_REQUIRED');
  });
  it('lets a Supervisor through on a live grant, marked so the edit stands without re-approval', async () => {
    db.editAccessRequest.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', expiresAt: new Date(Date.now() + 60_000) });
    expect(await checkEditAccess(supervisor, 'PURCHASE_ORDER', 'p1', true)).toEqual({ ok: true, viaGrant: true, requestId: 'r1' });
  });
});

describe('createEditAccessRequest', () => {
  const input = { entityType: 'MATERIAL_PURCHASE_REQUEST' as const, entityId: 'm1', reason: 'Wrong quantity of sand' };

  it('records the request and tells the admins', async () => {
    db.materialPurchaseRequest.findFirst.mockResolvedValue({ mprNumber: 'VGH-MPR169', status: 'APPROVED' });
    db.editAccessRequest.findFirst.mockResolvedValue(null);
    db.editAccessRequest.create.mockResolvedValue({ id: 'r1', reason: input.reason });
    await createEditAccessRequest('p1', supervisor, input);
    expect(db.editAccessRequest.create.mock.calls[0][0].data).toMatchObject({ entityNumber: 'VGH-MPR169', requestedById: 'u-sup', reason: input.reason });
    await Promise.resolve();
    expect(db.appNotification.createMany.mock.calls[0][0].data[0]).toMatchObject({ userId: 'u-adm', type: 'EDIT_ACCESS_REQUEST' });
  });
  it('refuses when the record is not approved yet (edit it directly)', async () => {
    db.materialPurchaseRequest.findFirst.mockResolvedValue({ mprNumber: 'VGH-MPR169', status: 'SUBMITTED' });
    await expect(createEditAccessRequest('p1', supervisor, input)).rejects.toMatchObject({ status: 400 });
  });
  it('refuses a second request while one is waiting or live', async () => {
    db.materialPurchaseRequest.findFirst.mockResolvedValue({ mprNumber: 'VGH-MPR169', status: 'APPROVED' });
    db.editAccessRequest.findFirst.mockResolvedValue({ status: 'PENDING' });
    await expect(createEditAccessRequest('p1', supervisor, input)).rejects.toMatchObject({ status: 409 });
  });
  it('refuses people who can already edit directly', async () => {
    await expect(createEditAccessRequest('p1', { ...admin, role: UserRole.ADMIN }, input)).rejects.toBeInstanceOf(EditAccessError);
  });
});

describe('decideEditAccessRequest', () => {
  it('only admins decide', async () => {
    await expect(decideEditAccessRequest('p1', supervisor, 'r1', 'APPROVED')).rejects.toMatchObject({ status: 403 });
  });
  it('approval opens a 24 hour window and tells the requester', async () => {
    db.editAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.editAccessRequest.findUnique.mockResolvedValue({
      id: 'r1', entityType: 'PURCHASE_ORDER', entityId: 'p1', entityNumber: 'VGH-PO9', requestedById: 'u-sup', decisionNote: null, expiresAt: new Date(),
    });
    await decideEditAccessRequest('p1', admin, 'r1', 'APPROVED');
    const call = db.editAccessRequest.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'r1', projectId: 'p1', status: 'PENDING' });
    expect(call.data.status).toBe('APPROVED');
    expect(call.data.expiresAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    await Promise.resolve();
    expect(db.appNotification.createMany.mock.calls[0][0].data[0]).toMatchObject({ userId: 'u-sup', type: 'EDIT_ACCESS_APPROVED' });
  });
  it('a rejection sets no expiry', async () => {
    db.editAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.editAccessRequest.findUnique.mockResolvedValue({ id: 'r1', entityType: 'PURCHASE_ORDER', entityId: 'p1', entityNumber: 'VGH-PO9', requestedById: 'u-sup', decisionNote: 'no', expiresAt: null });
    await decideEditAccessRequest('p1', admin, 'r1', 'REJECTED', 'no');
    expect(db.editAccessRequest.updateMany.mock.calls[0][0].data.expiresAt).toBeNull();
  });
  it('a request somebody already decided cannot be decided again', async () => {
    db.editAccessRequest.updateMany.mockResolvedValue({ count: 0 });
    db.editAccessRequest.findFirst.mockResolvedValue({ status: 'APPROVED' });
    await expect(decideEditAccessRequest('p1', admin, 'r1', 'REJECTED')).rejects.toMatchObject({ status: 409 });
  });
});

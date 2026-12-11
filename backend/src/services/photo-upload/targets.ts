import type { PhotoTargetKey } from '@hospital-erp/shared';
import { prisma } from '../../config/prisma';

/**
 * What a Photo Uploader can see of an ERP record: an id and a short label. Never amounts,
 * vendors, statuses of payment, notes or anything else; a label is only the record's own
 * number or name. Every lookup is pinned to the session's project.
 */
export interface RecordOption {
  id: string;
  label: string;
}

const LIMIT = 30;

const contains = (q: string | undefined) => (q ? { contains: q, mode: 'insensitive' as const } : undefined);

export async function listRecordOptions(projectId: string, target: PhotoTargetKey, q?: string): Promise<RecordOption[]> {
  switch (target) {
    case 'GOODS_RECEIPT': {
      const rows = await prisma.goodsReceipt.findMany({
        where: { projectId, deletedAt: null, ...(q ? { receiptNumber: contains(q) } : {}) },
        select: { id: true, receiptNumber: true },
        orderBy: { createdAt: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.receiptNumber }));
    }
    case 'GATE_PASS': {
      const rows = await prisma.gatePass.findMany({
        where: { projectId, deletedAt: null, ...(q ? { passNumber: contains(q) } : {}) },
        select: { id: true, passNumber: true },
        orderBy: { date: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.passNumber }));
    }
    case 'ISSUE': {
      const rows = await prisma.issue.findMany({
        where: { projectId, deletedAt: null, ...(q ? { title: contains(q) } : {}) },
        select: { id: true, title: true },
        orderBy: { dateRaised: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.title }));
    }
    case 'INSPECTION': {
      const rows = await prisma.inspection.findMany({
        where: { projectId, deletedAt: null, ...(q ? { name: contains(q) } : {}) },
        select: { id: true, name: true },
        orderBy: { date: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.name }));
    }
    case 'ASSET': {
      const rows = await prisma.asset.findMany({
        where: { projectId, ...(q ? { assetId: contains(q) } : {}) },
        select: { id: true, assetId: true },
        orderBy: { createdAt: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.assetId }));
    }
    case 'MPR': {
      const rows = await prisma.materialPurchaseRequest.findMany({
        where: { projectId, deletedAt: null, isSiteBill: false, ...(q ? { mprNumber: contains(q) } : {}) },
        select: { id: true, mprNumber: true },
        orderBy: { date: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.mprNumber }));
    }
    case 'PURCHASE_ORDER': {
      const rows = await prisma.purchaseOrder.findMany({
        where: { projectId, deletedAt: null, ...(q ? { poNumber: contains(q) } : {}) },
        select: { id: true, poNumber: true },
        orderBy: { date: 'desc' },
        take: LIMIT,
      });
      return rows.map((r) => ({ id: r.id, label: r.poNumber }));
    }
    default:
      return [];
  }
}

/** The record a photo is being filed under, or null when it does not exist in this project. */
export async function resolveRecord(projectId: string, target: PhotoTargetKey, id: string): Promise<RecordOption | null> {
  const one = async <T>(p: Promise<T | null>, label: (r: T) => string): Promise<RecordOption | null> => {
    const row = await p;
    return row ? { id, label: label(row) } : null;
  };
  switch (target) {
    case 'GOODS_RECEIPT':
      return one(prisma.goodsReceipt.findFirst({ where: { id, projectId, deletedAt: null }, select: { receiptNumber: true } }), (r) => r.receiptNumber);
    case 'GATE_PASS':
      return one(prisma.gatePass.findFirst({ where: { id, projectId, deletedAt: null }, select: { passNumber: true } }), (r) => r.passNumber);
    case 'ISSUE':
      return one(prisma.issue.findFirst({ where: { id, projectId, deletedAt: null }, select: { title: true } }), (r) => r.title);
    case 'INSPECTION':
      return one(prisma.inspection.findFirst({ where: { id, projectId, deletedAt: null }, select: { name: true } }), (r) => r.name);
    case 'ASSET':
      return one(prisma.asset.findFirst({ where: { id, projectId }, select: { assetId: true } }), (r) => r.assetId);
    case 'MPR':
      return one(
        prisma.materialPurchaseRequest.findFirst({ where: { id, projectId, deletedAt: null, isSiteBill: false }, select: { mprNumber: true } }),
        (r) => r.mprNumber,
      );
    case 'PURCHASE_ORDER':
      return one(prisma.purchaseOrder.findFirst({ where: { id, projectId, deletedAt: null }, select: { poNumber: true } }), (r) => r.poNumber);
    default:
      return null;
  }
}

/** Phases with their activities (names only) for the Site progress target. */
export async function listSiteOptions(projectId: string) {
  const phases = await prisma.phase.findMany({
    where: { projectId, deletedAt: null },
    select: { id: true, name: true, activities: { where: { deletedAt: null }, select: { id: true, name: true }, orderBy: { name: 'asc' } } },
    orderBy: { name: 'asc' },
    take: 200,
  });
  return phases;
}

/** Validates the site pickers: phase in this project, activity inside that phase. */
export async function resolveSite(
  projectId: string,
  phaseId?: string,
  activityId?: string,
): Promise<{ ok: true; label: string; phaseId: string | null; activityId: string | null } | { ok: false }> {
  let phaseName: string | null = null;
  let activityName: string | null = null;
  let resolvedPhase: string | null = null;
  if (activityId) {
    const a = await prisma.activity.findFirst({
      where: { id: activityId, deletedAt: null, phase: { projectId, deletedAt: null, ...(phaseId ? { id: phaseId } : {}) } },
      select: { name: true, phaseId: true, phase: { select: { name: true } } },
    });
    if (!a) return { ok: false };
    activityName = a.name;
    phaseName = a.phase.name;
    resolvedPhase = a.phaseId;
  } else if (phaseId) {
    const p = await prisma.phase.findFirst({ where: { id: phaseId, projectId, deletedAt: null }, select: { name: true } });
    if (!p) return { ok: false };
    phaseName = p.name;
    resolvedPhase = phaseId;
  }
  const label = [phaseName, activityName].filter(Boolean).join(' › ') || 'Site';
  return { ok: true, label, phaseId: resolvedPhase, activityId: activityId ?? null };
}

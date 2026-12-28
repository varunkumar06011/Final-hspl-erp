/**
 * Site photos: the supervisor only uploads photos (floor, area, work type). The photos are saved first, then a vision
 * model fills a fixed checklist and the rules in shared/site-photo.ts decide: apply ("AI-assessed", with Undo), send to
 * the admin review queue, or change nothing. A supervisor never sees the plan, the verdict or any status.
 * Every query is scoped by project.
 */
import { Prisma } from '@prisma/client';
import sharp from 'sharp';
import {
  FLOOR_CODES,
  FLOOR_WORDS,
  MAX_PHOTOS,
  PHOTO_WORK_KEYS,
  GATED_CAP,
  decideEntry,
  decidePhoto,
  isPlanHead,
  photoCandidates,
  photoWorkType,
  reportDateError,
  todayIST,
  type Candidate,
  type FloorCode,
  type PhotoReading,
  type WorkAction,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';
import { getStorageService } from './storage.service';
import { setStorageModule } from './storage/drive-context';
import { SitePlanError } from './site-plan.service';
import { applyToActivity, loadForReport, undoLine, type Actor } from './site-work.service';
import { recalcAndWarn } from './site-plan-warnings.service';
import { isPhotoAiOn, readPhotos, type PhotoReader } from './site-work/photo-model';

const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

export const PHOTO_ENTITY = 'SITE_PLAN_PHOTO';
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const asJson = (v: unknown) => v as Prisma.InputJsonValue;

interface Opts {
  now?: Date;
  /** Replaces the model call (tests). */
  reader?: PhotoReader;
  /** Wait for the assessment before answering (tests). */
  sync?: boolean;
}
export interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
}

type Row = Awaited<ReturnType<typeof prisma.sitePlanPhotoReport.findFirst>> & object;

// ── Upload ─────────────────────────────────────────────────────────────

export async function submitPhotos(
  projectId: string,
  actor: Actor,
  input: { floor: string; workType: string; area?: string | null; note?: string | null; reportDate?: string },
  files: UploadedFile[],
  opts: Opts = {},
) {
  const today = todayIST(opts.now);
  const reportDate = input.reportDate || today;
  const bad = reportDateError(reportDate, today);
  if (bad) fail(400, bad, 'BAD_DATE');
  if (!(FLOOR_CODES as readonly string[]).includes(input.floor)) fail(400, 'Choose the floor.', 'BAD_FLOOR');
  if (!PHOTO_WORK_KEYS.includes(input.workType)) fail(400, 'Choose the kind of work.', 'BAD_WORK');
  if (!files.length) fail(400, 'Add at least one photo.', 'EMPTY');
  if (files.length > MAX_PHOTOS) fail(400, `Add at most ${MAX_PHOTOS} photos at a time.`, 'TOO_MANY');
  for (const f of files) {
    if (!f.mimetype.startsWith('image/')) fail(400, 'Only photos can be added here.', 'NOT_IMAGE');
    if (f.buffer.length > MAX_FILE_BYTES) fail(400, 'One photo is too large. Take it again.', 'TOO_LARGE');
  }

  // Saved first: nothing is lost if the reading fails.
  const row = await prisma.sitePlanPhotoReport.create({
    data: {
      projectId, userId: actor.id, reportDate, floor: input.floor, workType: input.workType,
      area: input.area?.trim().slice(0, 120) || null, note: input.note?.trim().slice(0, 300) || null, photoCount: files.length, status: 'CHECKING',
    },
  });
  setStorageModule('Site Plan');
  const storage = getStorageService();
  for (const f of files) {
    const up = await storage.upload(f.buffer, `images/${f.originalname || 'photo.jpg'}`, f.mimetype, 'attachments');
    await prisma.attachment.create({
      data: { projectId, entityType: PHOTO_ENTITY, entityId: row.id, fileName: f.originalname || 'photo.jpg', filePath: up.filePath, mimeType: f.mimetype, fileType: 'IMAGE', uploadedBy: actor.id },
    });
  }

  const run = assessPhotoReport(projectId, row.id, files.map((f) => f.buffer), opts).catch((err) => logger.error({ event: 'site_photo_assess_failed', id: row.id, message: (err as Error).message }));
  if (opts.sync) await run;
  return { id: row.id, status: 'RECEIVED' as const };
}

// ── Assessment ─────────────────────────────────────────────────────────

async function toJpegBase64(buf: Buffer): Promise<{ mime: string; base64: string }> {
  const out = await sharp(buf).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  return { mime: 'image/jpeg', base64: out.toString('base64') };
}

async function loadBuffers(projectId: string, id: string): Promise<Buffer[]> {
  const files = await prisma.attachment.findMany({ where: { projectId, entityType: PHOTO_ENTITY, entityId: id }, orderBy: { createdAt: 'asc' }, take: MAX_PHOTOS });
  const storage = getStorageService();
  const out: Buffer[] = [];
  for (const f of files) out.push(await storage.getFile(f.filePath));
  return out;
}

/** Whether applying the item now would be out of order: reuses the same rule as the typed entry. */
function outOfOrderTest(ctx: Awaited<ReturnType<typeof loadForReport>>, today: string) {
  return (key: string): boolean => {
    const shortlist: Candidate[] = [{ key, code: null, name: '', floor: null, department: null, status: '', due: true, matched: true }];
    const d = decideEntry({ phrase: 'photos', key, others: [], action: 'PROGRESS', percent: null, reason: null, sure: true }, { items: ctx.items, links: ctx.links, today, shortlist, trusted: true });
    return d.mode === 'ASK' && d.askKind === 'WARN';
  };
}

export async function assessPhotoReport(projectId: string, id: string, buffers?: Buffer[], opts: Opts = {}) {
  const row = await prisma.sitePlanPhotoReport.findFirst({ where: { id, projectId } });
  if (!row) return fail(404, 'That photo report was not found.', 'NOT_FOUND');
  const today = todayIST(opts.now);
  const ctx = await loadForReport(projectId);
  const cands = photoCandidates(ctx.items, row.floor, row.workType);
  const candidates = cands.slice(0, 12).map((c) => ({ key: c.key, name: c.name }));

  const reader = opts.reader ?? (isPhotoAiOn() ? readPhotos : null);
  if (!reader) {
    await prisma.sitePlanPhotoReport.update({ where: { id }, data: { status: 'REVIEW', reviewReason: 'ai_failed', candidates: asJson(candidates) } });
    return;
  }
  let reading: PhotoReading;
  try {
    const bufs = buffers?.length ? buffers : await loadBuffers(projectId, id);
    const photos = await Promise.all(bufs.slice(0, 4).map(toJpegBase64));
    reading = await reader({ workType: row.workType, floorName: FLOOR_WORDS[row.floor as FloorCode] ?? row.floor, area: row.area, candidates, photos });
  } catch (err) {
    logger.warn({ event: 'site_photo_ai_failed', id, message: (err as Error).message });
    await prisma.sitePlanPhotoReport.update({ where: { id }, data: { status: 'REVIEW', reviewReason: 'ai_failed', candidates: asJson(candidates) } });
    return;
  }

  const decision = decidePhoto(row.workType, reading, cands, outOfOrderTest(ctx, today));
  const base = {
    reading: asJson(reading), percent: decision.percent, suggestedKey: decision.key, suggestedAction: decision.action, needsSignoff: decision.needsSignoff,
    candidates: asJson(candidates), reviewReason: decision.reason || null,
  };
  if (decision.mode === 'NO_CHANGE') {
    await prisma.sitePlanPhotoReport.update({ where: { id }, data: { ...base, status: 'NO_CHANGE' } });
    return;
  }
  if (decision.mode === 'REVIEW' || !decision.key || !decision.action) {
    await prisma.sitePlanPhotoReport.update({ where: { id }, data: { ...base, status: 'REVIEW' } });
    return;
  }
  await applyPhoto(projectId, { id: row.userId, role: 'SYSTEM' }, row, decision.key, decision.action, decision.percent, 'AI-assessed', base, opts);
}

/** Writes a plan report line for the photos and applies it through the same path as a typed entry (history, task, Undo). */
async function applyPhoto(
  projectId: string,
  actor: Actor,
  row: Row,
  key: string,
  action: 'PROGRESS' | 'DONE',
  percent: number | null,
  by: string,
  extra: Prisma.SitePlanPhotoReportUpdateInput,
  opts: Opts,
) {
  const wt = photoWorkType(row.workType);
  const words = `Photos: ${wt ? row.workType.toLowerCase().replace('_', ' ') : row.workType}, ${FLOOR_WORDS[row.floor as FloorCode] ?? row.floor}${row.area ? `, ${row.area}` : ''} (${by})`;
  const report = await prisma.sitePlanReport.create({ data: { projectId, userId: row.userId, reportDate: row.reportDate, rawText: words, source: 'PHOTO', ai: 'OK' } });
  const line = await prisma.sitePlanReportLine.create({ data: { reportId: report.id, projectId, position: 0, phrase: words.slice(0, 300), activityKey: key, action, percent, mode: 'AUTO', state: 'OTHER' } });
  await applyToActivity({ projectId, actor: { ...actor, id: row.userId }, lineId: line.id, reportId: report.id, key, action: action as WorkAction, percent, reportDate: row.reportDate, phrase: words });
  await prisma.sitePlanPhotoReport.update({
    where: { id: row.id },
    data: { ...extra, status: 'APPLIED', suggestedKey: key, suggestedAction: action, percent, reportId: report.id, lineId: line.id, reviewReason: null, ...(by === 'AI-assessed' ? {} : { reviewedBy: actor.id, reviewedAt: new Date() }) },
  });
  await recalcAndWarn(projectId, opts.now);
}

// ── Review (heads and admins) ──────────────────────────────────────────

export async function reviewPhoto(
  projectId: string,
  actor: Actor,
  id: string,
  input: { decision: 'APPLY' | 'REJECT'; key?: string | null; percent?: number | null; note?: string | null },
  opts: Opts = {},
) {
  if (!isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head or an admin can review photos.', 'FORBIDDEN');
  const row = await prisma.sitePlanPhotoReport.findFirst({ where: { id, projectId } });
  if (!row) return fail(404, 'That photo report was not found.', 'NOT_FOUND');
  if (row.status === 'APPLIED') fail(409, 'Already applied. Undo it first.', 'SETTLED');
  const note = input.note?.trim().slice(0, 300) || null;
  if (input.decision === 'REJECT') {
    await prisma.sitePlanPhotoReport.update({ where: { id }, data: { status: 'REJECTED', reviewedBy: actor.id, reviewedAt: new Date(), reviewNote: note } });
    return getPhotoReport(projectId, actor, id);
  }
  const key = input.key ?? row.suggestedKey;
  if (!key) fail(400, 'Choose the plan item first.', 'NEED_ITEM');
  const ctx = await loadForReport(projectId);
  const item = ctx.byKey.get(key as string);
  if (!item || item.isRecord) fail(400, 'That item is not in the plan.', 'NOT_FOUND');
  const wt = photoWorkType(row.workType);
  const raw = input.percent ?? row.percent;
  if (raw == null || raw < 1 || raw > 100) fail(400, 'Enter the percent done (1 to 100).', 'NEED_PERCENT');
  // The head decides, but a pour / rebar / waterproofing job still closes only through its sign-off.
  const percent = wt?.gated ? Math.min(raw as number, GATED_CAP) : (raw as number);
  const action = percent >= 100 ? 'DONE' : 'PROGRESS';
  await applyPhoto(projectId, actor, row, key as string, action, percent, `reviewed${note ? `: ${note}` : ''}`, { reviewNote: note }, opts);
  return getPhotoReport(projectId, actor, id);
}

// ── Reading ────────────────────────────────────────────────────────────

const mine = (row: { userId: string }, actor: Actor) => row.userId === actor.id;

async function present(projectId: string, rows: NonNullable<Row>[], actor: Actor) {
  const head = isPlanHead(actor.role, actor.extraPermissions);
  const users = head ? await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  const keys = [...new Set(rows.map((r) => r.suggestedKey).filter((k): k is string => !!k))];
  const acts = head && keys.length ? await prisma.sitePlanActivity.findMany({ where: { projectId, key: { in: keys } }, select: { key: true, name: true, status: true, percent: true } }) : [];
  const byKey = new Map(acts.map((a) => [a.key, a]));
  return rows.map((r) => {
    const base = { id: r.id, reportDate: r.reportDate, floor: r.floor, area: r.area, workType: r.workType, photoCount: r.photoCount, createdAt: r.createdAt };
    // A supervisor sees only that the photos were received. No task, no verdict, no status.
    if (!head) return { ...base, received: true };
    const s = r.suggestedKey ? byKey.get(r.suggestedKey) : null;
    return {
      ...base, status: r.status, note: r.note, by: names.get(r.userId) ?? '', reviewReason: r.reviewReason, percent: r.percent, needsSignoff: r.needsSignoff,
      suggestedKey: r.suggestedKey, suggestedName: s?.name ?? null, suggestedStatus: s?.status ?? null, suggestedCurrent: s?.percent ?? null, suggestedAction: r.suggestedAction,
      candidates: (r.candidates as { key: string; name: string }[] | null) ?? [], reading: r.reading, lineId: r.lineId, reviewNote: r.reviewNote, reviewedAt: r.reviewedAt,
    };
  });
}

export async function getPhotoReport(projectId: string, actor: Actor, id: string) {
  const row = await prisma.sitePlanPhotoReport.findFirst({ where: { id, projectId } });
  if (!row || (!isPlanHead(actor.role, actor.extraPermissions) && !mine(row, actor))) return fail(404, 'That photo report was not found.', 'NOT_FOUND');
  return (await present(projectId, [row], actor))[0];
}

export async function listPhotoReports(projectId: string, actor: Actor, q: { status?: string; days?: number } = {}) {
  const head = isPlanHead(actor.role, actor.extraPermissions);
  const since = new Date(Date.now() - Math.min(Math.max(q.days ?? 14, 1), 90) * 86_400_000);
  const rows = await prisma.sitePlanPhotoReport.findMany({
    where: { projectId, ...(head ? {} : { userId: actor.id }), ...(q.status && head ? { status: q.status } : {}), createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return present(projectId, rows, actor);
}

/** Re-reads the photos of a report (the model failed or the server restarted mid-way). Heads only. */
export async function reassess(projectId: string, actor: Actor, id: string, opts: Opts = {}) {
  if (!isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head or an admin can do this.', 'FORBIDDEN');
  const row = await prisma.sitePlanPhotoReport.findFirst({ where: { id, projectId } });
  if (!row) return fail(404, 'That photo report was not found.', 'NOT_FOUND');
  if (row.status === 'APPLIED') fail(409, 'Already applied. Undo it first.', 'SETTLED');
  await prisma.sitePlanPhotoReport.update({ where: { id }, data: { status: 'CHECKING', reviewReason: null } });
  await assessPhotoReport(projectId, id, undefined, opts);
  return getPhotoReport(projectId, actor, id);
}

/** Takes back an applied photo reading (heads only): the plan item returns to how it was and the photos go back to the queue. */
export async function undoPhoto(projectId: string, actor: Actor, id: string, opts: Opts = {}) {
  if (!isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head or an admin can do this.', 'FORBIDDEN');
  const row = await prisma.sitePlanPhotoReport.findFirst({ where: { id, projectId } });
  if (!row) return fail(404, 'That photo report was not found.', 'NOT_FOUND');
  if (row.status !== 'APPLIED' || !row.lineId) fail(409, 'Nothing to undo.', 'SETTLED');
  await undoLine(projectId, actor, row.lineId as string, { now: opts.now });
  await prisma.sitePlanPhotoReport.update({ where: { id }, data: { status: 'REVIEW', reviewReason: 'undone', reportId: null, lineId: null, reviewedBy: actor.id, reviewedAt: new Date() } });
  return getPhotoReport(projectId, actor, id);
}

export async function pendingPhotoCount(projectId: string): Promise<number> {
  return prisma.sitePlanPhotoReport.count({ where: { projectId, status: { in: ['REVIEW', 'FAILED'] } } });
}

import { createHash } from 'crypto';
import sharp from 'sharp';
import {
  INTAKE_AI_PROMPT,
  INTAKE_CATEGORIES,
  checkQuality,
  decideVerdict,
  type IntakeAiReading,
  type IntakeCategory,
  type IntakeDecision,
  type IntakeSource,
} from '@hospital-erp/shared';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { getStorageService } from './storage.service';
import { placeByDescription } from './progress-match.service';
import { logger } from '../utils/logger';

/**
 * Photos that arrive on their own (WhatsApp Cloud API webhook, the bridge, a chat export) all go
 * through `ingestPhoto`: file rules, one vision-model look, then KEPT (registered as a Construction
 * Progress photo, filed by its caption), REVIEW (waits for a manager) or IGNORED (not stored).
 * The rules themselves live in shared/progress-intake-rules.ts.
 */
const OPENAI_API_URL = 'https://api.openai.com/v1/chat/completions';
// Fixed on purpose, like the other OpenAI calls in this app.
const MODEL = 'gpt-5-mini';

export interface IntakeInput {
  projectId: string;
  source: IntakeSource;
  /** The sender's own id for this photo (WhatsApp message id); lets a retry be recognised. */
  externalId?: string | null;
  sender?: string | null;
  caption?: string | null;
  takenAt?: Date | null;
  buffer: Buffer;
  mime: string;
  fileName?: string;
}

export type IntakeOutcome =
  | { status: 'DUPLICATE' }
  | { status: 'DISABLED' }
  | { status: 'DONE'; id: string; verdict: 'KEPT' | 'REVIEW' | 'IGNORED'; reason: string; progressPhotoId: string | null };

export const sha256 = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

/** Variance of an edge filter over a small grey copy: low = blurred or flat. */
export async function photoSharpness(buffer: Buffer): Promise<number> {
  const { data } = await sharp(buffer)
    .rotate()
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], scale: 1, offset: 128 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i] - 128;
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / data.length;
  return sumSq / data.length - mean * mean;
}

function parseReading(text: string): IntakeAiReading | null {
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const category = String(raw.category ?? '').toUpperCase() as IntakeCategory;
    if (!INTAKE_CATEGORIES.includes(category)) return null;
    const confidence = Math.max(0, Math.min(1, Number(raw.confidence)));
    if (Number.isNaN(confidence)) return null;
    return { category, confidence, sharp: raw.sharp !== false, reason: String(raw.reason ?? '').slice(0, 200) };
  } catch {
    return null;
  }
}

/** One vision call on a shrunken copy. null when no key is set or the call fails: a person decides then. */
export async function readPhotoWithAi(buffer: Buffer): Promise<IntakeAiReading | null> {
  if (!env.OPENAI_API_KEY) return null;
  try {
    const small = await sharp(buffer).rotate().resize(768, 768, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
    const res = await fetch(OPENAI_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: INTAKE_AI_PROMPT },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${small.toString('base64')}`, detail: 'low' } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        reasoning_effort: 'low',
        max_completion_tokens: 600,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      logger.warn({ msg: `[intake] OpenAI ${res.status}` });
      return null;
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return parseReading(data.choices?.[0]?.message?.content ?? '');
  } catch (err) {
    logger.warn({ msg: `[intake] vision call failed: ${(err as Error).message}` });
    return null;
  }
}

/** Registers a stored photo as a Construction Progress photo, filed by its caption. Returns its id. */
export async function registerProgressPhoto(args: {
  projectId: string;
  uploaderUserId: string;
  imageUrl: string;
  caption: string | null;
  takenAt: Date;
}): Promise<string> {
  const match = await placeByDescription(args.projectId, args.caption);
  const record = await prisma.progressPhoto.create({
    data: {
      projectId: args.projectId,
      imageUrl: args.imageUrl,
      caption: args.caption,
      takenAt: args.takenAt,
      tag: 'DURING',
      uploadedBy: args.uploaderUserId,
      ...(match ? { stageId: match.stageId, itemId: match.itemId, fileSource: 'DESCRIPTION' } : {}),
    },
  });
  return record.id;
}

export async function getIntakeSettings(projectId: string) {
  return prisma.progressIntakeSettings.findUnique({ where: { projectId } });
}

export async function ingestPhoto(input: IntakeInput): Promise<IntakeOutcome> {
  const { projectId } = input;
  const settings = await getIntakeSettings(projectId);
  if (!settings || !settings.enabled) return { status: 'DISABLED' };

  const hash = sha256(input.buffer);
  const known = await prisma.progressIntake.findFirst({
    where: { projectId, OR: [{ sha256: hash }, ...(input.externalId ? [{ source: input.source, externalId: input.externalId }] : [])] },
    select: { id: true },
  });
  if (known) return { status: 'DUPLICATE' };

  const caption = input.caption?.trim().slice(0, 500) || null;
  const takenAt = input.takenAt && !Number.isNaN(input.takenAt.getTime()) && input.takenAt <= new Date() ? input.takenAt : new Date();

  let width = 0;
  let height = 0;
  let sharpness = 0;
  let decision: IntakeDecision | null = null;
  try {
    const meta = await sharp(input.buffer).metadata();
    width = meta.width ?? 0;
    height = meta.height ?? 0;
    sharpness = await photoSharpness(input.buffer);
  } catch {
    decision = { verdict: 'IGNORED', code: 'NOT_A_PHOTO' };
  }
  decision =
    decision ??
    checkQuality({ width, height, bytes: input.buffer.length, mime: input.mime, sharpness }) ??
    decideVerdict(await readPhotoWithAi(input.buffer));

  let imageUrl: string | null = null;
  let progressPhotoId: string | null = null;
  if (decision.verdict !== 'IGNORED') {
    const ext = input.mime === 'image/png' ? 'png' : input.mime === 'image/webp' ? 'webp' : 'jpg';
    imageUrl = (await getStorageService().upload(input.buffer, input.fileName || `whatsapp-${hash.slice(0, 12)}.${ext}`, input.mime, 'progress')).filePath;
  }
  if (decision.verdict === 'KEPT' && imageUrl) {
    progressPhotoId = await registerProgressPhoto({ projectId, uploaderUserId: settings.uploaderUserId, imageUrl, caption, takenAt });
  }

  try {
    const row = await prisma.progressIntake.create({
      data: {
        projectId,
        source: input.source,
        externalId: input.externalId ?? null,
        sender: input.sender?.slice(0, 120) || null,
        caption,
        takenAt,
        sha256: hash,
        width: width || null,
        height: height || null,
        bytes: input.buffer.length,
        verdict: decision.verdict,
        reason: decision.code,
        detail: decision.detail ?? null,
        imageUrl,
        progressPhotoId,
      },
    });
    return { status: 'DONE', id: row.id, verdict: decision.verdict, reason: decision.code, progressPhotoId };
  } catch (err) {
    // Two copies of the same photo arriving together: the other one won, so this one is a duplicate.
    if ((err as { code?: string }).code === 'P2002') return { status: 'DUPLICATE' };
    throw err;
  }
}

/** A manager keeps a photo that waited in review. */
export async function keepReviewed(projectId: string, id: string, userId: string) {
  const row = await prisma.progressIntake.findFirst({ where: { id, projectId } });
  if (!row) return { error: 'NOT_FOUND' as const };
  if (row.verdict !== 'REVIEW' || !row.imageUrl) return { error: 'NOT_IN_REVIEW' as const };
  const settings = await getIntakeSettings(projectId);
  const progressPhotoId = await registerProgressPhoto({
    projectId,
    uploaderUserId: settings?.uploaderUserId ?? userId,
    imageUrl: row.imageUrl,
    caption: row.caption,
    takenAt: row.takenAt,
  });
  const updated = await prisma.progressIntake.update({
    where: { id },
    data: { verdict: 'KEPT', reason: 'MANAGER', progressPhotoId, decidedBy: userId, decidedAt: new Date() },
  });
  return { row: updated };
}

/** A manager drops a photo that waited in review; its file is deleted, its fingerprint stays. */
export async function ignoreReviewed(projectId: string, id: string, userId: string) {
  const row = await prisma.progressIntake.findFirst({ where: { id, projectId } });
  if (!row) return { error: 'NOT_FOUND' as const };
  if (row.verdict !== 'REVIEW') return { error: 'NOT_IN_REVIEW' as const };
  const file = row.imageUrl;
  const updated = await prisma.progressIntake.update({
    where: { id },
    data: { verdict: 'IGNORED', reason: 'MANAGER', imageUrl: null, decidedBy: userId, decidedAt: new Date() },
  });
  if (file) {
    await getStorageService()
      .deleteFile(file)
      .catch((err) => logger.warn({ msg: `[intake] could not delete ${file}: ${(err as Error).message}` }));
  }
  return { row: updated };
}


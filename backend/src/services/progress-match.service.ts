/**
 * Files Construction Progress photos under a stage / work item from the words the uploader
 * wrote (see shared/progress-match.ts). No AI, no external calls. A photo a person filed
 * (fileSource MANUAL) is never moved.
 */
import { matchDescription, type MatchStage } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';

const CACHE_MS = 5_000;
const cache = new Map<string, { at: number; stages: MatchStage[] }>();

/** Call after stages or items change. */
export const forgetStages = (projectId: string): void => void cache.delete(projectId);

export async function loadMatchStages(projectId: string): Promise<MatchStage[]> {
  const hit = cache.get(projectId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.stages;
  const stages = await prisma.progressStage.findMany({
    where: { projectId },
    select: { id: true, name: true, items: { select: { id: true, name: true } } },
  });
  cache.set(projectId, { at: Date.now(), stages });
  return stages;
}

/** The place for a new photo with this description, or null. */
export async function placeByDescription(projectId: string, description: string | null | undefined) {
  if (!description?.trim()) return null;
  return matchDescription(description, await loadMatchStages(projectId));
}

/**
 * Tries every not-yet-sorted photo that has a description (photos uploaded before the stages
 * existed, or whose words did not match yet). Returns how many were filed.
 */
export async function fileUnsortedByDescription(projectId: string): Promise<number> {
  forgetStages(projectId);
  const stages = await loadMatchStages(projectId);
  if (!stages.length) return 0;
  const photos = await prisma.progressPhoto.findMany({
    where: { projectId, stageId: null, fileSource: null, caption: { not: null } },
    select: { id: true, caption: true },
    take: 5000,
  });
  // Same words give the same place, so do the matching once per distinct description.
  const byText = new Map<string, string[]>();
  for (const p of photos) byText.set(p.caption!, [...(byText.get(p.caption!) ?? []), p.id]);
  let filed = 0;
  for (const [text, ids] of byText) {
    const place = matchDescription(text, stages);
    if (!place) continue;
    const res = await prisma.progressPhoto.updateMany({
      where: { id: { in: ids }, projectId, stageId: null, fileSource: null },
      data: { stageId: place.stageId, itemId: place.itemId, fileSource: 'DESCRIPTION' },
    });
    filed += res.count;
  }
  return filed;
}

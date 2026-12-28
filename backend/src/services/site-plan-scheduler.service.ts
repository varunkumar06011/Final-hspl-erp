/**
 * Hourly plan upkeep, like scheduler.service.ts: the plan moves with the calendar (the data date is today in India), so
 * forecast dates and warnings are recalculated every hour; after 20:00 India time the daily summary goes out once.
 */
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';
import { recalculate } from './site-plan.service';
import { refreshWarnings, sendDailySummary } from './site-plan-warnings.service';

const EVERY_MS = 60 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;

export async function runSitePlanCycle(now: Date = new Date()): Promise<void> {
  try {
    const plans = await prisma.sitePlan.findMany({ select: { projectId: true } });
    for (const { projectId } of plans) {
      try {
        await recalculate(projectId, { now });
        await refreshWarnings(projectId, { now });
        await sendDailySummary(projectId, now);
      } catch (err) {
        logger.warn({ event: 'site_plan_cycle_failed', projectId, message: (err as Error).message });
      }
    }
  } catch (err) {
    logger.warn({ event: 'site_plan_cycle_failed', message: (err as Error).message });
  }
}

/** Safe to call more than once: only one timer runs. */
export function startSitePlanScheduler(): void {
  if (timer) return;
  console.log('[Scheduler] Starting site plan scheduler (every 1 hour)');
  setTimeout(() => void runSitePlanCycle(), 60_000);
  timer = setInterval(() => void runSitePlanCycle(), EVERY_MS);
}

export function stopSitePlanScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

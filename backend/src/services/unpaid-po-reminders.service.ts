import { prisma } from '../config/prisma';
import { notifyUsers } from './push.service';
import { findUnpaidPos, STAGE_SLA_DAYS, UnpaidPoRow, UnpaidStage } from './unpaid-po.service';

/**
 * Stage deadline reminders for unpaid POs.
 *
 * A PO may sit in one stage (see UnpaidStage) for STAGE_SLA_DAYS (2 days). After that
 * the people it waits on get an in-app notification + push, and again after every
 * further STAGE_SLA_DAYS (level 1 at 2 days, level 2 at 4 days, ...) until it moves.
 * Each (PO, stage, level) is sent once: AppNotification rows are the dedup record, so
 * restarts and several runs never repeat a reminder. Admins always get a copy.
 *
 * Runs on the backend only (hourly), independent of any open app. Writes nothing but
 * notifications.
 */

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const TYPE_PREFIX = 'UNPAID_PO_REMINDER';
let timer: NodeJS.Timeout | null = null;

const STAGE_TEXT: Record<UnpaidStage, string> = {
  PO_APPROVAL: 'PO approval pending',
  NOT_REQUESTED: 'approved, payment not requested',
  INVOICE_NO_REQUEST: 'invoice entered, payment not requested',
  PAYMENT_APPROVAL: 'payment approval pending',
  AWAITING_PAYMENT: 'payment approved, money not paid',
  PARTIALLY_PAID: 'part paid, balance not requested',
};

/** Who is nudged: the roles the stage waits on, accountants when it waits on paying, and always admins. */
async function recipientsFor(row: UnpaidPoRow): Promise<string[]> {
  const roles = new Set<string>(row.waitingOnRoles);
  if (['NOT_REQUESTED', 'INVOICE_NO_REQUEST', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'].includes(row.stage)) roles.add('ACCOUNTANT');
  const users = await prisma.user.findMany({
    where: {
      isActive: true,
      OR: [{ role: { startsWith: 'ADMIN' } }, ...(roles.size ? [{ role: { in: [...roles] } }] : [])],
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

export async function runUnpaidPoReminders(now = new Date()): Promise<number> {
  const projects = await prisma.project.findMany({ where: { deletedAt: null }, select: { id: true, code: true } });
  let sent = 0;

  for (const project of projects) {
    const overdue = await findUnpaidPos(project.id, { overdueOnly: true }, now);
    for (const row of overdue) {
      const level = Math.floor(row.daysInStage / STAGE_SLA_DAYS);
      if (level < 1) continue;
      const type = `${TYPE_PREFIX}:${row.stage}:${level}`;

      const already = await prisma.appNotification.findFirst({ where: { entityId: row.id, type }, select: { id: true } });
      if (already) continue;

      const userIds = await recipientsFor(row);
      if (userIds.length === 0) continue;

      const title = `PO ${row.poNumber} stuck ${row.daysInStage} days`;
      const body = `${row.vendor}: ${STAGE_TEXT[row.stage]} for ${row.daysInStage} days. Balance ₹${row.balance.toLocaleString('en-IN')}.`;
      const url = `/unpaid-pos?search=${encodeURIComponent(row.poNumber)}&project=${project.id}`;

      await prisma.appNotification.createMany({
        data: userIds.map((userId) => ({ userId, projectId: project.id, type, title, body, url, entityId: row.id, entityType: 'PURCHASE_ORDER' })),
      });
      try {
        await notifyUsers(userIds, { entityType: 'PURCHASE_ORDER', entityId: row.id, title: `[${project.code}] ${title}`, body, url }, 'approval_request');
      } catch (err) {
        console.error(`[UnpaidPoReminders] push failed for ${row.poNumber} (non-fatal):`, err);
      }
      sent++;
    }
  }
  if (sent > 0) console.log(`[UnpaidPoReminders] ${sent} reminder(s) sent`);
  return sent;
}

export function startUnpaidPoReminders(): void {
  if (timer) return;
  const run = () => runUnpaidPoReminders().catch((err) => console.error('[UnpaidPoReminders] run failed:', err));
  setTimeout(run, 90_000).unref();
  timer = setInterval(run, CHECK_INTERVAL_MS);
  timer.unref();
}

export function stopUnpaidPoReminders(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

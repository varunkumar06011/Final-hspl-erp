/**
 * The rest of the plan: checks (and pour checklists with three sign-offs), office items kept by heads, what blocks an
 * item, the connections between work blocks, the floor grid, and the short answers Miko gives. Read-mostly; every query
 * is scoped by project.
 */
import {
  OFFICE_STATUSES,
  blockSummaries,
  checkComplete,
  downstream,
  floorGrid,
  isLate,
  isPlanHead,
  missingSignOffs,
  needDates,
  officeNeedsAction,
  todayIST,
  words,
  type BlockDef,
  type BlockLinkDef,
  type OfficeKind,
  type SignOff,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { SitePlanError, loadPlan, logEvent, requirePlan } from './site-plan.service';

const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

interface Template {
  code: string;
  kind: string;
  scope?: string;
  title?: string;
  before_text?: string;
  if_missed?: string;
  impact?: string;
  owner?: string;
  authority?: string;
  lead_days?: number;
}
const configOf = (plan: { config: unknown }) => (plan.config ?? {}) as { checkTemplates?: Template[]; blocks?: BlockDef[]; blockLinks?: BlockLinkDef[]; floors?: { code: string; name: string }[] };

// ── Checks ─────────────────────────────────────────────────────────────

export async function listChecks(projectId: string, filter: { activityKey?: string; open?: boolean } = {}) {
  const { plan, activities } = await requirePlan(projectId);
  const templates = new Map((configOf(plan).checkTemplates ?? []).map((t) => [t.code, t]));
  const rows = await prisma.sitePlanCheck.findMany({ where: { projectId, ...(filter.activityKey ? { gateKey: filter.activityKey } : {}) }, orderBy: { key: 'asc' } });
  const names = new Map(activities.map((a) => [a.key, a.name]));
  const userIds = [...new Set(rows.flatMap((r) => [r.siteBy, r.mepBy, r.vendorBy, r.doneBy]).filter((x): x is string => !!x))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const uname = new Map(users.map((u) => [u.id, u.name]));
  const out = rows.map((r) => {
    const t = templates.get(r.template);
    const kind = t?.kind ?? 'site';
    const complete = checkComplete(kind, r);
    return {
      id: r.id, key: r.key, template: r.template, kind, title: r.title, floor: r.floor, gateKey: r.gateKey, gateName: r.gateKey ? names.get(r.gateKey) ?? null : null,
      owner: r.ownerUsername ?? t?.owner ?? null, authority: t?.authority ?? null, beforeText: t?.before_text ?? null, ifMissed: t?.if_missed ?? null, impact: t?.impact ?? null,
      pour: kind === 'pour_check',
      signOffs: {
        SITE: r.siteAt ? { at: r.siteAt, by: r.siteBy ? uname.get(r.siteBy) ?? null : null } : null,
        MEP: r.mepAt ? { at: r.mepAt, by: r.mepBy ? uname.get(r.mepBy) ?? null : null } : null,
        VENDOR: r.vendorAt ? { at: r.vendorAt, by: r.vendorName } : null,
      },
      doneAt: r.doneAt, doneBy: r.doneBy ? uname.get(r.doneBy) ?? null : null,
      complete, missing: kind === 'pour_check' ? missingSignOffs(r) : complete ? [] : (['DONE'] as string[]),
    };
  });
  return filter.open ? out.filter((c) => !c.complete) : out;
}

export interface SignInput {
  who: SignOff | 'DONE';
  /** The vendor's person, typed (the OT/ICU vendor is not a user of the app). */
  name?: string;
  /** Heads only: take a sign-off back. */
  undo?: boolean;
}

export async function signCheck(projectId: string, actor: { id: string; role: string; extraPermissions?: string[] }, checkId: string, input: SignInput) {
  const { plan } = await requirePlan(projectId);
  const row = await prisma.sitePlanCheck.findFirst({ where: { id: checkId, projectId } });
  if (!row) return fail(404, 'That check was not found.', 'NOT_FOUND');
  const kind = (configOf(plan).checkTemplates ?? []).find((t) => t.code === row.template)?.kind ?? 'site';
  const pour = kind === 'pour_check';
  if (pour && input.who === 'DONE') fail(400, 'A pour checklist needs three sign-offs.', 'NEEDS_SIGNOFFS');
  if (!pour && input.who !== 'DONE') fail(400, 'This check is marked done once.', 'SINGLE');
  if (input.undo && !isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head can take a sign-off back.', 'FORBIDDEN');
  const now = input.undo ? null : new Date();
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (input.who === 'VENDOR' && !input.undo && name.length < 2) fail(400, "Type the vendor person's name.", 'NAME_REQUIRED');
  const data =
    input.who === 'SITE' ? { siteAt: now, siteBy: input.undo ? null : actor.id }
    : input.who === 'MEP' ? { mepAt: now, mepBy: input.undo ? null : actor.id }
    : input.who === 'VENDOR' ? { vendorAt: now, vendorBy: input.undo ? null : actor.id, vendorName: input.undo ? null : name }
    : { doneAt: now, doneBy: input.undo ? null : actor.id };
  await prisma.$transaction(async (tx) => {
    await tx.sitePlanCheck.update({ where: { id: row.id }, data });
    await logEvent(tx, { projectId, activityKey: row.gateKey, action: 'CHECK', toData: { check: row.key, who: input.who, undo: !!input.undo, name: name || undefined }, reason: row.title.slice(0, 200), byUserId: actor.id });
  });
  return (await listChecks(projectId)).find((c) => c.id === row.id);
}

// ── Office items ───────────────────────────────────────────────────────

const GATE_KEY: Record<OfficeKind, (d: Record<string, unknown>) => string | null> = {
  APPROVAL: (d) => (typeof d.gate === 'string' ? d.gate : null),
  LONG_LEAD: (d) => (typeof d.need_on_milestone === 'string' ? d.need_on_milestone : null),
  DRAWING: (d) => (typeof d.must_close_before === 'string' ? d.must_close_before : null),
  CONFLICT: () => null,
};

export async function listOffice(projectId: string, now: Date = new Date()) {
  const { activities } = await requirePlan(projectId);
  const today = todayIST(now);
  const byKey = new Map(activities.map((a) => [a.key, a]));
  const rows = await prisma.sitePlanOfficeItem.findMany({ where: { projectId }, orderBy: [{ kind: 'asc' }, { code: 'asc' }] });
  return rows.map((r) => {
    const d = (r.data ?? {}) as Record<string, unknown>;
    const kind = r.kind as OfficeKind;
    const gateKey = GATE_KEY[kind](d);
    const gate = gateKey ? byKey.get(gateKey) ?? null : null;
    const lead = kind === 'APPROVAL' ? Number(d.lead_days) || null : kind === 'LONG_LEAD' ? (Number(d.lead_weeks) || 0) * 7 || null : null;
    const needs = officeNeedsAction(kind, r.status);
    const dates = needDates(gate, lead, today, needs && (kind === 'APPROVAL' || kind === 'LONG_LEAD'));
    const closeBy = typeof d.close_by === 'string' ? d.close_by : null;
    const tasks = Array.isArray(d.tasks) ? (d.tasks as string[]) : [];
    return {
      id: r.id, kind, code: r.code, status: r.status, statuses: OFFICE_STATUSES[kind], note: r.note,
      title: String(d.title ?? d.item ?? ''), detail: typeof d.detail === 'string' ? d.detail : null,
      authority: typeof d.authority === 'string' ? d.authority : null, category: typeof d.category === 'string' ? d.category : null,
      leadDays: kind === 'APPROVAL' ? Number(d.lead_days) || null : null, leadWeeks: kind === 'LONG_LEAD' ? Number(d.lead_weeks) || null : null,
      raisedWith: typeof d.raised_with === 'string' ? d.raised_with : null,
      gateKey, gateName: gate?.name ?? null,
      applyBy: kind === 'APPROVAL' ? dates.startBy : null, orderBy: kind === 'LONG_LEAD' ? dates.startBy : null,
      neededBy: kind === 'DRAWING' ? closeBy : dates.neededBy, forecast: dates.forecast,
      overdue: kind === 'DRAWING' ? needs && !!closeBy && closeBy < today : dates.overdue,
      tasks: tasks.map((k) => ({ key: k, name: byKey.get(k)?.name ?? k })),
    };
  });
}

export async function updateOffice(projectId: string, actor: { id: string }, kind: string, code: string, input: { status?: string; note?: string | null }) {
  const row = await prisma.sitePlanOfficeItem.findUnique({ where: { projectId_kind_code: { projectId, kind, code } } });
  if (!row) return fail(404, 'That item was not found.', 'NOT_FOUND');
  const allowed = OFFICE_STATUSES[kind as OfficeKind] ?? [];
  if (input.status !== undefined && !allowed.includes(input.status)) fail(400, 'That status is not valid.', 'BAD_STATUS');
  await prisma.$transaction(async (tx) => {
    await tx.sitePlanOfficeItem.update({ where: { id: row.id }, data: { ...(input.status !== undefined ? { status: input.status } : {}), ...(input.note !== undefined ? { note: input.note ? String(input.note).slice(0, 300) : null } : {}), updatedBy: actor.id } });
    await logEvent(tx, { projectId, action: 'OFFICE', fromData: { kind, code, status: row.status }, toData: { kind, code, status: input.status ?? row.status }, reason: input.note ?? null, byUserId: actor.id });
  });
  return (await listOffice(projectId)).find((o) => o.kind === kind && o.code === code);
}

// ── Connections, grid, blocking, late ──────────────────────────────────

export async function connections(projectId: string, now: Date = new Date()) {
  const { plan, activities } = await requirePlan(projectId);
  const today = todayIST(now);
  const cfg = configOf(plan);
  const byKey = new Map(activities.map((a) => [a.key, a]));
  const statusOf = (k: string) => {
    const a = byKey.get(k);
    return a && { status: a.status, record: a.isRecord, late: isLate(a, today) };
  };
  return blockSummaries(cfg.blocks ?? [], cfg.blockLinks ?? [], statusOf);
}

export async function grid(projectId: string, now: Date = new Date()) {
  const { plan, activities } = await requirePlan(projectId);
  const floors = (configOf(plan).floors ?? []).filter((f) => !['BLDG', 'SITE'].includes(f.code));
  const rows = floorGrid(activities, floors.map((f) => f.code), todayIST(now));
  const name = new Map(floors.map((f) => [f.code, f.name]));
  return rows.map((r) => ({ ...r, name: name.get(r.floor) ?? r.floor }));
}

/** Finds an item by its code, key or the words in its name. Several matches are returned best first. */
export async function findItems(projectId: string, query: string, limit = 5) {
  const { activities } = await requirePlan(projectId);
  const q = query.trim();
  if (!q) return [];
  const exact = activities.filter((a) => !a.isRecord && (a.key.toLowerCase() === q.toLowerCase() || (a.code ?? '').toLowerCase() === q.toLowerCase()));
  if (exact.length) return exact.slice(0, limit);
  const qw = [...new Set(words(q))];
  if (!qw.length) return [];
  return activities
    .filter((a) => !a.isRecord)
    .map((a) => {
      const nw = words(`${a.name} ${a.floor ?? ''}`);
      const n = qw.filter((w) => nw.some((x) => x === w || (w.length >= 5 && x.startsWith(w)))).length;
      return { a, n, due: a.status === 'DONE' ? 0 : 1 };
    })
    .filter((x) => x.n >= Math.max(1, Math.ceil(qw.length * 0.6)))
    .sort((x, y) => y.n - x.n || y.due - x.due)
    .slice(0, limit)
    .map((x) => x.a);
}

const shortName = (s: string) => (s.length > 70 ? `${s.slice(0, 67)}...` : s);

/** "What is blocking X?" in a few short lines (for Miko and the item dialog). */
export async function blocking(projectId: string, query: string) {
  const { activities, links } = await requirePlan(projectId);
  const hit = (await findItems(projectId, query, 3))[0];
  if (!hit) return { found: false as const, lines: [`I could not find "${query.slice(0, 60)}" in the plan.`] };
  const byKey = new Map(activities.map((a) => [a.key, a]));
  const waits = links
    .filter((l) => l.succKey === hit.key)
    .map((l) => byKey.get(l.predKey))
    .filter((a): a is NonNullable<typeof a> => !!a && !a.isRecord && a.kind !== 'milestone' && a.status !== 'DONE');
  const openChecks = (await listChecks(projectId, { activityKey: hit.key, open: true })).slice(0, 3);
  const lines: string[] = [];
  if (hit.status === 'DONE') lines.push(`${shortName(hit.name)} is done.`);
  else if (!waits.length && !openChecks.length) lines.push(`Nothing is blocking ${shortName(hit.name)}. It can start.`);
  else {
    lines.push(`${shortName(hit.name)} waits for:`);
    for (const w of waits.slice(0, 4)) lines.push(`- ${shortName(w.name)} (${w.status === 'IN_PROGRESS' ? 'in progress' : 'not started'}, forecast ${w.forecastFinish ?? '?'})`);
    if (waits.length > 4) lines.push(`- and ${waits.length - 4} more`);
    for (const c of openChecks) lines.push(`- check open: ${shortName(c.title)}`);
  }
  return { found: true as const, key: hit.key, name: hit.name, status: hit.status, waitingFor: waits.slice(0, 8).map((w) => ({ key: w.key, name: w.name, status: w.status })), openChecks: openChecks.map((c) => c.title), lines };
}

/** "What is late?" in a few short lines. Needs a baseline: before Start tracking nothing is late. */
export async function lateItems(projectId: string, now: Date = new Date()) {
  const loaded = await loadPlan(projectId);
  if (!loaded) return { tracking: false, items: [], lines: ['No plan has been imported yet.'] };
  const today = todayIST(now);
  if (!loaded.plan.trackingStartDate) return { tracking: false, items: [], lines: ['Tracking has not started yet, so nothing is counted as late.'] };
  const late = loaded.activities
    .filter((a) => isLate(a, today))
    .sort((x, y) => Number(y.critical) - Number(x.critical) || String(x.plannedFinish).localeCompare(String(y.plannedFinish)));
  const lines = late.length ? [`${late.length} item${late.length === 1 ? '' : 's'} late:`, ...late.slice(0, 4).map((a) => `- ${shortName(a.name)}, planned ${a.plannedFinish}${a.critical ? ' (critical)' : ''}`)] : ['Nothing is late.'];
  if (late.length > 4) lines.push(`- and ${late.length - 4} more`);
  return { tracking: true, items: late.slice(0, 10).map((a) => ({ key: a.key, name: a.name, plannedFinish: a.plannedFinish, critical: a.critical })), lines };
}

/** How many items wait, directly or not, for this one. */
export async function unblockCount(projectId: string, key: string): Promise<number> {
  const { activities, links } = await requirePlan(projectId);
  const real = new Set(activities.filter((a) => !a.isRecord).map((a) => a.key));
  return [...downstream(links, key)].filter((k) => real.has(k)).length;
}

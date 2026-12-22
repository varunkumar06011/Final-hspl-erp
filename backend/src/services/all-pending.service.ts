import {
  Permission,
  UserRole,
  hasPermission,
  isAdminRole,
  isModuleSwitchedOff,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import {
  MODULE_SWITCH,
  accountants,
  adminFinance,
  approversOf,
  finalizers,
  hasOpenStep,
  own,
  paymentApprovers,
  type Candidate,
  type Workflow,
} from './reminder.service';
import { collectPending, type PendingActionCode, type PendingEntry, type PendingModule, type UniversalViewer } from './universal-pending.service';

// ═══════════════════════════════════════════════════════════
// All Pending (the Universal Pending tab of My Work): one flat, Excel-style list of every
// approval and payment waiting in the project, who each one is waiting on, and for how long.
//
// Read-only. Nothing is stored: the rows come from the same computation Universal Pending
// uses (so amounts are never counted twice and a record leaves the moment it is approved or
// paid); this file only adds "who", "since when", filtering, sorting and paging.
//
// "Pending On" uses the very rules the Send Reminder button uses to pick its recipients, so
// the name in the column is the person the bell reaches.
// ═══════════════════════════════════════════════════════════

export type PendingType = 'APPROVAL' | 'PAYMENT';
export type PendingStatus = 'PENDING_APPROVAL' | 'APPROVED_UNPAID' | 'PARTIALLY_PAID';

export interface Person {
  id: string;
  name: string;
}

export interface AllPendingRow {
  key: string;
  module: PendingModule;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  amount: number | null;
  requestedBy: Person | null;
  requestedAt: string;
  pendingOn: Person[];
  pendingSince: string;
  pendingDays: number;
  pendingType: PendingType;
  status: PendingStatus;
  action: PendingActionCode;
  path: string;
}

type BaseRow = Omit<AllPendingRow, 'pendingDays'>;

const DAY_MS = 86_400_000;
const envCache = process.env.ALL_PENDING_CACHE_MS;
/** How long one project's computed list is reused (ms). 0 turns the cache off. */
const CACHE_MS = envCache !== undefined && envCache !== '' && Number(envCache) >= 0 ? Number(envCache) : 8000;

const SUPER_VIEWER: UniversalViewer = { id: 'all-pending', role: UserRole.ADMIN, extraPermissions: ['*'] };

// ─── Building the full, project-wide list ────────────────────

async function buildRows(projectId: string): Promise<BaseRow[]> {
  const [all, users] = await Promise.all([
    collectPending(projectId, SUPER_VIEWER),
    prisma.user.findMany({
      where: { isActive: true, role: { not: UserRole.PHOTO_UPLOADER } },
      select: { id: true, name: true, role: true, extraPermissions: true, moduleAccess: true },
    }) as unknown as Promise<Candidate[]>,
  ]);

  // Payment requests waiting for approval keep their steps in the generic workflow table.
  const requestIds = all.approvals.filter((e) => e.module === 'PAYMENT').map((e) => e.id);
  const workflows = requestIds.length
    ? await prisma.approvalWorkflow.findMany({
        where: { projectId, entityId: { in: requestIds } },
        select: { entityId: true, approvalPolicy: true, steps: { select: { approverRole: true, approverUserId: true, status: true } } },
      })
    : [];
  const requestFlow = new Map<string, Workflow>(workflows.map((w) => [w.entityId, w as unknown as Workflow]));

  // Names of people who raised records but are no longer active.
  const known = new Map(users.map((u) => [u.id, u.name]));
  const missing = [...new Set([...all.approvals, ...all.payments].map((e) => e.meta?.createdBy).filter((id): id is string => !!id && !known.has(id)))];
  if (missing.length) {
    const extra = await prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, name: true } });
    for (const u of extra) known.set(u.id, u.name);
  }

  const switchedOff = (u: Candidate, module: PendingModule) => {
    const key = MODULE_SWITCH[module];
    return !!key && isModuleSwitchedOff({ role: u.role, extraPermissions: own(u), moduleAccess: u.moduleAccess }, key);
  };

  const rows = new Map<string, BaseRow>();
  const push = (entry: PendingEntry, type: PendingType) => {
    const key = `${entry.module}:${entry.id}:${type}`;
    if (rows.has(key)) return; // never list one record twice
    let who: (u: Candidate[]) => Candidate[];
    if (type === 'PAYMENT') who = accountants;
    else if (entry.module === 'QUOTATION') who = finalizers;
    else if (entry.module === 'BUDGET_REVISION') who = adminFinance;
    else if (entry.module === 'PAYMENT') {
      const wf = requestFlow.get(entry.id) ?? null;
      who = hasOpenStep(wf) ? approversOf(wf) : paymentApprovers;
    } else who = approversOf((entry.meta?.workflow as Workflow | null | undefined) ?? null);

    const pendingOn = who(users)
      .filter((u) => !switchedOff(u, entry.module))
      .map((u) => ({ id: u.id, name: u.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const by = entry.meta?.createdBy ?? null;
    const status: PendingStatus =
      type === 'APPROVAL' ? 'PENDING_APPROVAL' : entry.status === 'PARTIALLY_PAID' ? 'PARTIALLY_PAID' : 'APPROVED_UNPAID';
    rows.set(key, {
      key, module: entry.module, id: entry.id, number: entry.number, description: entry.description, vendor: entry.vendor,
      amount: entry.amount, requestedBy: by && known.has(by) ? { id: by, name: known.get(by)! } : null, requestedAt: entry.since,
      pendingOn, pendingSince: entry.meta?.stageSince ?? entry.since, pendingType: type, status, action: entry.action, path: entry.path,
    });
  };
  for (const e of all.approvals) push(e, 'APPROVAL');
  for (const e of all.payments) push(e, 'PAYMENT');
  return [...rows.values()];
}

// One short-lived copy per project, so paging and re-sorting do not recompute every balance.
const cache = new Map<string, { at: number; rows: Promise<BaseRow[]> }>();
export const clearAllPendingCache = () => cache.clear();

function projectRows(projectId: string): Promise<BaseRow[]> {
  const hit = cache.get(projectId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;
  const rows = buildRows(projectId);
  cache.set(projectId, { at: Date.now(), rows });
  rows.catch(() => cache.delete(projectId));
  return rows;
}

// ─── Who may see which row ───────────────────────────────────

export interface AllPendingViewer extends UniversalViewer {
  id: string;
}

/**
 * Admins see everything. Everyone else sees what is waiting on them or was raised by them,
 * plus the payment stage when they may view financials. A switched-off module hides its rows.
 */
export function canSee(viewer: AllPendingViewer, row: BaseRow): boolean {
  const key = MODULE_SWITCH[row.module];
  if (key && isModuleSwitchedOff({ role: viewer.role, extraPermissions: viewer.directPermissions ?? viewer.extraPermissions, moduleAccess: viewer.moduleAccess }, key)) {
    return false;
  }
  if (isAdminRole(viewer.role) || viewer.extraPermissions?.includes('*')) return true;
  if (row.requestedBy?.id === viewer.id || row.pendingOn.some((p) => p.id === viewer.id)) return true;
  return row.pendingType === 'PAYMENT' && hasPermission(viewer.role, Permission.VIEW_FINANCIALS, viewer.extraPermissions);
}

// ─── Query ───────────────────────────────────────────────────

export const SORT_FIELDS = [
  'number', 'module', 'description', 'vendor', 'amount', 'requestedBy', 'requestedAt', 'pendingOn', 'pendingSince', 'pendingDays', 'status',
] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export const COLUMN_FILTERS = ['number', 'module', 'description', 'vendor', 'requestedBy', 'pendingOn'] as const;

export interface AllPendingQuery {
  q?: string;
  pendingOn?: string[];
  requestedBy?: string[];
  module?: string[];
  pendingType?: PendingType | '';
  status?: string[];
  vendor?: string[];
  /** Inclusive request-date range, YYYY-MM-DD. */
  from?: string;
  to?: string;
  minDays?: number;
  maxDays?: number;
  columns?: Partial<Record<(typeof COLUMN_FILTERS)[number], string>>;
  sortBy?: SortField;
  sortDir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface FacetOption {
  value: string;
  label: string;
  count: number;
}

export interface AllPendingResult {
  rows: AllPendingRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: { count: number; approvalCount: number; paymentCount: number; totalAmount: number; paymentAmount: number };
  options: { pendingOn: FacetOption[]; requestedBy: FacetOption[]; module: FacetOption[]; vendor: FacetOption[] };
}

const norm = (v: unknown) => String(v ?? '').toLowerCase();
const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const day = (iso: string) => iso.slice(0, 10);
export const daysPending = (sinceIso: string, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(sinceIso)) / DAY_MS));

function facet(rows: BaseRow[], pick: (r: BaseRow) => { value: string; label: string }[]): FacetOption[] {
  const out = new Map<string, FacetOption>();
  for (const r of rows) {
    for (const { value, label } of pick(r)) {
      const hit = out.get(value);
      if (hit) hit.count += 1;
      else out.set(value, { value, label, count: 1 });
    }
  }
  return [...out.values()].sort((a, b) => cmp(a.label, b.label));
}

function sortValue(r: AllPendingRow, field: SortField): string | number {
  switch (field) {
    case 'amount': return r.amount ?? -1;
    case 'pendingDays': return r.pendingDays;
    case 'pendingSince': return Date.parse(r.pendingSince);
    case 'requestedAt': return Date.parse(r.requestedAt);
    case 'requestedBy': return r.requestedBy?.name ?? '';
    case 'pendingOn': return r.pendingOn.map((p) => p.name).join(', ');
    case 'description': return r.description ?? '';
    case 'vendor': return r.vendor ?? '';
    case 'status': return r.status;
    case 'module': return r.module;
    default: return r.number;
  }
}

export async function getAllPending(projectId: string, viewer: AllPendingViewer, query: AllPendingQuery = {}): Promise<AllPendingResult> {
  const now = Date.now();
  const visible = (await projectRows(projectId)).filter((r) => canSee(viewer, r));

  const needle = norm(query.q).trim();
  const columns = Object.entries(query.columns ?? {}).filter(([, v]) => (v ?? '').trim()) as [string, string][];
  const pendingOn = new Set(query.pendingOn ?? []);
  const requestedBy = new Set(query.requestedBy ?? []);
  const modules = new Set(query.module ?? []);
  const statuses = new Set(query.status ?? []);
  const vendors = new Set(query.vendor ?? []);

  const matched: AllPendingRow[] = [];
  for (const base of visible) {
    const row: AllPendingRow = { ...base, pendingDays: daysPending(base.pendingSince, now) };
    if (pendingOn.size && !row.pendingOn.some((p) => pendingOn.has(p.id))) continue;
    if (requestedBy.size && !(row.requestedBy && requestedBy.has(row.requestedBy.id))) continue;
    if (modules.size && !modules.has(row.module)) continue;
    if (query.pendingType && row.pendingType !== query.pendingType) continue;
    if (statuses.size && !statuses.has(row.status)) continue;
    if (vendors.size && !(row.vendor && vendors.has(row.vendor))) continue;
    if (query.from && day(row.requestedAt) < query.from) continue;
    if (query.to && day(row.requestedAt) > query.to) continue;
    if (query.minDays != null && row.pendingDays < query.minDays) continue;
    if (query.maxDays != null && row.pendingDays > query.maxDays) continue;
    if (needle) {
      const hay = [row.number, row.description, row.vendor, row.requestedBy?.name, row.module, ...row.pendingOn.map((p) => p.name)].map(norm).join('\n');
      if (!hay.includes(needle)) continue;
    }
    if (columns.length) {
      const fields: Record<string, string> = {
        number: row.number, module: row.module, description: row.description ?? '', vendor: row.vendor ?? '',
        requestedBy: row.requestedBy?.name ?? '', pendingOn: row.pendingOn.map((p) => p.name).join(', '),
      };
      if (columns.some(([k, v]) => !norm(fields[k]).includes(norm(v).trim()))) continue;
    }
    matched.push(row);
  }

  // Longest pending first unless the user sorted by something else.
  const field: SortField = query.sortBy ?? 'pendingDays';
  const dir = (query.sortDir ?? (query.sortBy ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  matched.sort((a, b) => {
    const x = sortValue(a, field);
    const y = sortValue(b, field);
    const diff = typeof x === 'number' && typeof y === 'number' ? x - y : cmp(String(x), String(y));
    return diff !== 0 ? diff * dir : cmp(a.number, b.number) || cmp(a.key, b.key);
  });

  const pageSize = Math.min(Math.max(Math.floor(query.pageSize ?? 25), 1), 200);
  const pages = Math.max(1, Math.ceil(matched.length / pageSize));
  const page = Math.min(Math.max(Math.floor(query.page ?? 1), 1), pages);

  // Each amount is already listed once (see universal-pending.service), so a plain sum does not double count.
  const rupees = (list: AllPendingRow[]) => Math.round(list.reduce((s, r) => s + Math.round((r.amount ?? 0) * 100), 0)) / 100;
  const payments = matched.filter((r) => r.pendingType === 'PAYMENT');

  return {
    rows: matched.slice((page - 1) * pageSize, page * pageSize),
    total: matched.length,
    page,
    pageSize,
    summary: {
      count: matched.length,
      approvalCount: matched.length - payments.length,
      paymentCount: payments.length,
      totalAmount: rupees(matched),
      paymentAmount: rupees(payments),
    },
    // Filter choices come from the records this person may see, never from a fixed list.
    options: {
      pendingOn: facet(visible, (r) => r.pendingOn.map((p) => ({ value: p.id, label: p.name }))),
      requestedBy: facet(visible, (r) => (r.requestedBy ? [{ value: r.requestedBy.id, label: r.requestedBy.name }] : [])),
      module: facet(visible, (r) => [{ value: r.module, label: r.module }]),
      vendor: facet(visible, (r) => (r.vendor ? [{ value: r.vendor, label: r.vendor }] : [])),
    },
  };
}

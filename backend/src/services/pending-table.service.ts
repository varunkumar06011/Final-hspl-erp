// All Pending as a table: the same records the All Pending list shows (requests and POs waiting for
// approval, approved payments waiting to be paid), with who each is pending on, who requested it,
// and server-side filtering, sorting and paging. Read-only; nothing is stored here.
import { prisma } from '../config/prisma';
import { isModuleSwitchedOff } from '@hospital-erp/shared';
import { getPending, type PendingViewer } from './pending.service';
import { REMINDER_SWITCH, STAGE_OF, approversOf, openSteps, own, type Candidate, type ReminderModule, type Workflow } from './reminder.service';
import { paymentFlag, type PaymentFlag } from './payment-flag';
import { holdersAmong, permissionForNext, statusOfStage, type PayoutStatus } from './payout.service';

export type PendingType = 'APPROVAL' | 'PAYMENT';
export interface Person { id: string; name: string }
export type PendingStatus = 'PENDING_APPROVAL' | PayoutStatus;

export interface PendingTableRow {
  key: string;
  module: ReminderModule;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  amount: number | null;
  requestedBy: string | null;
  requestedAt: string;
  /** The people who have to act now (the same people a reminder goes to); empty when nobody can be identified. */
  pendingOn: Person[];
  /** Why nobody is named, when pendingOn is empty: the exact missing data or configuration. */
  unassignedReason: string | null;
  since: string;
  pendingDays: number;
  /** Payments only: delay flag and days overdue (due one day after the last approval); null for approvals. */
  flag: PaymentFlag | null;
  overdueDays: number | null;
  status: PendingStatus;
  pendingType: PendingType;
  /** Payments only: the bank payout in progress (bank reference, return reason, attempts), if one was started. */
  payout: { attempts: number; bankReference: string | null; returnReason: string | null } | null;
  path: string;
  /** The Combined Records entry for this record (a payment opens the PO it is linked to); null when it has no PO. */
  combined: { type: 'mpr' | 'po'; id: string } | null;
}

export const SORT_FIELDS = ['number', 'module', 'description', 'vendor', 'amount', 'requestedBy', 'requestedAt', 'pendingOn', 'since', 'pendingDays', 'status'] as const;
export type SortField = (typeof SORT_FIELDS)[number];
export const COLUMN_FILTERS = ['number', 'module', 'description', 'vendor', 'requestedBy', 'pendingOn', 'status'] as const;
export type ColumnFilter = (typeof COLUMN_FILTERS)[number];

export interface PendingTableQuery {
  /** User ids; '' stands for "unassigned". */
  pendingOn?: string[];
  requestedBy?: string[];
  module?: ReminderModule[];
  pendingType?: PendingType;
  status?: PendingStatus[];
  vendor?: string[];
  /** Requested date range, yyyy-mm-dd, both ends included. */
  from?: string;
  to?: string;
  minDays?: number;
  maxDays?: number;
  flag?: PaymentFlag[];
  q?: string;
  columns?: Partial<Record<ColumnFilter, string>>;
  sort?: SortField;
  dir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
  /** `<module>:<id>`: answer with the page that holds this record (a reminder opens All Pending on it). */
  focus?: string;
}

export interface PendingTableResult {
  rows: PendingTableRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: { count: number; approvalCount: number; paymentCount: number; totalAmount: number; paymentAmount: number };
  options: { pendingOn: Person[]; requestedBy: string[]; module: ReminderModule[]; vendor: string[]; status: PendingStatus[] };
}

const DAY_MS = 86_400_000;
const UNASSIGNED = '';
export const daysPending = (since: string, now = Date.now()) => Math.max(0, Math.floor((now - new Date(since).getTime()) / DAY_MS));

const norm = (v: string | null | undefined) => (v ?? '').toLowerCase();
const sortedUnique = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));

/** Every row the viewer may see, one per record, with the people it is pending on. */
async function buildRows(projectId: string, viewer: PendingViewer): Promise<PendingTableRow[]> {
  const items = await getPending(projectId, viewer);
  if (items.length === 0) return [];
  const moduleOf = (stage: string) => (Object.keys(STAGE_OF) as ReminderModule[]).find((m) => STAGE_OF[m] === stage)!;
  const idsOf = (m: ReminderModule) => items.filter((i) => moduleOf(i.stage) === m).map((i) => i.id);

  const wf = { approvalWorkflow: { select: { approvalPolicy: true, steps: { select: { approverRole: true, approverUserId: true, status: true } } } } } as const;
  const [mprs, pos, pays, payouts, users] = await Promise.all([
    // An MPR's requester is the person it was raised by, else its creator (as the MPR dialog shows it).
    prisma.materialPurchaseRequest.findMany({ where: { projectId, id: { in: idsOf('MPR') } }, select: { id: true, createdAt: true, createdBy: true, requestRaisedById: true, ...wf } }),
    prisma.purchaseOrder.findMany({ where: { projectId, id: { in: idsOf('PO') } }, select: { id: true, createdAt: true, createdBy: true, ...wf } }),
    prisma.paymentRequest.findMany({ where: { projectId, id: { in: idsOf('PAYMENT') } }, select: { id: true, createdAt: true, createdBy: true, poId: true, invoice: { select: { poId: true } } } }),
    prisma.paymentPayout.findMany({ where: { projectId, paymentRequestId: { in: idsOf('PAYMENT') } }, select: { paymentRequestId: true, stage: true, attempts: true, bankReference: true, returnReason: true } }),
    prisma.user.findMany({
      where: { isActive: true, role: { not: 'PHOTO_UPLOADER' } },
      select: { id: true, name: true, role: true, extraPermissions: true, moduleAccess: true },
    }),
  ]);
  const people = users as unknown as Candidate[];
  const nameOf = new Map(people.map((u) => [u.id, u.name]));
  // createdBy here is the original requester: the MPR's raised-by user when set, else whoever created the record.
  const created = new Map<string, { createdAt: Date; createdBy: string }>();
  for (const r of mprs) created.set(r.id, { createdAt: r.createdAt, createdBy: r.requestRaisedById ?? r.createdBy });
  for (const r of [...pos, ...pays]) created.set(r.id, r);
  const poOfPayment = new Map(pays.map((p) => [p.id, p.poId ?? p.invoice?.poId ?? null]));
  const missing = [...created.values()].map((c) => c.createdBy).filter((id) => !nameOf.has(id));
  if (missing.length) {
    for (const u of await prisma.user.findMany({ where: { id: { in: [...new Set(missing)] } }, select: { id: true, name: true } })) nameOf.set(u.id, u.name);
  }
  const workflowOf = new Map<string, Workflow | null>([...mprs, ...pos].map((r) => [r.id, (r.approvalWorkflow as unknown as Workflow | null) ?? null]));
  // A record whose workflow is not linked on the record itself: use the latest workflow raised for it.
  const unlinked = [...workflowOf].filter(([, w]) => !w).map(([id]) => id);
  if (unlinked.length) {
    const found = await prisma.approvalWorkflow.findMany({
      where: { projectId, entityId: { in: unlinked } },
      orderBy: { createdAt: 'asc' },
      select: { entityId: true, approvalPolicy: true, steps: { select: { approverRole: true, approverUserId: true, status: true } } },
    });
    for (const w of found) workflowOf.set(w.entityId, w as unknown as Workflow);
  }

  const payoutOf = new Map(payouts.map((p) => [p.paymentRequestId, p]));
  const now = Date.now();
  return items.map((i): PendingTableRow => {
    const module = moduleOf(i.stage);
    // An approved payment waits on whoever holds the permission for its next payout step (initiate, authorise, verify),
    // the same people a reminder goes to; nobody once it is paid.
    const payout = module === 'PAYMENT' ? payoutOf.get(i.id) ?? null : null;
    const nextPermission = module === 'PAYMENT' ? permissionForNext(payout?.stage) : null;
    const responsible = module === 'PAYMENT' ? (nextPermission ? holdersAmong(people, nextPermission) as Candidate[] : []) : approversOf(workflowOf.get(i.id) ?? null)(people);
    const pendingOn = responsible
      .filter((u) => !isModuleSwitchedOff({ role: u.role, extraPermissions: own(u), moduleAccess: u.moduleAccess }, REMINDER_SWITCH[module]))
      .map((u): Person => ({ id: u.id, name: u.name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const off = (u: Candidate) => isModuleSwitchedOff({ role: u.role, extraPermissions: own(u), moduleAccess: u.moduleAccess }, REMINDER_SWITCH[module]);
    const wf = workflowOf.get(i.id) ?? null;
    const unassignedReason = pendingOn.length ? null : whyNobody(module, wf, responsible, off, nextPermission);
    const c = created.get(i.id);
    return {
      key: `${module}:${i.id}`,
      module,
      id: i.id,
      number: i.number,
      description: i.summary,
      vendor: i.party,
      amount: i.amount,
      requestedBy: c ? nameOf.get(c.createdBy) ?? null : null,
      requestedAt: (c?.createdAt ?? new Date(i.since)).toISOString(),
      pendingOn,
      unassignedReason,
      since: i.since,
      pendingDays: daysPending(i.since, now),
      ...(module === 'PAYMENT' ? paymentFlag(i.since, payout?.stage === 'PAID', now) : { flag: null, overdueDays: null }),
      status: module === 'PAYMENT' ? statusOfStage(payout?.stage) : 'PENDING_APPROVAL',
      pendingType: module === 'PAYMENT' ? 'PAYMENT' : 'APPROVAL',
      payout: payout ? { attempts: payout.attempts, bankReference: payout.bankReference, returnReason: payout.returnReason } : null,
      path: i.path,
      combined: module === 'MPR' ? { type: 'mpr', id: i.id } : module === 'PO' ? { type: 'po', id: i.id } : poOfPayment.get(i.id) ? { type: 'po', id: poOfPayment.get(i.id)! } : null,
    };
  });
}

const columnValue = (r: PendingTableRow, c: ColumnFilter): string => (c === 'pendingOn' ? r.pendingOn.map((p) => p.name).join(' ') : String(r[c] ?? ''));

function matches(r: PendingTableRow, q: PendingTableQuery): boolean {
  if (q.pendingOn?.length && !q.pendingOn.some((id) => (id === UNASSIGNED ? r.pendingOn.length === 0 : r.pendingOn.some((p) => p.id === id)))) return false;
  if (q.requestedBy?.length && !q.requestedBy.includes(r.requestedBy ?? '')) return false;
  if (q.module?.length && !q.module.includes(r.module)) return false;
  if (q.pendingType && r.pendingType !== q.pendingType) return false;
  if (q.status?.length && !q.status.includes(r.status)) return false;
  if (q.vendor?.length && !q.vendor.includes(r.vendor ?? '')) return false;
  const day = r.requestedAt.slice(0, 10);
  if (q.from && day < q.from) return false;
  if (q.to && day > q.to) return false;
  if (q.flag?.length && !(r.flag && q.flag.includes(r.flag))) return false;
  if (q.minDays != null && r.pendingDays < q.minDays) return false;
  if (q.maxDays != null && r.pendingDays > q.maxDays) return false;
  for (const [col, text] of Object.entries(q.columns ?? {})) {
    if (text && !norm(columnValue(r, col as ColumnFilter)).includes(norm(text.trim()))) return false;
  }
  const needle = norm(q.q?.trim());
  if (needle) {
    const hay = [r.number, r.module, r.description, r.vendor, r.requestedBy, r.pendingOn.map((p) => p.name).join(' '), r.status, r.amount != null ? String(r.amount) : ''].map(norm).join('\n');
    if (!needle.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  return true;
}

const sortKey = (r: PendingTableRow, f: SortField): string | number => {
  switch (f) {
    case 'amount': return r.amount ?? -1;
    case 'pendingDays': return r.pendingDays;
    case 'since': return r.since;
    case 'requestedAt': return r.requestedAt;
    case 'pendingOn': return norm(r.pendingOn[0]?.name);
    default: return norm(String(r[f] ?? ''));
  }
};

/** The exact reason nobody can be named for a record, from the workflow and the user list. */
export function whyNobody(module: ReminderModule, wf: Workflow | null, holders: Candidate[], switchedOff: (u: Candidate) => boolean, permission: string | null = null): string {
  if (module === 'PAYMENT') {
    const step = permission === 'AUTHORIZE_PAYOUT' ? 'Payout: Authorise at bank' : permission === 'VERIFY_PAYOUT' ? 'Payout: Verify next day' : 'Payout: Initiate payments';
    return `No active user has been given "${step}" in Module Access, so nobody can be named for this payment's next step.`;
  }
  if (!wf) return 'No approval workflow exists for this record, so no approval step can be matched to a person.';
  const steps = openSteps(wf);
  if (steps.length === 0) return 'The approval workflow has no step left open, although the record still shows as waiting.';
  const roles = [...new Set(steps.map((s) => s.approverRole))];
  if (holders.length && holders.every(switchedOff)) return `The holders of ${roles.join(' / ')} (${holders.map((u) => u.name).join(', ')}) have this module switched off.`;
  return `Waiting for ${roles.join(' / ')}: no active user holds ${roles.length > 1 ? 'any of those roles' : 'that role'}.`;
}

/** Everyone any record is pending on (by id), then "unassigned" (id '') when some record has nobody. */
function pendingOnOptions(rows: PendingTableRow[]): Person[] {
  const byId = new Map<string, Person>();
  for (const r of rows) for (const p of r.pendingOn) byId.set(p.id, p);
  const people = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return rows.some((r) => r.pendingOn.length === 0) ? [...people, { id: UNASSIGNED, name: '' }] : people;
}

export async function getPendingTable(projectId: string, viewer: PendingViewer, query: PendingTableQuery): Promise<PendingTableResult> {
  const all = await buildRows(projectId, viewer);
  const filtered = all.filter((r) => matches(r, query));

  const field = query.sort ?? 'pendingDays';
  const dir = (query.dir ?? 'desc') === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    const x = sortKey(a, field);
    const y = sortKey(b, field);
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    // Ties: longest pending first, then number, so paging never shuffles rows.
    return c * dir || b.pendingDays - a.pendingDays || a.number.localeCompare(b.number);
  });

  const pageSize = Math.min(200, Math.max(1, query.pageSize ?? 50));
  const at = query.focus ? filtered.findIndex((r) => r.key === query.focus) : -1;
  const page = at >= 0 ? Math.floor(at / pageSize) + 1 : Math.max(1, query.page ?? 1);
  const money = (rows: PendingTableRow[]) => rows.reduce((s, r) => s + (r.amount ?? 0), 0);
  return {
    rows: filtered.slice((page - 1) * pageSize, page * pageSize),
    total: filtered.length,
    page,
    pageSize,
    summary: {
      count: filtered.length,
      approvalCount: filtered.filter((r) => r.pendingType === 'APPROVAL').length,
      paymentCount: filtered.filter((r) => r.pendingType === 'PAYMENT').length,
      totalAmount: money(filtered),
      paymentAmount: money(filtered.filter((r) => r.pendingType === 'PAYMENT')),
    },
    options: {
      pendingOn: pendingOnOptions(all),
      requestedBy: sortedUnique(all.map((r) => r.requestedBy)),
      module: (['MPR', 'PO', 'PAYMENT'] as ReminderModule[]).filter((m) => all.some((r) => r.module === m)),
      vendor: sortedUnique(all.map((r) => r.vendor)),
      status: (['PENDING_APPROVAL', 'APPROVED_UNPAID', 'AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'PAYMENT_RETURNED', 'REPAYMENT_INITIATED'] as PendingStatus[]).filter((s) => all.some((r) => r.status === s)),
    },
  };
}

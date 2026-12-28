import type { QueryClient, Query } from '@tanstack/react-query';

/**
 * Unified data sync (client half). One table of "what depends on what".
 *
 * The server tells every open screen which database tables changed
 * (`SocketEvents.DATA_CHANGED`, see `hooks/useDataSync.ts`). A change in any
 * table of a group refreshes every screen of the whole group, because they show
 * the same facts: a vendor renamed, a payment recorded or a quantity corrected
 * must show on the PO, the invoice, the ledger, the dashboard and the combined
 * record alike. Only queries on screen are refetched; the rest are marked
 * stale and refetch when opened.
 *
 * Adding a screen: its React Query key should start with its API path
 * ('/pos', ...). Add the root to a group below only if it is a new root.
 * An unknown table refreshes everything (safe default), so nothing is missed.
 */

/** Purchases, money and stock are one connected system: any change refreshes all of it. */
const COMMERCE_ROOTS = [
  '/vendors', '/quotations', '/pos', '/purchase-orders', '/material-purchase-requests', 'mprs',
  '/goods-receipts', '/gate-passes', '/invoices', '/payments', '/payment-sheets', '/site-bills',
  '/combined-records', '/vouchers', '/journal-vouchers', '/ledgers', '/bank-accounts',
  '/cash-accounts', '/owner-accounts', '/budget-heads', '/budget-revisions', '/finance-reports',
  '/transaction-register', '/inventory', '/stock-entries', '/assets', '/catalog', '/proof-numbers',
  '/related-records', '/edit-access', '/contracts', 'part-balance', 'contract-summary', 'pending-items', 'stalled',
  '/stalled', '/duplicates', '/gst-records', '/accounting-reports', '/payment-reports',
];

/** Site work. Linked to purchases only through tasks that reference quotations / POs. */
const SITE_ROOTS = ['/phases', '/work-tasks', '/labour', '/payroll', '/photos', '/inspections', '/issues', '/activities', '/site-plan', '/site-work'];

const DOCUMENT_ROOTS = ['/documents', '/document-library'];

/** Shown on top of everything: refreshed after any change. */
const ALWAYS_ROOTS = ['/dashboard', '/my-work', '/pending', 'activity-log', '/audit-logs', '/notifications'];

const COMMERCE_MODELS = new Set([
  'Vendor', 'VendorBankAccount', 'VendorMaterial', 'Quotation', 'QuotationItem', 'PurchaseOrder', 'POItem',
  'POItemLedgerPost', 'VendorInvoice', 'PaymentRequest', 'Payment', 'PaymentAllocation', 'BillIdentity', 'DuplicateAttempt', 'PaymentSheet', 'PaymentSheetNarration',
  'ApprovalWorkflow', 'ApprovalStep', 'ApprovalSignature', 'GatePass', 'GatePassItem', 'GoodsReceipt',
  'GoodsReceiptItem', 'InventoryItem', 'InventoryTransaction', 'StockEntry', 'StockEntryItem', 'Asset',
  'AssetMovement', 'AssetScan', 'AssetMaintenance', 'Contract', 'ContractMilestone', 'BudgetHead',
  'BudgetRevision', 'BankAccount', 'BankTransaction', 'CashAccount', 'CashTransaction', 'OwnerAccount',
  'JournalVoucher', 'JournalEntry', 'Ledger', 'LedgerCustomGroup', 'LedgerEntry', 'BillSettlement',
  'MaterialPurchaseRequest', 'MaterialPurchaseRequestItem', 'EditAccessRequest', 'CatalogItem', 'CatalogItemSpec', 'DuplicateFlag',
  'Project', 'DropdownOption',
]);
const SITE_MODELS = new Set(['Phase', 'Activity', 'SitePhoto', 'Issue', 'WorkTask', 'WorkTaskQuotation', 'Inspection', 'Staff', 'StaffAttendance', 'SitePlan', 'SitePlanActivity', 'SitePlanLink', 'SitePlanEvent', 'SitePlanReport', 'SitePlanReportLine', 'SitePlanWarning', 'SitePlanCheck', 'SitePlanOfficeItem', 'SitePlanVendorQuote', 'SitePlanPhotoReport']);
const DOCUMENT_MODELS = new Set(['Document']);
/** Rows that hang off any record (keys carry the entity, not a path). */
const SATELLITE_ROOTS: Record<string, string[]> = {
  Comment: ['comments'],
  Attachment: ['attachments', 'comments'],
  User: ['/auth/users', 'users', '/work-tasks/assignable-users'],
};

/** Keys that never depend on business tables. */
const NEVER_REFRESH = ['/auth/me', 'chat', 'assistant-status', 'assistant-flows', 'combined-proof-blob'];

const matchesRoot = (k0: string, root: string) => k0 === root || k0.startsWith(`${root}/`);

export interface ChangedModel {
  model: string;
}

/** The query roots to refresh for a set of changed tables, or 'all' when one is unknown. */
export function rootsForModels(models: string[]): string[] | 'all' {
  const roots = new Set<string>(ALWAYS_ROOTS);
  for (const model of models) {
    if (COMMERCE_MODELS.has(model)) COMMERCE_ROOTS.forEach((r) => roots.add(r));
    else if (SITE_MODELS.has(model)) {
      SITE_ROOTS.forEach((r) => roots.add(r));
      // Tasks link to quotations and POs: refresh the purchase lists a task points at.
      if (model === 'WorkTask' || model === 'WorkTaskQuotation') ['/quotations', '/pos'].forEach((r) => roots.add(r));
    } else if (DOCUMENT_MODELS.has(model)) DOCUMENT_ROOTS.forEach((r) => roots.add(r));
    else if (SATELLITE_ROOTS[model]) SATELLITE_ROOTS[model].forEach((r) => roots.add(r));
    else return 'all';
  }
  return [...roots];
}

export function isRefreshable(query: Query, roots: string[] | 'all'): boolean {
  const k0 = query.queryKey[0];
  if (typeof k0 !== 'string') return roots === 'all';
  if (NEVER_REFRESH.some((r) => matchesRoot(k0, r))) return false;
  if (roots === 'all') return true;
  return roots.some((r) => matchesRoot(k0, r));
}

/** Refreshes every query that shows data of the given tables. */
export function refreshForModels(queryClient: QueryClient, models: string[]): void {
  if (models.length === 0) return;
  const roots = rootsForModels(models);
  void queryClient.invalidateQueries({ predicate: (q) => isRefreshable(q, roots) });
}

/** API path ('/pos/123/approve') -> the tables of its group, for refreshing right after our own save. */
export function modelsForApiPath(path: string): string[] {
  const root = `/${path.replace(/^\/+/, '').split(/[/?]/)[0]}`;
  if (matchesRoot(root, '/comments') || matchesRoot(root, '/attachments')) return ['Comment', 'Attachment'];
  if (SITE_ROOTS.some((r) => matchesRoot(root, r))) return ['WorkTask'];
  if (DOCUMENT_ROOTS.some((r) => matchesRoot(root, r))) return ['Document'];
  if (COMMERCE_ROOTS.some((r) => matchesRoot(root, r)) || ['/budget-heads', '/ledgers', '/projects'].includes(root)) return ['PurchaseOrder'];
  return [];
}

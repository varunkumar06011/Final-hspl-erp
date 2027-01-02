import { Permission } from '@hospital-erp/shared';

/**
 * Presentation + access rules for the search index.
 *
 * What gets INDEXED is never listed here: the indexer reads the Prisma schema
 * and picks up every model and text/number/date column automatically, so new
 * tables and fields are searchable the moment they are migrated.
 *
 * This file only answers two questions the schema cannot:
 *   1. Where does a result open in the app, and who may see it?   (REGISTRY)
 *   2. Which tables are deliberately kept out of search?          (EXCLUDED_MODELS)
 *
 * A model with no REGISTRY entry is still indexed and still searchable; its
 * results are shown to admin roles only, with a humanised name and no link.
 * Adding a page for it later is a one-line entry below.
 */

export interface EntityRegistration {
  /** Human type name shown on results ("Purchase Order"). Defaults to the humanised model name. */
  label?: string;
  /** In-app route that opens the record. `row` holds the record's scalar columns. */
  path?: (id: string, row: Record<string, unknown>) => string | null;
  /** Permission required to see these results — mirror the module's list endpoint. */
  permission?: Permission;
  /** Preferred columns for the result title, first non-empty wins. Derived from the schema when omitted. */
  title?: string[];
  /** Extra columns appended to the subtitle. */
  subtitle?: string[];
}

const byId =
  (base: string) =>
  (id: string): string =>
    `${base}?id=${id}`;

export const REGISTRY: Record<string, EntityRegistration> = {
  Vendor: { path: byId('/vendors'), permission: Permission.VIEW_FINANCIALS, title: ['name'], subtitle: ['vendorCode'] },
  Quotation: { path: byId('/quotations'), permission: Permission.VIEW_FINANCIALS, title: ['quotationNumber'] },
  PurchaseOrder: { label: 'Purchase Order', path: byId('/pos'), permission: Permission.VIEW_FINANCIALS, title: ['poNumber'], subtitle: ['contractTitle', 'periodLabel', 'reimburseTo'] },
  VendorInvoice: { label: 'Invoice', path: byId('/invoices'), permission: Permission.VIEW_FINANCIALS, title: ['invoiceCode', 'invoiceNumber'], subtitle: ['invoiceNumber'] },
  PaymentRequest: { label: 'Payment Request', path: byId('/payments'), permission: Permission.VIEW_FINANCIALS, title: ['paymentCode', 'requestNumber'] },
  PaymentSheet: { label: 'Payment Sheet', path: () => '/payments', permission: Permission.VIEW_FINANCIALS },
  JournalVoucher: { label: 'Voucher', path: byId('/vouchers'), permission: Permission.VIEW_FINANCIALS, title: ['jvNumber'] },
  Ledger: { path: byId('/ledgers'), permission: Permission.VIEW_FINANCIALS },
  BankAccount: { label: 'Bank Account', path: byId('/bank-accounts'), permission: Permission.VIEW_FINANCIALS, title: ['accountName'], subtitle: ['bankName', 'accountNumber'] },
  CashAccount: { label: 'Cash Account', path: byId('/cash-accounts'), permission: Permission.VIEW_FINANCIALS },
  OwnerAccount: { label: 'Owner Account', path: byId('/owner-accounts'), permission: Permission.VIEW_FINANCIALS, title: ['ownerName'] },
  BudgetHead: { label: 'Budget Head', path: byId('/budget-heads'), permission: Permission.VIEW_FINANCIALS, title: ['particulars'] },
  BudgetRevision: {
    label: 'Budget Revision',
    path: (_id, row) => (row.budgetHeadId ? `/budget-heads?id=${row.budgetHeadId}` : '/budget-heads'),
    permission: Permission.VIEW_FINANCIALS,
    title: ['newParticulars', 'oldParticulars'],
  },
  Contract: { path: byId('/contracts'), permission: Permission.VIEW_FINANCIALS },
  GoodsReceipt: { label: 'Goods Receipt', path: byId('/goods-receipts'), permission: Permission.VIEW_FINANCIALS, title: ['receiptNumber'] },
  StockEntry: { label: 'Stock Entry', path: () => '/inventory', permission: Permission.MANAGE_INVENTORY, title: ['entryNumber'] },
  GatePass: { label: 'Gate Pass', path: byId('/gate-passes'), permission: Permission.VIEW_GATE_PASSES, title: ['passNumber'] },
  MaterialPurchaseRequest: {
    label: 'Material Request',
    // Site bills are kept out of the MPR list; they live on the Site Bills page.
    path: (id, row) => (row.isSiteBill ? `/site-bills?search=${encodeURIComponent(String(row.mprNumber ?? ''))}` : `/material-purchase-requests?id=${id}`),
    permission: Permission.VIEW_MPR,
    title: ['mprNumber'],
    subtitle: ['billShopName'],
  },
  InventoryItem: { label: 'Inventory Item', path: (id) => `/assets/${id}`, title: ['name'], subtitle: ['sku', 'category'] },
  Asset: {
    path: (_id, row) => (row.inventoryItemId ? `/assets/${row.inventoryItemId}` : '/assets'),
    permission: Permission.MANAGE_INVENTORY,
    title: ['assetId'],
    subtitle: ['serialNumber'],
  },
  WorkTask: { label: 'Work Task', path: byId('/work'), title: ['title'] },
  Issue: { path: byId('/issues'), title: ['title'] },
  Inspection: { path: byId('/inspections') },
  Staff: { label: 'Labour', path: byId('/labour') },
  SitePhoto: { label: 'Site Photo', path: byId('/photos'), title: ['caption'] },
  ProgressPhoto: { label: 'Progress Photo', path: byId('/construction-progress'), title: ['caption'] },
  ProgressStage: { label: 'Progress Stage', path: byId('/construction-progress'), title: ['name'] },
};

/**
 * Tables intentionally kept out of search, with the reason. Everything else in
 * the schema is indexed automatically. (A test fails if a model is neither
 * indexable nor listed here, so new tables are always a conscious decision.)
 */
export const EXCLUDED_MODELS: Record<string, string> = {
  BillIdentity: 'duplicate-detection keys; the bills themselves are searchable',
  InvestorSignIn: 'sign-in log of investor logins; super admins see it on Module Access',
  EditAccessRequest: 'short-lived approval requests; they live in My Work, not in search',
  DuplicateAttempt: 'refused attempts; shown on the Duplicate Bill Review page',
  IdempotencyKey: 'request replay cache with raw response bodies',
  User: 'shared across projects; managed from the Users page',
  Document: 'general documents can be PIN-locked; their names must not leak through search',
  ProgressAiPhoto: 'legacy table of the removed AI card; nothing reads it any more',
  Project: 'the tenant itself, not project data',
  PushSubscription: 'device tokens',
  VendorBankAccount: 'bank account numbers are not searchable; the vendor page shows them',
  AppNotification: 'per-user inbox, not shared records',
  SitePlan: 'the road-to-opening plan has its own screen (/site-plan); 775 rows would bury every other result',
  SitePlanActivity: 'the road-to-opening plan has its own screen (/site-plan) with filters',
  SitePlanLink: 'plan links, technical',
  SitePlanEvent: 'plan history, shown on the item',
  SitePlanVendorQuote: 'equipment vendor quotes are listed on the plan screen (Office)',
  SitePlanCheck: 'plan checks are listed on the plan screen',
  SitePlanOfficeItem: 'office items (approvals, long-lead, drawings, conflicts) are listed on the plan screen',
  SitePlanWarning: 'plan warnings are shown on the plan screen and in My Work',
  SitePlanReport: 'daily work reports have their own screen (Today\'s work)',
  SitePlanReportLine: 'daily work reports have their own screen (Today\'s work)',
  SitePlanPhotoReport: 'site photo reports are reviewed on the plan screen',
  PendingReminder: 'reminder audit trail; shown in the reminder history dialog',
  AuditLog: 'system trail with raw JSON snapshots; has its own page',
  AssetScan: 'high-volume scan log',
  AssetMovement: 'high-volume movement log',
  ApprovalWorkflow: 'plumbing; approvals surface on the record they belong to',
  ApprovalStep: 'plumbing; approvals surface on the record they belong to',
  UserSignature: 'private; only its owner may read it',
  ApprovalSignature: 'signature image; never searchable',
  LedgerEntry: 'derived copy of voucher lines',
  POItemLedgerPost: 'link table',
  StaffAttendance: 'daily log',
  LedgerCustomGroup: 'chart-of-accounts grouping label',
  PaymentSheetNarration: 'free-form page note',
  DropdownOption: 'configuration values',
  BankTransaction: 'high-volume ledger rows; use the Transaction Register',
  CashTransaction: 'high-volume ledger rows; use the Transaction Register',
  InventoryTransaction: 'high-volume stock ledger',
  BillSettlement: 'link table',
  WorkTaskQuotation: 'link table',
  AssistantAction: 'AI assistant action log; per-user, not shared records',
  CatalogItem: 'item catalog shared by every project (not project data); its names are already searchable on the lines that use them',
  CatalogItemSpec: 'specification list of a catalog item',
  ChatConversation: 'private conversations; only members may read them',
  ChatMember: 'private conversations; only members may read them',
  ChatMessage: 'private conversations; only members may read them',
  ChatAttachment: 'private conversations; only members may read them',
  ProofNumber: 'bookkeeping for papers; shown on the record it belongs to',
  FileFingerprint: 'file hashes, technical',
  DuplicateFlag: 'admin-only review list with its own page (Possible duplicates)',
};

/**
 * Columns never indexed, whatever the model: secrets, credentials, storage
 * paths and technical blobs. Matched against the column name.
 */
export const SENSITIVE_COLUMN =
  /hash|token|password|secret|otp|signature|firebase|filepath|url|photoproof|mimetype|useragent|regeneration|mentions|prefs|snapshot|bankaccountnumber/i;

/** Limits that keep one record from dominating memory or results. */
export const LIMITS = {
  childrenPerParent: 80,
  charsPerSection: 400,
  sectionsPerDoc: 120,
  jsonStringsPerField: 40,
  maxResults: 100,
  residentProjects: 6,
} as const;

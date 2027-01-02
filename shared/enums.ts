// ═══════════════════════════════════════════════════════════
// Enums — defined ONCE here, imported by both frontend and backend
// Prisma schema and frontend dropdowns/badges both reference this file
// ═══════════════════════════════════════════════════════════

export enum UserRole {
  SUPERVISOR = 'SUPERVISOR',
  ACCOUNTANT = 'ACCOUNTANT',
  SITE_SUPERVISOR = 'SITE_SUPERVISOR',
  PROJECT_HEAD = 'PROJECT_HEAD',
  HEAD_OF_CONSTRUCTION = 'HEAD_OF_CONSTRUCTION',
  ACCOUNTS_HEAD = 'ACCOUNTS_HEAD',
  ADMIN = 'ADMIN',
  ADMIN_2 = 'ADMIN_2',
  /** View-only owner login with a daily sign-in limit; see shared/investor.ts. */
  INVESTOR = 'INVESTOR',
  // Dynamic admin roles (ADMIN_3, ADMIN_4, ...) are generated at runtime.
  // They are NOT in this enum but are valid roles stored in the DB.
  // Use isAdminRole() to check if a role string is any admin role.
}

/**
 * Returns true if the given role string is any admin role —
 * either the fixed ADMIN / ADMIN_2 enum values, or a dynamic
 * ADMIN_N (N >= 3) generated at runtime.
 */
/** Who may release or confirm a duplicate bill: Accounts Head, admins and super admins. */
export function canReviewDuplicateBills(role: string, extraPermissions?: readonly string[] | null): boolean {
  return role === 'ACCOUNTS_HEAD' || isAdminRole(role) || !!extraPermissions?.includes('*');
}

export function isAdminRole(role: string): boolean {
  if (!role) return false;
  if (role === UserRole.ADMIN || role === UserRole.ADMIN_2) return true;
  // Match ADMIN_3, ADMIN_4, ... ADMIN_99
  return /^ADMIN_\d+$/.test(role);
}

/**
 * Returns a display label for any role, including dynamic admin roles.
 * ADMIN → "Admin 1", ADMIN_2 → "Admin 2", ADMIN_3 → "Admin 3", etc.
 */
export function getRoleLabel(role: string): string {
  const labels: Record<string, string> = {
    [UserRole.SUPERVISOR]: 'Supervisor',
    [UserRole.ACCOUNTANT]: 'Accountant',
    [UserRole.SITE_SUPERVISOR]: 'Site Supervisor',
    [UserRole.PROJECT_HEAD]: 'Project Head',
    [UserRole.HEAD_OF_CONSTRUCTION]: 'Head of Construction',
    [UserRole.ACCOUNTS_HEAD]: 'Accounts Head',
    [UserRole.ADMIN]: 'Admin 1',
    [UserRole.ADMIN_2]: 'Admin 2',
    [UserRole.INVESTOR]: 'Investor',
  };
  if (labels[role]) return labels[role];
  if (/^ADMIN_\d+$/.test(role)) {
    const num = role.split('_')[1];
    return `Admin ${num}`;
  }
  return role;
}

/**
 * Given a list of existing role strings, returns the next available
 * admin role string (ADMIN_3, ADMIN_4, ...).
 * ADMIN and ADMIN_2 are reserved; dynamic numbering starts at 3.
 */
export function getNextAdminRole(existingRoles: string[]): string {
  const adminNumbers = new Set<number>();
  for (const r of existingRoles) {
    if (r === UserRole.ADMIN) adminNumbers.add(1);
    else if (r === UserRole.ADMIN_2) adminNumbers.add(2);
    else if (/^ADMIN_(\d+)$/.test(r)) adminNumbers.add(parseInt(r.split('_')[1], 10));
  }
  let next = 3;
  while (adminNumbers.has(next)) next++;
  return `ADMIN_${next}`;
}

export const APPROVER_ROLES = [
  UserRole.PROJECT_HEAD,
  UserRole.HEAD_OF_CONSTRUCTION,
  UserRole.ACCOUNTS_HEAD,
  UserRole.ADMIN,
  UserRole.ADMIN_2,
] as const;

/** The four people whose digital signature is printed on a PO (everyone may save one; only these are applied). */
export const PO_SIGNING_ROLES: string[] = [
  UserRole.PROJECT_HEAD,
  UserRole.HEAD_OF_CONSTRUCTION,
  UserRole.ADMIN,
  UserRole.ADMIN_2,
];

/**
 * First-level approvers for POs and quotations. One of them must approve
 * before the request reaches the admins (HEAD_THEN_ADMIN approval policy).
 */
export const FIRST_LEVEL_APPROVER_ROLES = [
  UserRole.PROJECT_HEAD,
  UserRole.HEAD_OF_CONSTRUCTION,
] as const;

export function isFirstLevelApproverRole(role: string): boolean {
  return FIRST_LEVEL_APPROVER_ROLES.some((r) => r === role);
}

/**
 * Who approves or rejects MPRs: the Project Head only. The Head of Construction
 * still approves POs, invoices and gate passes, but no longer MPRs. (A super
 * admin can always override.)
 */
export const MPR_APPROVER_ROLES: readonly UserRole[] = [UserRole.PROJECT_HEAD];

export function isMprApproverRole(role: string): boolean {
  return MPR_APPROVER_ROLES.some((r) => r === role);
}

/**
 * Returns true if the given role can approve POs, quotations, etc.
 * Includes all dynamic admin roles (ADMIN_3, ADMIN_4, ...).
 */
export function isApproverRole(role: string): boolean {
  if (APPROVER_ROLES.some((r) => r === role)) return true;
  return isAdminRole(role);
}

export enum ProjectStatus {
  PLANNED = 'PLANNED',
  ACTIVE = 'ACTIVE',
  ON_HOLD = 'ON_HOLD',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

export enum VendorStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
  BLACKLISTED = 'BLACKLISTED',
}

// VENDOR — a recurring vendor we maintain a relationship with (steel, cement,
// other high-value construction material/contract suppliers). Goes through
// the full MPR → Quotation → PO flow.
// NON_VENDOR — a one-off/occasional supplier (transport, small local
// purchases). Raised the same way via an MPR, but skips the Quotation step
// entirely — the MPR is approved and then closed directly against an
// uploaded receipt/bill.
export enum VendorType {
  VENDOR = 'VENDOR',
  NON_VENDOR = 'NON_VENDOR',
}

export enum VendorCategory {
  LABOUR_SUPPLIER = 'LABOUR_SUPPLIER',
  ELECTRICAL_CONTRACTOR = 'ELECTRICAL_CONTRACTOR',
  WOOD_WORK_CONTRACTOR = 'WOOD_WORK_CONTRACTOR',
  MACHINERY_SUPPLIER = 'MACHINERY_SUPPLIER',
  TOOL_SUPPLIER = 'TOOL_SUPPLIER',
  MATERIAL_SUPPLIER = 'MATERIAL_SUPPLIER',
  SUBCONTRACTOR = 'SUBCONTRACTOR',
  SERVICE_PROVIDER = 'SERVICE_PROVIDER',
  EQUIPMENT_SUPPLIER = 'EQUIPMENT_SUPPLIER',
  OTHER = 'OTHER',
}

export enum QuotationStatus {
  DRAFT = 'DRAFT',
  SUBMITTED = 'SUBMITTED',
  UNDER_REVIEW = 'UNDER_REVIEW',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CONVERTED_TO_PO = 'CONVERTED_TO_PO',
  CANCELLED = 'CANCELLED',
  DELETED = 'DELETED',
}

export enum POStatus {
  DRAFT = 'DRAFT',
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  DELIVERED = 'DELIVERED',
  PARTIALLY_DELIVERED = 'PARTIALLY_DELIVERED',
  CANCELLED = 'CANCELLED',
  DELETED = 'DELETED',
}

// Material Purchase Request (MPR) — internal request raised by company,
// shared with vendors as PDF so they can respond with quotations.
export enum MPRStatus {
  DRAFT = 'DRAFT',
  SUBMITTED = 'SUBMITTED', // submitted and pending the approval workflow (Kaushal / Nagarjuna / Ashok)
  APPROVED = 'APPROVED', // approval workflow completed — vendor MPRs can now raise a Quotation; non-vendor MPRs can attach a receipt and close
  REJECTED = 'REJECTED',
  QUOTATIONS_RECEIVED = 'QUOTATIONS_RECEIVED',
  CLOSED = 'CLOSED',
  CANCELLED = 'CANCELLED',
}

// Whether an MPR is requesting physical materials or a service/labour
// engagement — same workflow (approval → vendor → PO/receipt), different
// form fields and PDF wording.
export enum MPRRequestType {
  MATERIAL = 'MATERIAL',
  SERVICE = 'SERVICE',
}

export enum InvoiceVerificationStatus {
  PENDING = 'PENDING',
  VERIFIED = 'VERIFIED',
  REJECTED = 'REJECTED',
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  PAID = 'PAID',
  ADVANCE_PAID = 'ADVANCE_PAID',
  PARTIALLY_PAID = 'PARTIALLY_PAID',
  CANCELLED = 'CANCELLED',
  DELAYED = 'DELAYED',
  OTHER = 'OTHER',
}

export enum StockStatus {
  PENDING = 'PENDING',
  RECEIVED = 'RECEIVED',
  ON_THE_WAY = 'ON_THE_WAY',
  YET_TO_START = 'YET_TO_START',
}

export enum PaymentMode {
  BANK_TRANSFER = 'BANK_TRANSFER',
  CHEQUE = 'CHEQUE',
  CASH = 'CASH',
  UPI = 'UPI',
  DD = 'DD',
}

export enum ApprovalStatus {
  CREATED = 'CREATED',
  VERIFICATION = 'VERIFICATION',
  APPROVAL_1 = 'APPROVAL_1',
  APPROVAL_2 = 'APPROVAL_2',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  PAID = 'PAID',
}

export enum ApprovalStepStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

export enum InventoryTxnType {
  IN = 'IN',
  OUT = 'OUT',
  ADJUST = 'ADJUST',
  /** Unused material handed back to the store (inbound at the current average cost). */
  RETURN = 'RETURN',
}

/** Where stock that did not come through a PO originated. */
export enum StockSourceType {
  /** Material that physically arrived at site, typed in by hand (the usual "Add Inventory" entry). */
  MATERIAL_DELIVERY = 'MATERIAL_DELIVERY',
  OPENING_STOCK = 'OPENING_STOCK',
  CASH_PURCHASE = 'CASH_PURCHASE',
  OWNER_FREE_ISSUE = 'OWNER_FREE_ISSUE',
  PROJECT_TRANSFER = 'PROJECT_TRANSFER',
  SITE_RETURN = 'SITE_RETURN',
}

export enum StockEntryStatus {
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  POSTED = 'POSTED',
  REJECTED = 'REJECTED',
}

export enum InventoryItemType {
  CONSUMABLE = 'CONSUMABLE',
  ASSET = 'ASSET',
}

export enum AssetStatus {
  ACTIVE = 'ACTIVE',
  ISSUED = 'ISSUED',
  UNDER_MAINTENANCE = 'UNDER_MAINTENANCE',
  RETIRED = 'RETIRED',
}

export enum AssetMovementType {
  CREATED = 'CREATED',
  ISSUED = 'ISSUED',
  RETURNED = 'RETURNED',
  RELOCATED = 'RELOCATED',
  MAINTENANCE_START = 'MAINTENANCE_START',
  MAINTENANCE_COMPLETE = 'MAINTENANCE_COMPLETE',
  RETIRED = 'RETIRED',
  SCANNED = 'SCANNED',
}

// ═══════════════════════════════════════════════════════════
// GST Rates (Indian GST slabs + 9% as requested)
// ═══════════════════════════════════════════════════════════
export const GST_RATES = [0, 5, 9, 12, 18, 28] as const;
export type GstRate = (typeof GST_RATES)[number];

// ═══════════════════════════════════════════════════════════
// PO Payment Type — controls when payment happens.
// Invoice is optional for gate pass creation regardless of payment type.
// ═══════════════════════════════════════════════════════════
export enum POPaymentType {
  ADVANCE = 'ADVANCE',
  AFTER_DELIVERY = 'AFTER_DELIVERY',
  FULL_PAYMENT = 'FULL_PAYMENT',
}

export enum PhaseStatus {
  NOT_STARTED = 'NOT_STARTED',
  IN_PROGRESS = 'IN_PROGRESS',
  COMPLETED = 'COMPLETED',
  DELAYED = 'DELAYED',
  ON_HOLD = 'ON_HOLD',
}

export enum ActivityStatus {
  NOT_STARTED = 'NOT_STARTED',
  IN_PROGRESS = 'IN_PROGRESS',
  COMPLETED = 'COMPLETED',
  DELAYED = 'DELAYED',
  ON_HOLD = 'ON_HOLD',
}

export enum PhotoTag {
  BEFORE = 'BEFORE',
  DURING = 'DURING',
  AFTER = 'AFTER',
}

export enum IssueCategory {
  MATERIAL = 'MATERIAL',
  LABOUR = 'LABOUR',
  WEATHER = 'WEATHER',
  DESIGN = 'DESIGN',
  PERMIT = 'PERMIT',
  QUALITY = 'QUALITY',
  SAFETY = 'SAFETY',
  OTHER = 'OTHER',
}

export enum IssueSeverity {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  CRITICAL = 'CRITICAL',
}

export enum InspectionStatus {
  SCHEDULED = 'SCHEDULED',
  IN_PROGRESS = 'IN_PROGRESS',
  DEFECTS_FOUND = 'DEFECTS_FOUND',
  CORRECTIVE_ACTION = 'CORRECTIVE_ACTION',
  RE_INSPECTION = 'RE_INSPECTION',
  PASSED = 'PASSED',
  FAILED = 'FAILED',
}

export enum GatePassType {
  INWARD = 'INWARD',
  OUTWARD = 'OUTWARD',
}

export enum GatePassCategory {
  MATERIAL = 'MATERIAL',
  VISITOR = 'VISITOR',
}

export enum GatePassStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
  DELIVERED = 'DELIVERED',
}

export enum GoodsReceiptStatus {
  PENDING_INSPECTION = 'PENDING_INSPECTION',
  READY_TO_POST = 'READY_TO_POST',
  POSTED = 'POSTED',
  REJECTED = 'REJECTED',
}

export enum IssueStatus {
  OPEN = 'OPEN',
  IN_PROGRESS = 'IN_PROGRESS',
  RESOLVED = 'RESOLVED',
  CLOSED = 'CLOSED',
}

// Work calendar — scheduling/assignment board that sits before quotations.
export enum WorkTaskType {
  PROCUREMENT = 'PROCUREMENT',
  INSPECTION = 'INSPECTION',
  MEETING = 'MEETING',
  DELIVERY = 'DELIVERY',
  SITE_WORK = 'SITE_WORK',
  OTHER = 'OTHER',
}

export enum WorkTaskStatus {
  PLANNED = 'PLANNED',
  IN_PROGRESS = 'IN_PROGRESS',
  DONE = 'DONE',
  CANCELLED = 'CANCELLED',
}

export enum WorkTaskPriority {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
}

export enum DocumentStatus {
  DRAFT = 'DRAFT',
  SUBMITTED = 'SUBMITTED',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
}

export enum ContractType {
  FIXED_PRICE = 'FIXED_PRICE',
  TIME_MATERIAL = 'TIME_MATERIAL',
  LUMP_SUM = 'LUMP_SUM',
  UNIT_RATE = 'UNIT_RATE',
}

export enum ContractStatus {
  DRAFT = 'DRAFT',
  ACTIVE = 'ACTIVE',
  COMPLETED = 'COMPLETED',
  TERMINATED = 'TERMINATED',
  ON_HOLD = 'ON_HOLD',
}

export enum MilestoneStatus {
  PENDING = 'PENDING',
  INVOICED = 'INVOICED',
  PAID = 'PAID',
}

export enum AuditAction {
  CREATE = 'CREATE',
  UPDATE = 'UPDATE',
  DELETE = 'DELETE',
  APPROVE = 'APPROVE',
  REJECT = 'REJECT',
  CREATE_MPR = 'CREATE_MPR',
  UPDATE_MPR = 'UPDATE_MPR',
  SUBMIT_MPR = 'SUBMIT_MPR',
  CANCEL_MPR = 'CANCEL_MPR',
  CLOSE_MPR = 'CLOSE_MPR',
  DELETE_MPR = 'DELETE_MPR',
}

// ═══════════════════════════════════════════════════════════
// Finance Module — Budget, Bank, Cash, Journal Vouchers
// ═══════════════════════════════════════════════════════════

export enum BudgetHeadStatus {
  ACTIVE = 'ACTIVE',
  CLOSED = 'CLOSED',
}

// Bank/Cash transaction direction.
// DEPOSIT/WITHDRAWAL = single-sided manual entries.
// TRANSFER_IN/TRANSFER_OUT = one side of an atomic two-sided transfer.
// REVERSAL_IN/REVERSAL_OUT = correction entries that undo a posted txn.
export enum BankTxnType {
  DEPOSIT = 'DEPOSIT',
  WITHDRAWAL = 'WITHDRAWAL',
  TRANSFER_IN = 'TRANSFER_IN',
  TRANSFER_OUT = 'TRANSFER_OUT',
  REVERSAL_IN = 'REVERSAL_IN',
  REVERSAL_OUT = 'REVERSAL_OUT',
}

export enum CashTxnType {
  IN = 'IN',
  OUT = 'OUT',
  TRANSFER_IN = 'TRANSFER_IN',
  TRANSFER_OUT = 'TRANSFER_OUT',
  REVERSAL_IN = 'REVERSAL_IN',
  REVERSAL_OUT = 'REVERSAL_OUT',
}

// What created the account transaction.
export enum AccountTxnRefType {
  PAYMENT = 'PAYMENT',
  JOURNAL_VOUCHER = 'JOURNAL_VOUCHER',
  MANUAL_DEPOSIT = 'MANUAL_DEPOSIT',
  MANUAL_WITHDRAWAL = 'MANUAL_WITHDRAWAL',
  TRANSFER = 'TRANSFER',
  REVERSAL = 'REVERSAL',
}

// Posted financial transaction lifecycle.
// Only POSTED affects balances. REVERSED creates a reversal entry, never deletes.
export enum FinancialTxnStatus {
  DRAFT = 'DRAFT',
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  POSTED = 'POSTED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  REVERSED = 'REVERSED',
}

// Journal voucher business purpose.
export enum JVType {
  OWNER_EXPENSE = 'OWNER_EXPENSE',       // owner paid vendor directly → company owes owner
  OWNER_REPAYMENT = 'OWNER_REPAYMENT',   // company repays owner from bank/cash
  INTER_ACCOUNT = 'INTER_ACCOUNT',       // bank↔cash or bank↔bank or cash↔cash adjustment
  ADJUSTMENT = 'ADJUSTMENT',             // miscellaneous correction
}

// Account types used inside journal entries (debit/credit legs).
export enum JournalAccountType {
  BANK = 'BANK',
  CASH = 'CASH',
  OWNER = 'OWNER',
  BUDGET_HEAD = 'BUDGET_HEAD',
}

// ═══════════════════════════════════════════════════════════
// Finance Module — Chart of Accounts (Tally-style)
// ═══════════════════════════════════════════════════════════

// Tally-style ledger groups. Determines P&L vs Balance Sheet classification
// and the debit/credit nature of the account.
export enum LedgerGroup {
  // Balance Sheet — Assets (debit nature, positive balance = debit)
  FIXED_ASSET = 'FIXED_ASSET',
  CURRENT_ASSET = 'CURRENT_ASSET',
  BANK = 'BANK',
  CASH = 'CASH',
  // Balance Sheet — Liabilities (credit nature, positive balance = credit)
  CURRENT_LIABILITY = 'CURRENT_LIABILITY',
  LOAN = 'LOAN',
  DUTIES_TAXES = 'DUTIES_TAXES', // GST payable, TDS payable
  // Balance Sheet — Capital (credit nature)
  CAPITAL_ACCOUNT = 'CAPITAL_ACCOUNT',
  // Sundry parties (credit nature; vendor = payable, debtor = receivable)
  SUNDRY_CREDITORS = 'SUNDRY_CREDITORS',
  SUNDRY_DEBTORS = 'SUNDRY_DEBTORS',
  // Profit & Loss — Expenses (debit nature)
  DIRECT_EXPENSE = 'DIRECT_EXPENSE',
  INDIRECT_EXPENSE = 'INDIRECT_EXPENSE',
  PURCHASE = 'PURCHASE',
  // Profit & Loss — Income (credit nature)
  DIRECT_INCOME = 'DIRECT_INCOME',
  INDIRECT_INCOME = 'INDIRECT_INCOME',
  SALES = 'SALES',
}

// Whether a group is debit-nature or credit-nature.
// Debit-nature: assets, expenses. Positive balance = debit.
// Credit-nature: liabilities, capital, income. Positive balance = credit (stored as negative).
export const DEBIT_NATURE_GROUPS: LedgerGroup[] = [
  LedgerGroup.FIXED_ASSET,
  LedgerGroup.CURRENT_ASSET,
  LedgerGroup.BANK,
  LedgerGroup.CASH,
  LedgerGroup.SUNDRY_DEBTORS,
  LedgerGroup.DIRECT_EXPENSE,
  LedgerGroup.INDIRECT_EXPENSE,
  LedgerGroup.PURCHASE,
];

export function isDebitNatureGroup(group: LedgerGroup): boolean {
  return DEBIT_NATURE_GROUPS.includes(group);
}

// Balance sheet groups (assets + liabilities + capital). Everything else is P&L.
export const BALANCE_SHEET_GROUPS: LedgerGroup[] = [
  LedgerGroup.FIXED_ASSET,
  LedgerGroup.CURRENT_ASSET,
  LedgerGroup.BANK,
  LedgerGroup.CASH,
  LedgerGroup.CURRENT_LIABILITY,
  LedgerGroup.LOAN,
  LedgerGroup.DUTIES_TAXES,
  LedgerGroup.CAPITAL_ACCOUNT,
  LedgerGroup.SUNDRY_CREDITORS,
  LedgerGroup.SUNDRY_DEBTORS,
];

export function isBalanceSheetGroup(group: LedgerGroup): boolean {
  return BALANCE_SHEET_GROUPS.includes(group);
}

// Tally-style voucher types.
export enum VoucherType {
  RECEIPT = 'RECEIPT',         // F6 — money received (debit bank/cash, credit party/income)
  PAYMENT = 'PAYMENT',         // F5 — money paid (debit expense/party, credit bank/cash)
  CONTRA = 'CONTRA',           // F4 — bank↔cash / bank↔bank (no P&L impact)
  JOURNAL = 'JOURNAL',         // F7 — generic adjustment
  PURCHASE = 'PURCHASE',       // F8 — debit purchase + input GST, credit sundry creditor
  CREDIT_NOTE = 'CREDIT_NOTE', // Ctrl+F8 — sales return / vendor refund entry
  DEBIT_NOTE = 'DEBIT_NOTE',   // Ctrl+F9 — purchase return / expense debit
}

// What entity a ledger is linked to (for auto-created ledgers).
export enum LedgerLinkType {
  VENDOR = 'VENDOR',
  BANK_ACCOUNT = 'BANK_ACCOUNT',
  CASH_ACCOUNT = 'CASH_ACCOUNT',
  OWNER_ACCOUNT = 'OWNER_ACCOUNT',
  NONE = 'NONE',
}

// GST ledger names auto-seeded per project (Tally-standard).
export const GST_LEDGER_NAMES = {
  INPUT_CGST: 'Input CGST',
  INPUT_SGST: 'Input SGST',
  INPUT_IGST: 'Input IGST',
  OUTPUT_CGST: 'Output CGST',
  OUTPUT_SGST: 'Output SGST',
  OUTPUT_IGST: 'Output IGST',
} as const;

// Standard expense ledgers auto-seeded per project (common daily expenses).
export const DEFAULT_EXPENSE_LEDGERS = [
  { name: 'Rent Expense', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Salary Expense', group: LedgerGroup.DIRECT_EXPENSE },
  { name: 'Electricity Expense', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Telephone & Internet', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Stationery & Printing', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Bank Charges', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Conveyance & Travel', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Staff Welfare', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Repairs & Maintenance', group: LedgerGroup.INDIRECT_EXPENSE },
  { name: 'Miscellaneous Expense', group: LedgerGroup.INDIRECT_EXPENSE },
] as const;

// Standard income ledgers auto-seeded per project.
export const DEFAULT_INCOME_LEDGERS = [
  { name: 'Sales', group: LedgerGroup.SALES },
  { name: 'Service Income', group: LedgerGroup.INDIRECT_INCOME },
  { name: 'Interest Received', group: LedgerGroup.INDIRECT_INCOME },
  { name: 'Discount Received', group: LedgerGroup.INDIRECT_INCOME },
  { name: 'Other Income', group: LedgerGroup.INDIRECT_INCOME },
] as const;

// Default Cash ledger name — always seeded so the user can do cash transactions.
export const DEFAULT_CASH_LEDGER_NAME = 'Cash in Hand';

// ═══════════════════════════════════════════════════════════
// Permission Matrix
// ═══════════════════════════════════════════════════════════

export enum Permission {
  // Financial
  CREATE_VENDOR = 'CREATE_VENDOR',
  /** Open the vendor list (no finance figures). Anyone with VIEW_FINANCIALS has it too. */
  VIEW_VENDORS = 'VIEW_VENDORS',
  CREATE_QUOTATION = 'CREATE_QUOTATION',
  CREATE_PO = 'CREATE_PO',
  VERIFY_INVOICE = 'VERIFY_INVOICE',
  APPROVE_PAYMENT_STEP_1 = 'APPROVE_PAYMENT_STEP_1',
  APPROVE_PAYMENT_STEP_2 = 'APPROVE_PAYMENT_STEP_2',
  VIEW_FINANCIALS = 'VIEW_FINANCIALS',
  EDIT_BUDGET = 'EDIT_BUDGET',
  // Finance module — budget heads, bank/cash accounts, journal vouchers
  MANAGE_FINANCE = 'MANAGE_FINANCE',
  REVERSE_VOUCHER = 'REVERSE_VOUCHER',
  // User management
  MANAGE_USERS = 'MANAGE_USERS',
  // Create / edit / archive projects (admin roles only)
  MANAGE_PROJECTS = 'MANAGE_PROJECTS',
  // Open the Module Access page (granted per user via extraPermissions, not by role)
  MANAGE_MODULE_ACCESS = 'MANAGE_MODULE_ACCESS',
  // Approvals config
  MANAGE_APPROVALS_CONFIG = 'MANAGE_APPROVALS_CONFIG',
  // Payments
  CREATE_PAYMENT = 'CREATE_PAYMENT',
  // Bank payout steps: start it, authorise it at the bank, verify the next day. Granted per user only.
  INITIATE_PAYOUT = 'INITIATE_PAYOUT',
  AUTHORIZE_PAYOUT = 'AUTHORIZE_PAYOUT',
  VERIFY_PAYOUT = 'VERIFY_PAYOUT',
  // Site operations
  CREATE_GATE_PASS = 'CREATE_GATE_PASS',
  VIEW_GATE_PASSES = 'VIEW_GATE_PASSES',
  MANAGE_INVENTORY = 'MANAGE_INVENTORY',
  /** Enter material that arrived (Add Inventory page) without being able to see any stock data. */
  ADD_INVENTORY = 'ADD_INVENTORY',
  // Construction
  MANAGE_PHASES = 'MANAGE_PHASES',
  MANAGE_ACTIVITIES = 'MANAGE_ACTIVITIES',
  UPLOAD_PHOTOS = 'UPLOAD_PHOTOS',
  MANAGE_ISSUES = 'MANAGE_ISSUES',
  MANAGE_INSPECTIONS = 'MANAGE_INSPECTIONS',
  // Work calendar — schedule/assign work before quotations
  MANAGE_WORK_TASKS = 'MANAGE_WORK_TASKS',
  // Site plan: enter today's work against the road-to-opening plan and see the plan
  LOG_SITE_WORK = 'LOG_SITE_WORK',
  // Governance
  MANAGE_DOCUMENTS = 'MANAGE_DOCUMENTS',
  MANAGE_CONTRACTS = 'MANAGE_CONTRACTS',
  MANAGE_LABOUR = 'MANAGE_LABOUR',
  // Audit
  VIEW_AUDIT_LOG = 'VIEW_AUDIT_LOG',
  // Dashboard — restricted to ADMIN, ADMIN_2, ACCOUNTANT, PROJECT_HEAD only
  VIEW_DASHBOARD = 'VIEW_DASHBOARD',
  // Material Purchase Requests — raise internal material requests, share as PDF to vendors
  CREATE_MPR = 'CREATE_MPR',
  VIEW_MPR = 'VIEW_MPR',
  // Approve/reject any pending approval step regardless of the step's role.
  // Never in PERMISSION_MATRIX: granted per user via extraPermissions (or '*').
  // Every use is written to the audit log as an override.
  APPROVAL_OVERRIDE = 'APPROVAL_OVERRIDE',
}

export const PERMISSION_MATRIX: Record<UserRole, Permission[]> = {
  // View only. What an investor can open is decided by shared/investor.ts.
  [UserRole.INVESTOR]: [Permission.VIEW_DASHBOARD],
  [UserRole.SUPERVISOR]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.VIEW_FINANCIALS,
    Permission.MANAGE_FINANCE,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_PHASES,
    Permission.MANAGE_ACTIVITIES,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_CONTRACTS,
    Permission.MANAGE_LABOUR,
    Permission.VIEW_AUDIT_LOG,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.ACCOUNTANT]: [
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.CREATE_PAYMENT,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.VIEW_FINANCIALS,
    Permission.MANAGE_FINANCE,
    Permission.REVERSE_VOUCHER,
    Permission.VIEW_DASHBOARD,
    // Site Operations — full CRUD; approvals are not applicable to these modules
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_LABOUR,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_CONTRACTS,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.SITE_SUPERVISOR]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.VIEW_VENDORS,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    // Material/service requests and site bills: raise and edit (an edit goes back to the heads)
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.PROJECT_HEAD]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.APPROVE_PAYMENT_STEP_1,
    Permission.VIEW_FINANCIALS,
    Permission.EDIT_BUDGET,
    Permission.MANAGE_FINANCE,
    Permission.MANAGE_USERS,
    Permission.MANAGE_APPROVALS_CONFIG,
    Permission.VIEW_DASHBOARD,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_PHASES,
    Permission.MANAGE_ACTIVITIES,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_CONTRACTS,
    Permission.MANAGE_LABOUR,
    Permission.VIEW_AUDIT_LOG,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.HEAD_OF_CONSTRUCTION]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.APPROVE_PAYMENT_STEP_2,
    Permission.VIEW_FINANCIALS,
    Permission.VIEW_AUDIT_LOG,
    Permission.MANAGE_USERS,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_PHASES,
    Permission.MANAGE_ACTIVITIES,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_LABOUR,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.ACCOUNTS_HEAD]: [
    Permission.ADD_INVENTORY,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.VIEW_FINANCIALS,
    Permission.MANAGE_FINANCE,
    Permission.REVERSE_VOUCHER,
    Permission.MANAGE_USERS,
    Permission.VIEW_MPR,
  ],
  [UserRole.ADMIN]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.APPROVE_PAYMENT_STEP_1,
    Permission.VIEW_FINANCIALS,
    Permission.MANAGE_FINANCE,
    Permission.REVERSE_VOUCHER,
    Permission.MANAGE_USERS,
    Permission.MANAGE_PROJECTS,
    Permission.VIEW_DASHBOARD,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_PHASES,
    Permission.MANAGE_ACTIVITIES,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_LABOUR,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
  [UserRole.ADMIN_2]: [
    Permission.LOG_SITE_WORK,
    Permission.ADD_INVENTORY,
    Permission.CREATE_VENDOR,
    Permission.CREATE_QUOTATION,
    Permission.MANAGE_WORK_TASKS,
    Permission.CREATE_PO,
    Permission.VERIFY_INVOICE,
    Permission.APPROVE_PAYMENT_STEP_2,
    Permission.VIEW_FINANCIALS,
    Permission.MANAGE_FINANCE,
    Permission.REVERSE_VOUCHER,
    Permission.MANAGE_USERS,
    Permission.MANAGE_PROJECTS,
    Permission.VIEW_DASHBOARD,
    Permission.CREATE_GATE_PASS,
    Permission.VIEW_GATE_PASSES,
    Permission.MANAGE_INVENTORY,
    Permission.MANAGE_PHASES,
    Permission.MANAGE_ACTIVITIES,
    Permission.UPLOAD_PHOTOS,
    Permission.MANAGE_ISSUES,
    Permission.MANAGE_INSPECTIONS,
    Permission.MANAGE_DOCUMENTS,
    Permission.MANAGE_LABOUR,
    Permission.CREATE_MPR,
    Permission.VIEW_MPR,
  ],
};

export const SUPER_ADMIN_GRANT = '*';

export function hasPermission(
  role: UserRole | string,
  permission: Permission,
  extraPermissions?: readonly string[] | null,
): boolean {
  // '*' in a user's extraPermissions marks a super admin: every permission.
  if (extraPermissions?.includes(SUPER_ADMIN_GRANT) || extraPermissions?.includes(permission)) {
    return true;
  }
  // Finance viewers can always open the vendor list.
  if (permission === Permission.VIEW_VENDORS && hasPermission(role, Permission.VIEW_FINANCIALS, extraPermissions)) {
    return true;
  }
  // Dynamic admin roles (ADMIN_3, ADMIN_4, ...) get the same permissions as ADMIN
  if (typeof role === 'string' && isAdminRole(role) && !(role in PERMISSION_MATRIX)) {
    return PERMISSION_MATRIX[UserRole.ADMIN]?.includes(permission) ?? false;
  }
  return PERMISSION_MATRIX[role as UserRole]?.includes(permission) ?? false;
}

/** True when this user may approve/reject any pending step (super admin or granted override). */
export function canOverrideApprovals(
  role: UserRole | string,
  extraPermissions?: readonly string[] | null,
): boolean {
  return hasPermission(role, Permission.APPROVAL_OVERRIDE, extraPermissions);
}

/** True for a super admin: '*' in the user's own extra permissions. */
export function isSuperAdmin(extraPermissions?: readonly string[] | null): boolean {
  return !!extraPermissions?.includes(SUPER_ADMIN_GRANT);
}

/**
 * Quotations have no approval process: one of these picks ("finalizes") the
 * quotation to buy from, which makes it approved and raises its PO.
 */
export const QUOTATION_FINALIZER_ROLES = [
  UserRole.PROJECT_HEAD,
  UserRole.HEAD_OF_CONSTRUCTION,
  UserRole.ADMIN,
  UserRole.ADMIN_2,
] as const;

/** Project Head, Head of Construction, Admin 1, Admin 2 or a super admin. */
export function canFinalizeQuotation(
  role: UserRole | string,
  extraPermissions?: readonly string[] | null,
): boolean {
  return QUOTATION_FINALIZER_ROLES.some((r) => r === role) || canOverrideApprovals(role, extraPermissions);
}

/**
 * Edit access. A Supervisor / Site Supervisor edits a material request or PO freely until a head has
 * approved it. After that they ask for edit access (with a reason); an admin approves or rejects in
 * My Work, and an approved request lets them edit that one record without a new approval round.
 */
export const EDIT_ACCESS_ENTITY_TYPES = ['MATERIAL_PURCHASE_REQUEST', 'PURCHASE_ORDER'] as const;
export type EditAccessEntityType = (typeof EDIT_ACCESS_ENTITY_TYPES)[number];
/** How long an approved edit-access request stays usable. */
export const EDIT_ACCESS_WINDOW_HOURS = 24;

/** True for the roles that must ask before changing an approved request / PO (a super admin never has to). */
export function needsEditAccess(role: UserRole | string, extraPermissions?: readonly string[] | null): boolean {
  if (extraPermissions?.includes('*')) return false;
  return role === UserRole.SUPERVISOR || role === UserRole.SITE_SUPERVISOR;
}

/** Who may approve or reject an edit-access request: Admin 1, Admin 2 … and super admins. */
export function canDecideEditAccess(role: UserRole | string, extraPermissions?: readonly string[] | null): boolean {
  return isAdminRole(role) || !!extraPermissions?.includes('*');
}

/**
 * Who may connect Task Hub to see their ERP approvals there: the same people
 * (Project Head, Head of Construction, Admin 1, Admin 2, super admins).
 */
export const canLinkTaskHub = canFinalizeQuotation;

/** How the site person paid for a site bill. */
export enum SiteBillPaymentMode {
  CASH = 'CASH',
  UPI = 'UPI',
  BANK_TRANSFER = 'BANK_TRANSFER',
  CHEQUE = 'CHEQUE',
}

/**
 * How a material / service request will be paid. Chosen when the request is raised
 * (mandatory); BANK_TRANSFER also needs the vendor's account number + IFSC.
 */
export enum MPRPaymentMethod {
  BANK_TRANSFER = 'BANK_TRANSFER',
  CASH = 'CASH',
  CHEQUE = 'CHEQUE',
}

/** Indian IFSC: 4 letters, a zero, then 6 letters/digits. */
export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** A site bill (paid by the site person, reimbursed later) may be at most this much. */
export const SITE_BILL_LIMIT = 5000;

/** The vendor every combined site-bill PO is raised against (one per project, created on first use). */
export const SITE_PURCHASES_VENDOR_NAME = 'Site Purchases (Reimbursement)';

/**
 * The pending approval step this user may decide: the one for their own role, or
 * — for a user holding APPROVAL_OVERRIDE (super admin) — the earliest pending step.
 */
export function findApprovableStep<
  S extends { approverRole: string; status: string; stepNumber?: number },
>(
  steps: readonly S[],
  user: { role: string; extraPermissions?: readonly string[] | null },
): S | undefined {
  if (canOverrideApprovals(user.role, user.extraPermissions)) {
    return [...steps]
      .sort((a, b) => (a.stepNumber ?? 0) - (b.stepNumber ?? 0))
      .find((s) => s.status === 'PENDING');
  }
  return steps.find((s) => s.approverRole === user.role && s.status === 'PENDING');
}

/**
 * HEAD_THEN_ADMIN workflows (PO, quotation, MPR) stay hidden from admins until
 * a Project Head or Head of Construction has approved. Returns false when the
 * given role should not yet be able to act on the workflow. A user holding the
 * approval override (super admin) can always act.
 */
export function isWorkflowOpenToRole(
  workflow: { approvalPolicy?: string | null; steps: { approverRole: string; status: string }[] },
  role: string,
  extraPermissions?: readonly string[] | null,
): boolean {
  if (canOverrideApprovals(role, extraPermissions)) return true;
  if (workflow.approvalPolicy !== 'HEAD_THEN_ADMIN' || !isAdminRole(role)) return true;
  return workflow.steps.some((s) => s.status === 'APPROVED' && isFirstLevelApproverRole(s.approverRole));
}

// ═══ Vendor bank accounts ═══
export enum VendorBankAccountType {
  SAVINGS = 'SAVINGS',
  CURRENT = 'CURRENT',
  OTHER = 'OTHER',
}

/** A new or changed account can be paid to only once it is VERIFIED. */
export enum BankVerificationStatus {
  PENDING = 'PENDING',
  VERIFIED = 'VERIFIED',
  REJECTED = 'REJECTED',
}

/** Who may approve new / changed vendor bank details: the same people who finalize quotations. */
export const canVerifyBankAccount = canFinalizeQuotation;

/** Who may see full vendor account numbers: those who edit them or pay to them. */
export function canViewBankNumbers(role: UserRole | string, extraPermissions?: readonly string[] | null): boolean {
  return [Permission.CREATE_VENDOR, Permission.CREATE_PAYMENT, Permission.MANAGE_FINANCE].some((p) =>
    hasPermission(role, p, extraPermissions),
  );
}

/** "••••1234": how an account number is shown outside the screens that need all of it. */
export function maskAccountNumber(value: string): string {
  const v = value.replace(/\s/g, '');
  return v ? `••••${v.slice(-4)}` : '';
}

/** Payment request type that settles several payable vouchers at once. */
export const VOUCHER_PAYMENT_TYPE = 'VOUCHERS';
export type VoucherSettlementStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

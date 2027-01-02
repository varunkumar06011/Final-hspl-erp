// ═══════════════════════════════════════════════════════════
// Investor logins: view only, a few sign-ins a day, one short session at a time.
//
// The server refuses every write by an investor and every read that is not
// listed here for a module switched on for them, so a screen or endpoint added
// later is closed to investors until someone lists it.
// ═══════════════════════════════════════════════════════════

import { Permission, UserRole } from './enums.js';

export const INVESTOR_SIGN_INS_PER_DAY = 3;
export const INVESTOR_SESSION_MINUTES = 30;

export function isInvestorRole(role: string | null | undefined): boolean {
  return role === UserRole.INVESTOR;
}

interface InvestorModule {
  /** GET paths (relative to /api) the module's page reads. */
  reads: RegExp[];
  /** Permissions those endpoints ask for. Writes stay refused whatever is listed here. */
  permissions: Permission[];
}

const ID = '[0-9a-f-]{36}';

/**
 * Modules a super admin can switch on for an investor. Left out on purpose:
 * everything that shows vendors, bank accounts or salaries (purchases,
 * payments, vouchers, ledgers, payroll), chat, Miko and the admin pages.
 */
export const INVESTOR_MODULES: Readonly<Record<string, InvestorModule>> = {
  dashboard: { reads: [/^\/dashboard\/(admin-summary|admin-outflow-trend)$/], permissions: [Permission.VIEW_DASHBOARD] },
  constructionProgress: {
    reads: [/^\/progress-stages$/, /^\/progress-photos$/, new RegExp(`^/progress-photos/${ID}/(thumb|file)$`)],
    permissions: [],
  },
  photos: { reads: [/^\/photos$/, new RegExp(`^/photos/${ID}/file$`)], permissions: [] },
  budgetHeads: { reads: [/^\/budget-heads(\/summary)?$/], permissions: [Permission.VIEW_FINANCIALS] },
  financeDashboard: { reads: [/^\/finance-reports\/(dashboard|budget-vs-actual)$/], permissions: [Permission.VIEW_FINANCIALS] },
  issues: { reads: [/^\/issues$/, new RegExp(`^/issues/${ID}/closure-photo$`)], permissions: [] },
  inspections: { reads: [/^\/inspections$/], permissions: [] },
};

/** Whether a module can be switched on for an investor at all. */
export function isInvestorModule(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(INVESTOR_MODULES, key);
}

/** The investor's own profile: the only read that needs no module. */
const ALWAYS_READABLE = /^\/auth\/me$/;

/** True when an investor with these modules on may GET `apiPath` (relative to /api, no query). */
export function investorMayRead(enabledModules: readonly string[], apiPath: string): boolean {
  const path = apiPath.length > 1 ? apiPath.replace(/\/+$/, '') : apiPath;
  if (ALWAYS_READABLE.test(path)) return true;
  return enabledModules.some((key) => INVESTOR_MODULES[key]?.reads.some((r) => r.test(path)));
}

/** Only a super admin may add, change or remove an investor login. */
export function isInvestorChange(currentRole: string | null, nextRole?: string | null): boolean {
  return isInvestorRole(currentRole) || isInvestorRole(nextRole);
}

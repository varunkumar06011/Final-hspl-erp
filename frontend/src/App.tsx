import { Suspense, useEffect } from 'react';
import { BrowserRouter, HashRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from './config/queryClient';
import { hydrateDashboardCache, watchDashboardCache } from './utils/dashboardCache';
import { Box, CircularProgress } from '@mui/material';
import { Permission, UserRole } from '@hospital-erp/shared';
import { ColorModeProvider } from './config/ColorModeContext';
import { ToastProvider } from './components/ToastProvider';
import DuplicateWarningListener from './components/DuplicateWarningListener';
import { CreateReviewProvider } from './components/CreateReview';
import AppShell from './components/AppShell';
import ProtectedRoute, { NO_ACCESS_PATH } from './components/ProtectedRoute';
import { useAuthStore } from './stores/authStore';
import { canUseModule } from './utils/moduleAccess';

/**
 * Accountant and Accounts Head land on Accounting Vouchers once per sign-in.
 * After that, "/" (the sidebar Dashboard link) shows the dashboard.
 */
let accountsLandedFor: string | null = null;
function AccountsHomeRedirect({ children }: { children: React.ReactNode }) {
  const user = useAuthStore((s) => s.user);
  if (
    user &&
    (user.role === UserRole.ACCOUNTANT || user.role === UserRole.ACCOUNTS_HEAD) &&
    canUseModule(user, 'vouchers')
  ) {
    const key = `accountsLanded:${user.id}`;
    let done = accountsLandedFor === key;
    try { done = done || sessionStorage.getItem('accountsLanded') === key; } catch { /* storage unavailable */ }
    if (!done) {
      accountsLandedFor = key;
      try { sessionStorage.setItem('accountsLanded', key); } catch { /* storage unavailable */ }
      return <Navigate to="/vouchers" replace />;
    }
  }
  return <>{children}</>;
}
import ErrorScreen, { preloadErrorAnimation } from './components/ErrorScreen';
import OfflineBanner from './components/OfflineBanner';
import BusyBanner from './components/BusyBanner';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import ErrorBoundary from './components/ErrorBoundary';
import LoginPage from './pages/LoginPage';
import { isNative } from './config/appConfig';
import OpeningVideo from './components/OpeningVideo';
import ProjectLinkSwitcher from './components/ProjectLinkSwitcher';
import { lazyWithRetry } from './utils/lazyWithRetry';

// Pages are lazy-loaded so the boot bundle only contains the app shell +
// login. Previously all ~45 pages (and their heavy deps — jsPDF, charts,
// firebase/messaging) were in one 3.8MB chunk that had to download+parse
// before ANYTHING rendered — the cause of the slow/blank iOS Home Screen
// launches. Each page now streams on first navigation instead.
const DashboardPage = lazyWithRetry(() => import('./pages/DashboardPage'));
const VendorsPage = lazyWithRetry(() => import('./pages/VendorsPage'));
const QuotationsPage = lazyWithRetry(() => import('./pages/QuotationsPage'));
const WorkCalendarPage = lazyWithRetry(() => import('./pages/WorkCalendarPage'));
const WorkListPage = lazyWithRetry(() => import('./pages/WorkListPage'));
const SitePlanPage = lazyWithRetry(() => import('./pages/SitePlanPage'));
const SitePlanSetupPage = lazyWithRetry(() => import('./pages/SitePlanSetupPage'));
const TodaysWorkPage = lazyWithRetry(() => import('./pages/TodaysWorkPage'));
const PurchaseOrdersPage = lazyWithRetry(() => import('./pages/PurchaseOrdersPage'));
const InvoicesPage = lazyWithRetry(() => import('./pages/InvoicesPage'));
const PaymentsPage = lazyWithRetry(() => import('./pages/PaymentsPage'));
const GatePassesPage = lazyWithRetry(() => import('./pages/GatePassesPage'));
const GoodsReceiptsPage = lazyWithRetry(() => import('./pages/GoodsReceiptsPage'));
const GSTRecordsPage = lazyWithRetry(() => import('./pages/GSTRecordsPage'));
const BudgetHeadsPage = lazyWithRetry(() => import('./pages/BudgetHeadsPage'));
const BankAccountsPage = lazyWithRetry(() => import('./pages/BankAccountsPage'));
const CashAccountsPage = lazyWithRetry(() => import('./pages/CashAccountsPage'));
const OwnerAccountPage = lazyWithRetry(() => import('./pages/OwnerAccountPage'));
const FinanceDashboardPage = lazyWithRetry(() => import('./pages/FinanceDashboardPage'));
const FinanceReportsPage = lazyWithRetry(() => import('./pages/FinanceReportsPage'));
const LedgersPage = lazyWithRetry(() => import('./pages/LedgersPage'));
const VouchersPage = lazyWithRetry(() => import('./pages/VouchersPage'));
const AccountingReportsPage = lazyWithRetry(() => import('./pages/AccountingReportsPage'));
const PaymentReportPage = lazyWithRetry(() => import('./pages/PaymentReportPage'));
const InventoryPage = lazyWithRetry(() => import('./pages/InventoryPage'));
const AddInventoryPage = lazyWithRetry(() => import('./pages/AddInventoryPage'));
const AssetsPage = lazyWithRetry(() => import('./pages/AssetsPage'));
const AssetDetailPage = lazyWithRetry(() => import('./pages/AssetDetailPage'));
const AssetScanPage = lazyWithRetry(() => import('./pages/AssetScanPage'));
const PhotosPage = lazyWithRetry(() => import('./pages/PhotosPage'));
const ConstructionProgressPage = lazyWithRetry(() => import('./pages/ConstructionProgressPage'));
const IssuesPage = lazyWithRetry(() => import('./pages/IssuesPage'));
const InspectionsPage = lazyWithRetry(() => import('./pages/InspectionsPage'));
const DocumentsPage = lazyWithRetry(() => import('./pages/DocumentsPage'));
const LabourPage = lazyWithRetry(() => import('./pages/LabourPage'));
const PayrollPage = lazyWithRetry(() => import('./pages/PayrollPage'));
const SettingsPage = lazyWithRetry(() => import('./pages/SettingsPage'));
const UsersPage = lazyWithRetry(() => import('./pages/UsersPage'));
const DuplicatesPage = lazyWithRetry(() => import('./pages/DuplicatesPage'));
const DuplicateBillsPage = lazyWithRetry(() => import('./pages/DuplicateBillsPage'));
const ProjectsPage = lazyWithRetry(() => import('./pages/ProjectsPage'));
const InwardFundsPage = lazyWithRetry(() => import('./pages/InwardFundsPage'));
const ExpenditurePage = lazyWithRetry(() => import('./pages/ExpenditurePage'));
const MaterialPurchaseRequestsPage = lazyWithRetry(() => import('./pages/MaterialPurchaseRequestsPage'));
const CombinedRecordsPage = lazyWithRetry(() => import('./pages/CombinedRecordsPage'));
const MyWorkPage = lazyWithRetry(() => import('./pages/MyWorkPage'));
const PendingPage = lazyWithRetry(() => import('./pages/PendingPage'));
const AllPendingPage = lazyWithRetry(() => import('./pages/AllPendingPage'));
const SiteBillsPage = lazyWithRetry(() => import('./pages/SiteBillsPage'));
const TransactionRegisterPage = lazyWithRetry(() => import('./pages/TransactionRegisterPage'));
const CommentsPage = lazyWithRetry(() => import('./pages/CommentsPage'));
const ChatPage = lazyWithRetry(() => import('./pages/ChatPage'));
const ActivityLogPage = lazyWithRetry(() => import('./pages/ActivityLogPage'));
const ModuleAccessPage = lazyWithRetry(() => import('./pages/ModuleAccessPage'));
const NoAccessPage = lazyWithRetry(() => import('./pages/NoAccessPage'));
// Public legal/support pages — must be reachable without a session (login
// checkbox links here; Apple also requires working privacy-policy and
// support URLs pre-login).
const PrivacyPolicyPage = lazyWithRetry(() => import('./pages/PrivacyPolicyPage'));
const TermsConditionsPage = lazyWithRetry(() => import('./pages/TermsConditionsPage'));
const SupportPage = lazyWithRetry(() => import('./pages/SupportPage'));

function PageLoader() {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', py: 10 }}>
      <CircularProgress />
    </Box>
  );
}


// Restore the last dashboard snapshot so relaunches render instantly instead
// of skeletoning while the (possibly sleeping) backend responds. Entries are
// seeded as stale → they refetch in the background and swap in fresh data.
hydrateDashboardCache(queryClient);
watchDashboardCache(queryClient);

const ROUTES = [
  { path: '/vendors', element: <VendorsPage /> },
  { path: '/quotations', element: <QuotationsPage /> },
  { path: '/work', element: <WorkListPage /> },
  { path: '/work-calendar', element: <WorkCalendarPage /> },
  { path: '/site-plan', element: <SitePlanPage /> },
  { path: '/site-plan/setup', element: <SitePlanSetupPage /> },
  { path: '/todays-work', element: <TodaysWorkPage /> },
  { path: '/pos', element: <PurchaseOrdersPage /> },
  { path: '/invoices', element: <InvoicesPage /> },
  { path: '/payments', element: <PaymentsPage /> },
  { path: '/gate-passes', element: <GatePassesPage /> },
  { path: '/goods-receipts', element: <GoodsReceiptsPage /> },
  { path: '/gst-records', element: <GSTRecordsPage /> },
  { path: '/budget-heads', element: <BudgetHeadsPage /> },
  { path: '/bank-accounts', element: <BankAccountsPage /> },
  { path: '/cash-accounts', element: <CashAccountsPage /> },
  { path: '/owner-accounts', element: <OwnerAccountPage /> },
  { path: '/finance-dashboard', element: <FinanceDashboardPage /> },
  { path: '/finance-reports', element: <FinanceReportsPage /> },
  { path: '/ledgers', element: <LedgersPage /> },
  { path: '/vouchers', element: <VouchersPage /> },
  { path: '/accounting-reports', element: <AccountingReportsPage /> },
  { path: '/payment-reports', element: <PaymentReportPage /> },
  { path: '/inventory', element: <InventoryPage /> },
  { path: '/add-inventory', element: <AddInventoryPage /> },
  { path: '/assets', element: <AssetsPage /> },
  { path: '/assets/:itemId', element: <AssetDetailPage /> },
  { path: '/labour', element: <LabourPage /> },
  { path: '/payroll', element: <PayrollPage /> },
  { path: '/construction-progress', element: <ConstructionProgressPage /> },
  { path: '/photos', element: <PhotosPage /> },
  { path: '/issues', element: <IssuesPage /> },
  { path: '/inspections', element: <InspectionsPage /> },
  { path: '/documents', element: <DocumentsPage /> },
  // Contracts live inside Purchase Orders (Contracts tab); keep old links working.
  { path: '/contracts', element: <Navigate to="/pos?tab=contracts" replace /> },
  { path: '/audit', element: <Navigate to="/activity-log" replace /> }, // merged into the Activity Log
  { path: '/comments', element: <CommentsPage /> },
  { path: '/chat', element: <ChatPage /> },
  { path: '/activity-log', element: <ActivityLogPage /> },
  { path: '/users', element: <UsersPage /> },
  { path: '/duplicates', element: <DuplicatesPage /> },
  { path: '/duplicate-bills', element: <DuplicateBillsPage /> },
  { path: '/projects', element: <ProjectsPage /> },
  // Admin 1 / Admin 2 only (the page and its API check it)
  { path: '/module-access', element: <ModuleAccessPage /> },
  // Landing page when every module is switched off for the user
  { path: NO_ACCESS_PATH, element: <NoAccessPage /> },
  { path: '/settings', element: <SettingsPage /> },
  // ── Admin-only pages (additive — visible to all roles with permission, used by admin dashboard) ──
  { path: '/inward-funds', element: <InwardFundsPage /> },
  { path: '/expenditure', element: <ExpenditurePage /> },
  { path: '/material-purchase-requests', element: <MaterialPurchaseRequestsPage /> },
  { path: '/combined-records', element: <CombinedRecordsPage /> },
  { path: '/my-work', element: <MyWorkPage /> },
  { path: '/pending', element: <PendingPage /> },
  { path: '/all-pending', element: <AllPendingPage /> },
  { path: '/site-bills', element: <SiteBillsPage /> },
];

// Inside the native shell the app is served from a bundled origin — there is
// no server to resolve deep paths, so a page like /payments would 404 if the
// webview ever reloaded. Hash routing keeps every route under '/' locally.
const Router = isNative ? HashRouter : BrowserRouter;

/** Clears a caught error whenever the user navigates, so one bad screen never traps the app. */
function RouteErrorBoundary({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  return <ErrorBoundary resetKey={location.pathname}>{children}</ErrorBoundary>;
}

export default function App() {
  const online = useOnlineStatus();

  // Warm the error-screen animation chunks while we still have a connection.
  useEffect(() => {
    if (online) preloadErrorAnimation();
  }, [online]);

  return (
    <ColorModeProvider>
      <ToastProvider>
        <DuplicateWarningListener />
        <CreateReviewProvider>
        <QueryClientProvider client={queryClient}>
          <Router>
            <RouteErrorBoundary>
              <OfflineBanner />
              <BusyBanner />
              {!online ? (
                <ErrorScreen variant="offline" />
              ) : (
                <>
                  {/* Opening video overlay — plays once per app session after
                      login while the app renders/queries underneath it. */}
                  <OpeningVideo />
                  {/* ?project=<id> links (Task Hub) open the record in its own project. */}
                  <ProjectLinkSwitcher />
                  <Routes>
                  <Route path="/login" element={<LoginPage />} />
                  {/* Public route — asset QR scan, no auth required */}
                  <Route path="/scan/:assetId" element={<Suspense fallback={<PageLoader />}><AssetScanPage /></Suspense>} />
                  {/* Public legal pages — linked from the login consent checkbox */}
                  <Route path="/privacy-policy" element={<Suspense fallback={<PageLoader />}><PrivacyPolicyPage /></Suspense>} />
                  <Route path="/terms" element={<Suspense fallback={<PageLoader />}><TermsConditionsPage /></Suspense>} />
                  <Route path="/support" element={<Suspense fallback={<PageLoader />}><SupportPage /></Suspense>} />
                  <Route
                    path="/"
                    element={
                      <ProtectedRoute permission={Permission.VIEW_DASHBOARD}>
                        <AccountsHomeRedirect>
                          <AppShell>
                            <Suspense fallback={<PageLoader />}>
                              <DashboardPage />
                            </Suspense>
                          </AppShell>
                        </AccountsHomeRedirect>
                      </ProtectedRoute>
                    }
                  />
                  {ROUTES.map((route) => (
                    <Route
                      key={route.path}
                      path={route.path}
                      element={
                        <ProtectedRoute>
                          <AppShell>
                            <Suspense fallback={<PageLoader />}>
                              {route.element}
                            </Suspense>
                          </AppShell>
                        </ProtectedRoute>
                      }
                    />
                  ))}
                  {/* Transaction Register — Accountant + all Admin roles, or users it is switched on for (backend also enforces) */}
                  <Route
                    path="/transaction-register"
                    element={
                      <ProtectedRoute roles={[UserRole.ACCOUNTANT, UserRole.ADMIN]}>
                        <AppShell>
                          <Suspense fallback={<PageLoader />}>
                            <TransactionRegisterPage />
                          </Suspense>
                        </AppShell>
                      </ProtectedRoute>
                    }
                  />
                  <Route path="/vendor" element={<ProtectedRoute><AppShell><Navigate to="/vendors" replace /></AppShell></ProtectedRoute>} />
                  <Route path="*" element={<ErrorScreen variant="404" />} />
                  </Routes>
                </>
              )}
            </RouteErrorBoundary>
          </Router>
        </QueryClientProvider>
        </CreateReviewProvider>
      </ToastProvider>
    </ColorModeProvider>
  );
}

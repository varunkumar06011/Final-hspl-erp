import http from 'http';
import { env } from './config/env';
import app from './app';
import { initSocketServer } from './socket';
import { startQuotationAgingScheduler, stopQuotationAgingScheduler } from './services/scheduler.service';
import { startSitePlanScheduler, stopSitePlanScheduler } from './services/site-plan-scheduler.service';
import { startCatalogBackfill } from './services/catalog-backfill.service';
import { startDataSync } from './services/data-sync/changeFeed';
import { startPerfMonitor } from './services/perf/perfMonitor';
import { startSearchIndex, stopSearchIndex, warmAllProjects } from './services/search/manager';
import { startTaskHubNudges, stopTaskHubNudges } from './services/taskhub.service';
import { startApprovalPopupNudges, stopApprovalPopupNudges } from './services/approval-popup.service';

const server = http.createServer(app);

initSocketServer(server);

server.listen(env.PORT, () => {
  console.log(` Hospital Construction ERP API running on port ${env.PORT}`);
  console.log(` Environment: ${env.NODE_ENV}`);
  console.log(` Frontend URL: ${env.FRONTEND_URL}`);
  console.log(` Storage mode: ${env.STORAGE_MODE}`);

  // Start the backend scheduler for quotation approval aging notifications.
  // This runs independently of the frontend — checks every hour for
  // quotations pending approval for ≥ 24 hours and sends push + in-app
  // notifications to admins. Ensures notifications are delivered even
  // when nobody has the app open.
  startQuotationAgingScheduler();
  startSitePlanScheduler();
  // Link lines entered before the item catalog existed (idempotent; CATALOG_BACKFILL=false skips).
  startCatalogBackfill();

  // Global search: an in-memory index per project, built read-only from the
  // database and kept fresh automatically. Warm it in the background so the
  // first search after a deploy is instant.
  startSearchIndex();
  // Unified data sync: every write keeps mirrored fields in step and tells open screens to refresh.
  startDataSync();
  // Query counts / slow-query log for GET /api/perf and the request log.
  startPerfMonitor();
  if (process.env.SEARCH_WARMUP !== 'false') {
    setTimeout(() => void warmAllProjects(), 3000).unref();
  }

  // Tell Task Hub when approvals change (only when TASKHUB_WEBHOOK_URL + TASKHUB_SYNC_SECRET are set).
  startTaskHubNudges();
  startApprovalPopupNudges();
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully...');
  stopQuotationAgingScheduler();
  stopSitePlanScheduler();
  stopSearchIndex();
  stopTaskHubNudges();
  stopApprovalPopupNudges();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('SIGINT received, shutting down gracefully...');
  stopQuotationAgingScheduler();
  stopSitePlanScheduler();
  stopSearchIndex();
  stopTaskHubNudges();
  stopApprovalPopupNudges();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason);
});

export default app;

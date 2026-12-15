import http from 'http';
import { env } from './config/env';
import app from './app';
import { initSocketServer } from './socket';
import { startQuotationAgingScheduler, stopQuotationAgingScheduler } from './services/scheduler.service';
import { startCatalogBackfill } from './services/catalog-backfill.service';
import { startSearchIndex, stopSearchIndex, warmAllProjects } from './services/search/manager';
import { startTaskHubNudges, stopTaskHubNudges } from './services/taskhub.service';
import { startApprovalPopupNudges, stopApprovalPopupNudges } from './services/approval-popup.service';
import { startUnpaidPoReminders, stopUnpaidPoReminders } from './services/unpaid-po-reminders.service';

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
  // Link lines entered before the item catalog existed (idempotent; CATALOG_BACKFILL=false skips).
  startCatalogBackfill();

  // Global search: an in-memory index per project, built read-only from the
  // database and kept fresh automatically. Warm it in the background so the
  // first search after a deploy is instant.
  startSearchIndex();
  if (process.env.SEARCH_WARMUP !== 'false') {
    setTimeout(() => void warmAllProjects(), 3000).unref();
  }

  // Tell Task Hub when approvals change (only when TASKHUB_WEBHOOK_URL + TASKHUB_SYNC_SECRET are set).
  startTaskHubNudges();
  startApprovalPopupNudges();
  // Remind the people an unpaid PO waits on once it has sat in a stage for 2 days (and every 2 days after).
  startUnpaidPoReminders();
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully...');
  stopQuotationAgingScheduler();
  stopSearchIndex();
  stopTaskHubNudges();
  stopApprovalPopupNudges();
  stopUnpaidPoReminders();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('SIGINT received, shutting down gracefully...');
  stopQuotationAgingScheduler();
  stopSearchIndex();
  stopTaskHubNudges();
  stopApprovalPopupNudges();
  stopUnpaidPoReminders();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason);
});

export default app;

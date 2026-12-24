# Performance optimization pass

Status: code + migration written, typechecked, unit-tested with mocked Prisma.
**Not yet measured on a database.** This machine has no local PostgreSQL, and the backend `.env`
points at the shared hosted database, which `CLAUDE.md` says not to benchmark or load-test. So there
are no before/after timings below and none are claimed. Section 6 says how to take them.

## 1. Indexes (migration `20261126000000_performance_indexes`)

Additive and idempotent (`CREATE INDEX IF NOT EXISTS`); no data is read or changed. Existing
indexes were already reasonable on `projectId`-led list filters, so only real gaps were added.

Why these: Prisma/Postgres do not index foreign keys automatically. Line-item tables are loaded by
`include: { items: true }` (a `WHERE poId IN (...)` per list/detail request) and had no index.

| Table | Index | Query pattern it serves |
|---|---|---|
| po_items, quotation_items, gate_pass_items, goods_receipt_items, stock_entry_items, contract_milestones, vendor_materials | parent FK (`poId`, `quotationId`, `gatePassId`, `goodsReceiptId`, `stockEntryId`, `contractId`, `vendorId`) | line items loaded with every document |
| goods_receipt_items | `poItemId` | received-vs-ordered quantity per PO line |
| approval_steps | `workflowId`; `(approverUserId, status)` | approval engine, My Work, approval pop-up |
| approval_workflows | `(projectId, status)` | pending-approval lists |
| purchase_orders | `vendorId`, `budgetHeadId` | vendor and budget-head screens/reports |
| quotations | `vendorId` | vendor screens |
| vendor_invoices, goods_receipts, gate_passes | `poId` (gate_passes also `invoiceId`) | per-PO chains |
| payment_requests | `poId`, `invoiceId`, `vendorId` | payment summaries per invoice/PO/vendor |
| payments | `paymentRequestId`, `journalVoucherId` | payment totals |
| journal_entries | `accountId` | ledger lookups |
| inventory_transactions | `goodsReceiptId` | GRN posting |
| purchase_orders, quotations, material_purchase_requests, vendor_invoices, payment_requests, goods_receipts, gate_passes | `(projectId, createdAt)` | default newest-first list sort (`orderBy createdAt desc` under a project filter) |
| audit_logs | `(projectId, timestamp)` | activity log ordered by time |
| app_notifications | `(userId, isRead, createdAt)` | notification bell poll (every 30 s per user) |

Dropped as redundant left-prefixes (`DROP INDEX IF EXISTS`): `audit_logs_projectId_idx`,
`budget_heads_projectId_idx`, `journal_vouchers_projectId_idx`, `app_notifications_userId_isRead_idx`.

`schema.prisma` carries the same `@@index` lines, so `prisma migrate` sees no drift.
Trade-off: every new index adds some write cost and storage; they are all on read-heavy tables.
Plain `CREATE INDEX` takes a short write lock per table; at current table sizes this is brief, but
run the deploy off-peak.

Not indexed on purpose: text search columns (`contains`/`insensitive` needs `pg_trgm` GIN; that is
an extension decision for the DBA, and global search is already an in-memory index), low-cardinality
`status` alone, and every `createdAt` on its own.

## 2. Query changes

| File | Before | After |
|---|---|---|
| `routes/accounting-reports.routes.ts` trial balance, profit & loss, balance sheet | 1 aggregate query **per ledger** | 1 grouped query (`utils/ledgerSums.ts`); same arithmetic |
| `routes/accounting-reports.routes.ts` budget-head report | 1 aggregate per budget head | 1 grouped query (detail rows unchanged) |
| `routes/finance-reports.routes.ts` bank/cash reconciliation | loaded **every posted transaction** into memory and summed in JS | `groupBy` account+type, summed in the database |

Query counts for these are deterministic: trial balance went from `1 + L` ledger queries to `2`
(L = number of ledgers). Timing is not measured (section 6).

Reviewed and left alone: list endpoints already paginate server-side (`crudFactory` and most
routes use `page`/`pageSize`), and only 9 of 454 `findMany` calls use `include` without `take`/`select`.

## 3. Monitoring (`services/perf/perfMonitor.ts`)

* `Server-Timing` response header: total ms, DB ms, query count (visible in browser dev tools).
* Request log lines gain `queries` and `dbMs`.
* `slow_query` (> `SLOW_QUERY_MS`, default 300) and `slow_request` (> `SLOW_REQUEST_MS`, default 1000)
  warnings. Only `Model.action` and duration are logged, never arguments, so no data leaks.
* `GET /api/perf` (requires `MANAGE_PROJECTS`): rolling per-route count/avg/p95/max, average queries
  per request, slow-query table, in-flight and peak concurrent requests, cache hit rates (auth user
  cache so far), memory. In memory, bounded, resets on restart.
* Pool: set `DB_CONNECTION_LIMIT` / `DB_POOL_TIMEOUT` (or `connection_limit` in `DATABASE_URL`).
  Unset = unchanged behavior. Prisma exposes no pool usage without a preview feature, so
  connection usage is not tracked.

## 4. Frontend

* Dashboard summary, admin dashboard summary and the pending-items dialog polled every 10 s;
  now 30 s (socket data-sync events still refresh them immediately). Trend widgets 30 s → 60 s.
* Main list query (`EntityPage`) now passes the abort signal, so an outdated search/page request is
  cancelled. Search was already debounced; React Query already dedupes identical keys and uses a
  30 s `staleTime`.

## 5. Not done (remaining bottlenecks)

* `goods-receipt.routes.ts` (`receivedByPo` per PO) and `payment.routes.ts`
  (`getInvoicePaymentSummary` per invoice) are still one-query-per-row. They need a batched
  rewrite of shared service functions on financial paths; I did not change them without a
  database to compare results against.
* `dashboard.routes.ts` (2,000 lines, ~50 queries across endpoints) still loads row sets and sums
  in JS in several places. Worth converting to grouped queries once measurements show which
  endpoints matter.
* No cursor pagination, no new server-side cache layer, no materialized views: nothing measured
  justified them, and the existing caches (auth user, in-memory search index) were kept.
* Substring search (`ILIKE '%x%'`) on list endpoints cannot use a btree index.

## 6. Measuring (do this on a local/staging copy, not the shared DB)

1. Restore a backup into a local Postgres; point `DATABASE_URL`/`DIRECT_URL` at it.
2. Capture the baseline **before** applying the migration: hit the main screens and read
   `GET /api/perf`, and run `EXPLAIN (ANALYZE, BUFFERS)` on, for example:
   `SELECT * FROM po_items WHERE "poId" IN (...)`,
   `SELECT * FROM purchase_orders WHERE "projectId"=$1 AND "deletedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 20`,
   `SELECT "ledgerId", SUM(debit), SUM(credit) FROM ledger_entries WHERE "voucherDate" <= $1 GROUP BY "ledgerId"`.
3. `npx prisma migrate deploy`, repeat, compare. To test 1k/10k/100k rows, generate synthetic rows
   in the local copy only.
4. Check `pg_stat_user_indexes.idx_scan` after a week; drop any new index still at 0.

## 7. Deploy and rollback

* Deploy: normal Railway deploy; `npm start` runs `prisma migrate deploy`, which applies the
  migration. No application downtime expected.
* Rollback of the indexes: run `backend/prisma/migrations/20261126000000_performance_indexes/ROLLBACK.sql`
  (drops the new indexes, recreates the four dropped ones). Application code does not depend on them.
* Rollback of code: revert the files listed below; the API response shapes are unchanged.

## 8. Files changed

Backend: `prisma/schema.prisma`, `prisma/migrations/20261126000000_performance_indexes/{migration,ROLLBACK}.sql`,
`src/utils/ledgerSums.ts` (new), `src/routes/accounting-reports.routes.ts`,
`src/routes/finance-reports.routes.ts`, `src/services/perf/perfMonitor.ts` (new),
`src/routes/perf.routes.ts` (new), `src/routes/index.ts`, `src/app.ts`, `src/index.ts`,
`src/middleware/requestLogger.ts`, `src/middleware/auth.ts`, `src/config/prisma.ts`,
`tests/perf-optimizations.test.ts` (new).
Frontend: `components/EntityPage.tsx`, `components/PendingItemsDialog.tsx`,
`pages/DashboardPage.tsx`, `pages/DenseAdminDashboard.tsx`.

## 9. Test results

Run on a clean checkout of the pull request branch (base `claude/unified-data-sync`).

* `npm run typecheck`: clean (shared, backend, frontend). `prisma validate`: valid.
* Mocked backend suite (e2e / real-DB files excluded): 655 pass, 13 tests fail, 10 files report failure.
  The same run without these changes gives 652 pass with an identical failure list, so the failures
  were there before; the 3 extra passes are `tests/perf-optimizations.test.ts`.
* Not run: real-DB suites, frontend (none exist), any load or concurrency test, financial-report
  numeric comparison against a real ledger. The migration has not been applied to any database.

## 7. Second pass (2026-12-23): lists that asked the database once per row

Cause: the Payments page (`/payments/pending-invoices`), the Goods Receipts form
(`/goods-receipts/available-pos`), My Work and Universal Pending ran 1 to 7 queries **per invoice or PO**.
With the server and the database in different regions those queries also filled the connection pool, so
every other screen (Purchase Orders included) waited behind them, and past 10 s failed with
"Timed out fetching a new connection from the connection pool".

| Change | Before | After |
|---|---|---|
| `getInvoicePaymentSummaries(ids)` (`services/invoice-payment.service.ts`) used by every list | 3 to 7 queries per invoice | 6 queries in total |
| `/goods-receipts/available-pos` | 1 query per PO | 2 queries in total |
| `/dashboard/admin-summary` | 6 waits one after another | everything independent asked together, bank/cash totals grouped |
| Purchase Orders page on opening | list + 100 whole POs + all vendors with money + budget heads | list + `GET /purchase-orders/my-approved` (4 fields); vendors and budget heads load with the form that needs them |
| Dashboard prefetch in `AppShell` | on every page opened first | only on the dashboard |
| Signed-in user cache | 10 s, one lookup per parallel request | 60 s (still cleared on any user write), one shared lookup |
| Indexes | none on these | `purchase_orders(parentPoId)`, `(quotationId)`, `goods_receipts(gatePassId)` |

Measured on a local PostgreSQL 16 with made-up data (600 POs, 500 invoices, 150 vendors), a pool of 9 and
**60 ms added to every round trip** to stand in for Singapore to Mumbai. Not production numbers.

| | Before | After |
|---|---|---|
| Purchase Orders page, list visible | 200-276 ms | 153 ms |
| Same page while someone else opens Payments | 3,342 ms | 154 ms |
| Purchase Orders page, data sent (before gzip) | 942 KB, 16 queries | 144 KB, 4 queries |
| `/payments/pending-invoices` | 17,849 ms, 3,011 queries | 245 ms, 7 queries |
| `/my-work/universal-pending` | 24,797 ms, 3,284 queries | 454 ms, 19 queries |
| `/goods-receipts/available-pos` | 2,952 ms, 395 queries | 247 ms, 2 queries |
| `/dashboard/admin-summary` | 1,125 ms, 46 queries | 494 ms, 37 queries |

Old and new code were run side by side on the same data; the answers of the changed endpoints were identical.

**Rule for new lists:** never call a per-record service inside `map` / `for`. Add a bulk version that takes ids.

**Distance.** `GET /api/perf` now returns `databaseDistance` (`roundTripMs`, `connectionLimit`, `serverRegion`).
In one region the round trip is about 1-3 ms. Railway has no Mumbai region, so the two ways to bring the
server and the database together are to move the database to Singapore or to host the backend in Mumbai elsewhere.

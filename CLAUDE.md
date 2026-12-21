# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Navigating the codebase: use graphify

Traverse and understand this codebase through the **graphify** skill (a knowledge graph of files, symbols and how they relate), not by grepping file after file.

- Before answering a question about the code, its architecture or how pieces connect, or before planning a change, query the graph first: what a module depends on, who calls it, the path between two pieces, what a change would touch.
- If `graphify-out/` does not exist yet (or is stale after large changes), build or refresh it with graphify first, then query it.
- Open and read the actual files only once the graph has pointed to them; use plain search (Grep/Glob) for exact strings the graph cannot answer (an error message, a literal key).

## Overview

Hospital Construction ERP: an npm-workspaces monorepo (`shared`, `backend`, `frontend`) covering procurement (MPR → quotation → PO → goods receipt → invoice → payment), finance/accounting (ledgers, vouchers, journal vouchers, budgets, bank/cash accounts), inventory/assets, site operations, and audit. The app root is `Final-hspl-erp/` (the outer `hospital-erp/` folder only wraps it).

## Commands

Run from the repo root (`Final-hspl-erp/`) unless noted.

```bash
npm run dev:backend        # tsx watch, API on :4000
npm run dev:frontend       # Vite on :5174 (proxies /api -> localhost:4000)
npm run build              # builds shared, then backend (prisma generate + tsc), then frontend
npm run typecheck          # tsc --noEmit in every workspace
npm run lint               # eslint . --ext .ts,.tsx
npm run format             # prettier (single quotes, semi, width 100, trailing commas)
npm run seed               # backend/prisma/seed.ts
npm test                   # backend vitest only (no frontend tests exist) -- see warning below
npm run i18n:check         # frontend en/te locale key check (run before finishing UI work)
```

Backend (from `backend/`):

```bash
npx vitest run tests/otp-service.test.ts                 # single test file
npx vitest run -t "name pattern"                         # single test by name
npx vitest run --exclude "**/e2e-real-*.test.ts"         # skip tests needing live Postgres
npx vitest run --config vitest.real.config.ts            # real-DB e2e (e2e-full-lifecycle + tests/scenarios), serial
npx prisma migrate dev                                   # create/apply migrations locally
```

**Warning:** the default `vitest.config.ts` includes every `tests/**/*.test.ts`, so a bare `npm test` / `vitest run` also runs `e2e-full-lifecycle` and `tests/scenarios`, which hit the real (shared hosted) DB. Run named test files instead.

Unit/logic tests mock Prisma; only the `e2e-real-*` / `vitest.real.config.ts` suites need Postgres at localhost:5432 (see `backend/tests/README.md`).

Requires Node 22.x (`.nvmrc`, `engines`). CI lives in `.github/workflows/` (`ios-build.yml`, `database-backup.yml`); there is no CI job for lint/typecheck/tests, so run `npm run typecheck`, `npm run lint` and the relevant vitest files yourself.

## Architecture

**Shared package (`shared/`)** is the contract between the two apps: enums (`UserRole`, approval statuses), `Permission` + `hasPermission`, `APPROVAL_CONFIG`/`APPROVER_ROLES`, socket events, and Zod schemas. Both apps alias `@hospital-erp/shared` directly to `../shared` source (vitest and vite configs), but the backend `build` compiles it first. Changing a role/permission/schema here affects both sides.

**Backend (`backend/src`)**: Express + Prisma (PostgreSQL) + Socket.io. `app.ts` builds the app (helmet, rate limit, `/health` with DB check), `index.ts` starts the server and the quotation-aging scheduler. All routes are mounted in `routes/index.ts` under `/api`.
- Auth: `middleware/auth.ts` verifies Firebase ID tokens (phone OTP login) and maps to a Prisma `User`; also enforces the Terms-accepted gate (`TERMS_NOT_ACCEPTED`). Outside production, `Bearer dev-token` (or `dev-token:<userId>`) resolves to a seeded user and skips the terms gate.
- Authorization: `rbacMiddleware(Permission)` checks role permissions from `shared`. Data is multi-project; handlers scope by `requireProjectId(req)` (`req.user.projectId`) — always filter queries by project.
- `utils/crudFactory.ts` (`createCrudRouter`) generates standard CRUD routers (auth, RBAC, Zod validation, search/sort/amount/date filters, audit logging) from a config with `transformCreate/afterCreate/...` hooks. Many `*.routes.ts` files use it; prefer it for simple entities.
- `services/approval.service.ts` is the generic multi-step approval engine keyed by `entityType` + `entityId`, with policies (`HEAD_GROUPS`, `PO_SINGLE_APPROVER`, `ANY_APPROVERS`, ...). Other services: audit logging, sequence numbers, in-app chat (`chat.service.ts` + `socket.ts`), PDF generation (pdfkit), OCR (tesseract + OpenAI) for invoices, push (Firebase) notifications, storage (local or Supabase via `STORAGE_MODE`).
- Deployment: Railway (`railway.json`); `npm start` runs `prisma migrate deploy` before `node dist/index.js`.

**Frontend (`frontend/src`)**: React 18 + Vite + MUI + React Query + Zustand. One file per screen in `pages/`; routing in `App.tsx`. `config/api.ts` is the shared axios instance (bearer token from `localStorage.firebaseToken`, global 401 → clear token and redirect to login, offline handling via `stores/networkStore`). `stores/authStore.ts` holds the user. Also packaged for iOS via Capacitor (`frontend/ios`, `capacitor.config.ts`, `.github/workflows/ios-build.yml`); storage access is wrapped in try/catch because iOS WebKit can block it. Vercel config in `frontend/vercel.json`.

## Notes

- Data model: `backend/prisma/schema.prisma` (~1700 lines) is the single source of truth for every entity and relation; read it before touching a query or writing a migration. Migrations live in `backend/prisma/migrations/`; assorted one-off scripts (backfills, `sql/`) also sit under `backend/prisma/`.
- Env vars: backend `.env` (`DATABASE_URL`, Firebase admin creds, `SUPABASE_*`, `STORAGE_MODE`, `JWT_SECRET`, `FRONTEND_URL`); frontend `.env.local` (`VITE_API_URL`, Firebase web config). `.env` files are gitignored.
- `backend/` contains many stray scratch files (`_prodtest*.txt`, `_checkdata.js`, `nul`); ignore them.
- `QA_Test_Plan.md` has manual/API/E2E test cases and role/user setup; DB backup/DR procedures are in `docs/`.

## Multi-project

One database hosts several completely separate projects (hospitals). Users, roles, PINs and logins are shared; **data is not**.

- The login page asks which project to enter first (`GET /projects/public`), and the app JWT carries a signed `projectId` claim. `authMiddleware` resolves `req.user.projectId` from it (falling back to `User.projectId` for old tokens or archived projects), so every handler keeps using `requireProjectId(req)`. `POST /auth/switch-project` re-issues the token; `useSwitchProject` + `utils/sessionCleanup.ts` clear caches and reload.
- Any ADMIN-type role (`Permission.MANAGE_PROJECTS`) creates/edits/archives projects on the Projects page (`/projects`). A new project starts empty.
- `Project.code` (e.g. `VGH`) prefixes every document number (`VGH-PO001`, `ABC-PO001`). Always generate numbers with `generateProjectSequenceNumber` / `generateVoucherNumber(type, projectId)` / `getProjectCode`, never a hard-coded prefix. The globally unique columns (`vendorCode`, `invoiceCode`, `paymentCode`, `jvNumber`, `assetId`) stay safe only because prefixes differ per project.
- Because users are shared, user lookups (approver roles, admins, push recipients) are **not** filtered by project; business rows always are. Never take a project id from the request body/query for data access.
- The backend `.env` points at the shared hosted database. Do not run `prisma db push`, `migrate reset`, seeds or the real-DB test suites against it; migrations are additive files applied with `prisma migrate deploy`.

## Contra (bank ↔ cash) vouchers

A voucher whose every line is a ledger linked to a bank/cash account (`isMoneyTransfer` in `voucher.routes.ts`) posts its bank/cash rows as `TRANSFER_IN` / `TRANSFER_OUT` (referenceType `TRANSFER`), also when cancelled or edited, so dashboards never count it as income or spending. A CONTRA voucher must use account-linked ledgers only (`contraLedgerError`). Bank/cash deposit/withdraw shortcuts post a CONTRA when the other side is an account. Migration `20261017000000_contra_rows_as_transfers` re-tagged older rows. The admin summary returns `cashFromBank` (net contra into cash).

## Global search

`GET /api/search?q=` (used by the top-bar search dialog) is backed by a read-only, in-memory index per project in `backend/src/services/search/`. It never writes to the database.

- **What is indexed comes from `schema.prisma`, not from a list.** `schemaGraph.ts` reads Prisma's model metadata: every table with `projectId` becomes a searchable record, every table without one that hangs off such a record (PO items, quotation items…) is folded into its parent's document, and comments/attachments fold into whatever record their `entityType`/`entityId` points at. New tables and columns are searchable after the migration with no code change.
- **`registry.ts` is the only manual part**: where a result opens (`path`), who may see it (`permission`, mirror the module's list endpoint), and `EXCLUDED_MODELS` for tables kept out on purpose. A table with no registry entry is still indexed but is shown to admin roles only and has no link; add a one-line entry when its page exists. `tests/search-schema.test.ts` fails if a new table is neither indexable nor excluded.
- Search is typo/partial-word tolerant, every typed word must match (best partial match otherwise), amounts and dates are matched in any common spelling, and a record is also found through the record it points at (a PO via its vendor's name). Records a role cannot see never lend text to others.
- Freshness: writes through this server refresh the affected record immediately (Prisma `$use` hook, plus a `$transaction` wrapper); a 60 s timestamp poll covers other writers; a 10 min id reconcile catches hard deletes; indexes rebuild after 3 h and idle projects are evicted. `SEARCH_WARMUP=false` skips the start-up warm-up. A search right after a save waits at most 400 ms for that refresh (`FRESHEN_WAIT_MS`), then answers. The search dialog keeps recent answers per query in memory, shows them at once and refreshes them behind.

## Speed: optimistic saves

Saves should feel instant: the screen changes on click, the request runs behind it, and a refused request is undone with an error toast.

- `frontend/src/utils/optimistic.ts`: `useOptimistic()` gives `apply` (call in `onMutate`), `undo` (in `onError`: rolls back + toast) and `restore` (roll back only, when a reopened dialog shows the error). Row helpers `patchRow`, `removeRow`, `insertRow` (new rows go only into lists on screen); spread `pendingProps(row)` on the row element to dim a row the server has not confirmed (`[data-pending]` in `index.css`). Always invalidate in `onSettled` so the server's copy replaces the guess.
- Form dialogs close in `onMutate`; on failure they reopen with what was typed. Because the dialog closes before the request starts, a `mutationFn` must take everything it sends as mutation variables, never read dialog state (`editingId`, `form`, `notesEditRow`…) from the closure.
- Approvals whose outcome depends on the workflow only dim the row (`patchRow(id, {})`); final outcomes (reject, cancel, delete, submit) show the new status.
- Concurrency: `rollback` skips (and refetches) a cache that a newer optimistic write touched since the snapshot, so a failed save never wipes a later one. `optimisticShared(qc, models, id, patch)` patches one record by id in every cached view of the connected group (unified sync); `undo(snapshot, err, retry)` adds a Retry button to the error toast (`useToast().error(msg, {label,onClick})`); `pendingProps` also sets `aria-busy`.
- **Instant create (MPR, PO, invoice, voucher, the three payment dialogs) and instant decisions (PO approve/reject, Combined Records).** The form/dialog closes on click, a dashed "Saving…" card shows (MPR/PO keep their own `savingRows` / `savingPos`; invoices, vouchers and payments use the shared `useSavingCards()` hook + `<SavingCard>` in `utils/savingCards.ts` / `components/SavingCard.tsx`; all kept in page state, **not** in the query cache: a refetch from another save or a sync event would wipe a cached row), and the "New" button shows "Saving…" and is disabled until the server answers. The payload is built when the button is pressed and passed as mutation variables (`createVars()` / `createPoVars()`), and the form is left untouched until the answer, so a refused save reopens it with everything typed plus the server's reason. A card leaves only after `invalidateQueries` has refreshed the list (no vanish/reappear). A refused approve/reject reopens `ApprovalActionDialog` with the error, the over-budget warning and the typed comment (`restore` prop), unless another dialog was opened meanwhile (then `optimistic.notDone` toast). Edits of an MPR dim the row (`patchRow`) the same way.
- Voucher create captures its proof file and linked payment request in the mutation variables (the success handler uploads the proof and navigates to Payments, so it must not read the form). Every entry point that reopens a form guards `createMutation.isPending` (toast `optimistic.saving`). Every create dialog must show `error` inside itself (the page-level banner sits behind the dialog's backdrop).
- Not instant yet (keep the button spinner): GRN, quotation, site bills, edits of vouchers/payments/invoices, uploads. Copy the pattern above (see `InvoicesPage.tsx` for the smallest example) when converting one.
- Backend: responses are gzip-compressed (`compression` in `app.ts`), and `authMiddleware` keeps the user row for 10 s (cleared on any `User` write through this server) so a click costs one database round trip less.

## Construction Progress and Site Photos

They share no data. Construction Progress is organised by **building stage**, not by day, and uses no AI:

- **Stages and items** (`progress_stages`, `progress_items`, `/api/progress-stages`, `routes/progress-stage.routes.ts`): the stages of the hospital (Cellar, Ground floor, 1st floor...) with work items inside each. A project starts with **none**: a manager loads the V Grand hospital list (`VGRAND_STAGES` in `shared/progress-template.ts`, from the floor plans: Cellar + Ground + 4 floors, 14,400 sq ft each, stage weights add to 100; `POST /progress-stages/template`, only for a project with no stages) or builds their own ("Edit stages"). Supervisors, Project/Construction heads, admins and super admins (`canManageProgress`) edit stages/items/weights and set each item's status.
- **Percentage rule** (pure, `shared/progress-stages.ts`, shown on the page): item = 0% not started / 50% in progress / 100% done; stage = weighted average of its items; whole building = weighted average of the stages (stage weight). Nothing is guessed.
- **Photos** (`progress_photos`, `/api/progress-photos`, own table, never Site Photos): one "Add photos" upload for any number of photos at any time (no daily model). Each photo carries `stageId` / `itemId` (both null = "not sorted yet") and `fileSource`: `MANUAL` (a person chose the place at upload or with `POST /progress-photos/file`; never moved automatically) or `DESCRIPTION`. `GET /:id/thumb` is the small preview.
- **Filing by description** (`shared/progress-match.ts`, `services/progress-match.service.ts`): a photo uploaded without a place is filed from the words the uploader wrote ("ground floor pillars cast"). The words are matched forgivingly with the project's own stage / item names: a stage needs 2/3 of its name's words (an "a / b" name is alternatives), an item inside the matched stage needs half; 1st/first/1, pillars/columns, basement/cellar, a few Telugu words, typos (`grnd flor pilars`) and shortened words count as the same word. The stage with the most matched words wins and the item is the best one inside it, else the stage only; a tie (two stages named, or a word every floor shares) or nothing close matches nothing. An item name only one stage has can pick its stage alone. Nothing matched = "not sorted". `POST /progress-photos/file-by-description` ("Sort by description") retries the unsorted photos, and creating/renaming a stage or item does it automatically. It never sets item status or percentages.
- **Upload queue** (`utils/progressUploads.ts`, zustand, outside any page): shrinks each photo in the browser (~1600 px JPEG), 3 uploads at once, retry failed, up to 500 per batch / 30 MB each; `ProgressUploadStatus` shows progress. Miko's "Daily progress photos" button opens the same `ProgressUploadDialog`.
- The old AI card (`/api/progress-ai`) was removed; the `progress_ai_photos` table is kept (excluded from search, Drive file refs) but nothing reads it.

## Internationalization (English / Telugu)

The frontend is bilingual via `react-i18next` (`frontend/src/i18n/`). A language toggle sits in the AppShell top bar and on the login page; the choice persists in `localStorage` (`appLanguage`).

- Never hardcode visible English in JSX. Use `useTranslation('<ns>')` and add the key to **both** `frontend/src/i18n/locales/en/<ns>.json` and `te/<ns>.json` (shared strings live in `locales/en.json` / `te.json`).
- Enum/status values go through `enumLabel()`, roles through `roleLabel()`, ledger groups through `ledgerGroupLabel()` (all in `utils/enumOptions.ts`). Use `dateLocale()` for `toLocaleString`/`toLocaleDateString`.
- Run `npm run i18n:check` before finishing UI work. It fails on en/te key mismatches or missing keys, and warns on hardcoded English (`--strict` makes warnings fail).
- Out of scope by design: PDF/CSV/print output, WhatsApp share text, legal pages, backend-supplied strings.

## AI assistant "Miko" (Telugu / English chat)

The assistant is branded **Miko** (UI strings in the `assistant` i18n namespace, system prompt in `engine.ts`). A chat drawer (`AssistantDrawer.tsx`, robot icon in the AppShell top bar) that reads records and prepares creates. Backend: `backend/src/services/assistant/` + `routes/assistant.routes.ts`, tests in `tests/assistant.test.ts`.

- **It never touches the database directly.** Every tool call is an HTTP call to this server's own `/api` carrying the user's own bearer token (`internalApi.ts`), so RBAC, project scoping, validation, approvals, sequence numbers and audit all apply unchanged. Loopback calls carry a per-process secret header so the rate limiter in `app.ts` skips them.
- **Capabilities, by construction.** `tools.ts` is the whole capability list: read tools (`list_records`, `get_record`, `search_records`, `my_tasks`, `describe_data`, `query_data`), create tools (vendor, MPR, quotation, PO, goods receipt, invoice, stock entry, site bill), action tools (submit/approve/reject/cancel MPR, finalize/reject quotation, approve/reject PO + change its payment type / budget head, approve/reject invoice, approve/reject payment request + `record_payment`, approve gate pass, approve/reject stock entry) and `ask_user` (a question with tap-able answers; it ends the turn without another model call). There is deliberately no delete / line-edit / voucher tool; `tests/assistant.test.ts` pins the exact list. Adding a capability is a code change in `tools.ts`.
- **Actions** (`actionTool()` in `tools.ts`) propose a card like creates; confirm replays `POST /<module>/:id/<action>` through the normal endpoint (approval rules, roles, audit unchanged). Cards for money/cancel (`needsPin`: `record_payment`, `approve_payment`, `cancel_mpr`) need the user's login PIN on confirm (`confirmAction(..., { pin })`, 5 wrong tries → 15 min lock). Up to 5 action cards per turn; one create per turn.
- **Data questions** (`query_data` → `POST /api/data-query`, `services/data-query/`): a structured spec (table, filters incl. one relation hop, period, fields, include child lines, sum/avg/min/max/count, groupBy with id→name labels), never SQL from the model. Guard rails: `catalog.ts` derives readable tables from the schema (project tables, their children through required relations, `CatalogItem*` global, `User` only id/name/role); `DATA_EXCLUDED` (documents, chats, audit log, push tokens, Miko's own log, projects) and secret-looking columns are never readable; `projectId` is pinned by the server; table access follows the search `REGISTRY` permission (unregistered = admins only) and per-user module switches. `dbGuard.ts` runs every query in a read-only, 5 s `statement_timeout` transaction tagged `miko.project_id` and, when available, as the NOLOGIN role **`miko_reader`**: column-level SELECT grants + RLS policies limit it to that project's rows. The guard migration (generated, `20261023000000_miko_reader_guard`) is **not yet in the repo**; until it is applied, the role is absent and queries still run read-only, project-pinned and column-filtered in code. When added, the migration never fails a deploy and leaves every other role's access unchanged (RLS turned on only where it was off, with a pass-through policy for all roles but `miko_reader`). `GET /api/data-query/status` says whether the role is active. After adding tables/columns Miko should read, run `npx tsx scripts/generate-miko-guard.ts` (new migration + `grants.generated.ts`); `tests/data-query.test.ts` fails until you do.
- **AI audit.** Every read tool call is logged in `assistant_actions` (status `READ`, args + row count); proposals/actions keep their usual rows. `GET /assistant/activity` (admins: everyone's in the project; others: their own) feeds the "Miko activity" dialog (`MikoActivityDialog.tsx`, history icon in the drawer).
- **Voice.** Mic → `POST /assistant/transcribe` (`gpt-4o-transcribe`); replies read aloud via `POST /assistant/speak` (`speech.ts`, `gpt-4o-mini-tts`, MP3, hourly cap). Voice mode (drawer header, `localStorage.mikoVoiceMode`): speech is sent on its own after a pause (client silence detection), the reply is spoken, then Miko listens again (not while a card waits for a tap).
- **Guided flows.** `flows.ts` defines the start menu (`GET /assistant/flows`, filtered by the create permission and the module switch) and, per flow, the short script injected into the system prompt: ask only what the record cannot be saved without, one question at a time, choices as `ask_user` buttons. The client sends the active `flow` with each message and gets it back; after a save the menu ("What next?") shows again. A record saved on the way (e.g. the vendor an invoice needs) continues the flow.
- **Propose → confirm.** A create tool validates args with the shared Zod schema, resolves labels via the API, and stores a `PENDING` row in `assistant_actions`; nothing is saved until the user confirms (`POST /assistant/actions/:id/confirm`), which replays it through the normal endpoint (adding `acknowledged: true` where the endpoint demands it). Proposals are per-user/project, expire after 30 min, and are claimed atomically (`EXECUTING`) so a double-click cannot create twice.
- Chat is stateless server-side: the client sends back the opaque `history` (sanitised in `sanitizeHistory`). Provider is OpenAI via `openai.ts` (model fixed to `gpt-5-mini` in code; `ASSISTANT_REASONING_EFFORT`, default `low`). The history stays in the neutral Gemini-shaped `ChatContent` format and is translated to Chat Completions messages there. OCR structuring (`services/ocr-openai.ts`, also fixed to `gpt-5-mini`) uses the same `OPENAI_API_KEY`.
- Env: `OPENAI_API_KEY` (funded account), optional `ASSISTANT_ENABLED`, `ASSISTANT_DAILY_LIMIT` (messages/user/day, default 150), `ASSISTANT_INTERNAL_URL` (default `http://127.0.0.1:$PORT`).
- **Photos / PDFs (OCR) work in every flow.** `reader.ts` reads the attached pages once (one `gpt-5-mini` vision call, strict JSON schema, plain-JSON retry if the schema is refused) into a `DocumentReading` (document type, issuer, numbers, dates, lines, totals, unreadable parts). The chat model only ever sees that reading as text, never the image. The files are kept server-side in `assistant_actions` rows (`tool '_document'`, status `DOCUMENT`, 2 h, `documents.ts`) and the client sends their ids back on later turns; the flow's own record takes them on propose (`_images`) and they are attached on confirm (`attachAs`), or sent as the multipart `file` for site bills (`fileField`). File data is wiped when saved, discarded, failed or expired (`purgeStaleFiles`). Without a chosen flow Miko picks it from the document type. A photo-based MPR is still saved as a DRAFT and the Supervisor named Akhil is notified (`notify.ts`); other records notify nobody.
- UI labels for confirmation cards/tables are keys (`assistant` i18n namespace), not backend strings; add a key to both `en`/`te` when adding a tool field or list column.

## Per-user module access

Admin 1, Admin 2 and super admins can switch any module on or off per user (Module Access page, `/api/module-access`, `module-access.routes.ts`). Users keep their role's default sidebar until overridden.

- Rules live in `shared/access.ts` (module registry, role defaults, override resolution, grants, API write-block rule). Overrides are stored in the `users.moduleAccess` JSON column.
- `authMiddleware` folds module grants into the user's permissions and rejects writes into a switched-off module with `MODULE_DISABLED`. Admin 1 / Admin 2 / super admins are never restricted.
- The sidebar, route guard, top bar, transaction register and global search all honour the overrides, and open sessions refresh via a socket event. When adding a module, register it in `shared/access.ts`.

## Unified data sync (edit anywhere, shown everywhere)

- **Server** (`backend/src/services/data-sync/`): one Prisma `$use` hook (`startDataSync()` in `index.ts`) sees every write from any route, service or scheduler. It (1) sends `SocketEvents.DATA_CHANGED` (`{changes:[{model,ids,actions}], by}`) to the project room, batched, and held back while a transaction is open; (2) reconciles mirrored fields from `mirrors.ts` (vendor / cash account / owner account name <-> linked ledger name, both directions, reading the committed row). `context.ts` carries project + user from `authMiddleware` (AsyncLocalStorage). Excluded tables: `DATA_SYNC_EXCLUDED_MODELS`. Frozen snapshots (an asset's purchase chain) are intentionally not mirrored.
- **Client**: `hooks/useDataSync.ts` (mounted in `AppShell`) turns those events, and our own successful non-GET calls (`app:api-write` from `config/api.ts`), into `refreshForModels()` in `utils/entitySync.ts`, which refetches every on-screen query of the connected group (purchases, money, stock are one group; site, documents are others). Unknown table = refresh everything. Other people's changes refresh a screen at most once per 30 s and never while the tab is hidden (`REMOTE_MIN_GAP_MS` in `useDataSync.ts`); our own saves refresh at once. Without this every save by anyone made every open app refetch ~20 queries and the API limiter answered 429. **API limiter** (`app.ts`, `middleware/rateLimitKey.ts`): a signed-in person (valid app token) counts on their own, reads at 20,000 per 15 min (only a runaway-loop breaker) and writes at 1,500; anonymous traffic counts by IP at 500 (login guessing). A refusal answers 429 `RATE_LIMITED` with `Retry-After`, is logged (`rate_limited`, with the person's busiest endpoints) and shows in `GET /api/perf` → `rateLimit` (busiest people and endpoints, recent refusals; `services/rate-limit-stats.ts`). The app (`config/api.ts`) waits the asked time (jittered, max 2 retries, only if ≤ 60 s) and shows `BusyBanner` instead of emptying screens; React Query never retries a 429. New screens: start the React Query key with the API path; add a new root to `entitySync.ts` only if it is a new root. New table: add it to a model set there. New duplicated field: add a row to `mirrors.ts`.
- Tests: `backend/tests/data-sync.test.ts`, `unified-description.test.ts`, `stale-edit-*.test.ts`. Description rules (what is shared, what is not) and the conflict report script: `docs/DATA_SYNC.md` section 7.

## Procurement flow notes

- **Quotations are finalized, not approved.** When a vendor MPR is fully approved, `createQuotationFromMpr` (`services/quotation.service.ts`) makes its first quotation from the MPR's vendor, items and estimated rates. Every quotation starts `SUBMITTED` ("waiting to finalize") with no approval workflow; quotations from other vendors can be added for the same MPR. `POST /quotations/:id/finalize` (old `/approve` is an alias) is open to Project Head, Head of Construction, Admin 1, Admin 2 and super admins (`canFinalizeQuotation` in `shared/`): it sets `APPROVED` + `finalizedAt/By` and raises the PO. A material can be finalized only once per MPR, but different materials may go to different vendors (several POs); once every MPR material is covered, the remaining waiting quotations become `REJECTED` ("not selected"). `/reject` closes one as not selected.
- **Save as draft (MPR page).** `saveAsDraft: true` on `POST /material-purchase-requests` (and `PUT` of a DRAFT) uses `createMPRDraftSchema` / `updateMPRDraftSchema`: nothing is required except a name on each line. `POST /:id/submit` refuses an incomplete draft (`draftSubmitProblems`, `services/mpr-draft.service.ts`). "Create MPR" stays strict and still saves a DRAFT.
- **Auto PO.** `services/po-from-quotation.service.ts` creates the PO of a finalized quotation as `PENDING_APPROVAL` with payment type `FULL_PAYMENT` (advance = grand total), no budget head, description from the quotation/MPR. The only thing that blocks a PO approval is a ₹0 amount (`PO_AMOUNT_MISSING`); the budget-overrun check stays (`BUDGET_OVERRUN` with numbers, needs a reason). Budget head and payment type are optional everywhere and set with `POST /purchase-orders/:id/change-budget-head` and `/change-payment-type`; both work while pending and after approval and **never** send the PO back for approval (an approved PO that had no head is committed to the budget when the head is first set). An edited PO books its commitment at edit time, so approval adds nothing for it.
- **Site bills** (`/site-bills`, `services/site-bill.service.ts`): bills up to `SITE_BILL_LIMIT` (₹5,000) paid at site, photo required. Each bill is an MPR with `isSiteBill` created already `APPROVED` (kept out of the MPR list). Several bills are combined into one PO (`POST /site-bills/generate-po`) against the per-project "Site Purchases (Reimbursement)" NON_VENDOR vendor (`isSiteBillBatch`, `reimburseTo`); bills point to it through `sitePoId` and become free again if that PO dies.
- **Site bills in Miko** (`services/assistant/site-bill-flow.ts`): tapping "Site bill" asks for the photo locally (no server call); a bill photo becomes the site-bill card straight from the document reading, without the chat model. Payment mode is never asked (bill's own mode, else CASH). Above `SITE_BILL_LIMIT` `propose()` turns it into a `create_mpr` card (`note: 'site_bill_over_limit'`, shop as vendor: existing exact match, else a NON_VENDOR read off the bill). Fixed replies go to the app as `notice` keys (`assistant` i18n `notice.*`).
- **Paid notices** (`services/payment-notify.service.ts`): whenever a payment request becomes PAID (`/payments/:id/pay`, `link-voucher`, `link-voucher-multi`, voucher with `paymentRequestId`), the PO raiser and the MPR creator/raiser get an in-app notification + push; for a site-bill PO each payer hears their bills were reimbursed. The person who recorded it is left out.
- **Receiving goods**: GRNs are allowed for every payment type. My Work reminds Supervisors (`isGoodsReceiver`) of approved POs still to receive (flag `PAID_IN_ADVANCE` for advance/full payment) and of receipts to inspect / post to stock.
- **Combined Records** (`/combined-records`, `services/combined-records.service.ts`): one record per purchase (MPR → quotations → POs → GRN → invoice → payment; quotation-only and PO-only chains are records too). Search matches any number in the chain ("PO60", "60", "MPR7", invoice codes), vendors and materials. The page runs every action through the normal endpoints; the separate pages link to it ("Combined record").
- **Super admin (`'*'`).** `findApprovableStep`, `isWorkflowOpenToRole` and `isModuleEnabled` (all in `shared/`) honour the override: any step, any order, every module. One approval by a super admin settles the whole workflow (`approvalService.approve` chains through the remaining steps, each audited as an override). Frontend pages must pass `user.extraPermissions` to `hasPermission` / `canOverrideApprovals`.
- **Notifications.** The person who approved/rejected is excluded from the push about their own action (`excludeUserId` on `notifyAllHeads` / `notifyApprovers`).
- **Contracts live inside Purchase Orders** (Contracts tab, `?tab=contracts`; `GET /purchase-orders?kind=contract`). Sub-POs are numbered `<contract>-SUB01`. The old `/contracts` page redirects there; the standalone `contracts` module has no page of its own any more.
- **Approval timing.** `components/ApprovalTiming.tsx` shows how long the Project Head / Head of Construction took, then how long the admins took (admin clock starts at the head's approval).
- **Repeat shipments.** MPR list/get responses carry `shipmentNo` / `shipmentFlags`: same vendor + same material (by name) requested again is the 2nd, 3rd... shipment.
- **Duplicate request check.** `services/mpr-duplicate.service.ts` (`findMprDuplicates`, rules in pure `evaluateMprDuplicates`) compares a request with the same vendor's earlier live requests in the project: every line (item + spec + quantity) the same, or same total plus one shared line = `DUPLICATE` ("entered twice", `times`); one shared line = `POSSIBLE`. A different quantity of the same material is a normal repeat order and is not flagged. Each match carries its POs and what was paid on them; payments to the vendor with no PO link for exactly the total are listed as `loosePayments`. Read-only, never throws. `POST /material-purchase-requests/duplicate-check` (form, before saving), `GET /:id/duplicates` (opened request), and `POST /` returns `duplicateWarning` (the request is still saved). UI: `components/MprDuplicateAlert.tsx`; Miko shows `result.warning` on the saved card. Tests: `tests/mpr-duplicate.test.ts`.
- **Materials.** `GET /material-purchase-requests/material-catalog` feeds the material type-ahead; MPR create/update (`canonicalizeMaterialCodes`) forces a material that already exists to reuse its existing code.
- **Fuzzy search.** `shared/fuzzy.ts` (`fuzzyFilter`) tolerates typos and spelling variants (lakshmi/laxmi). Vendor pickers use `components/VendorAutocomplete.tsx`; `createCrudRouter` takes `fuzzyFields` to retry a list search fuzzily when nothing matches. `hooks/useUrlState.ts` batches same-tick writes (react-router's functional `setSearchParams` otherwise drops the first one: this was why list searches did nothing).

## Edit access (Supervisor edits of approved requests / POs)

A Supervisor / Site Supervisor (`needsEditAccess` in `shared/enums.ts`; super admins never) edits a material request or PO freely until a head approves it (an edit then re-raises approval as before). After that they must ask for **edit access**; admins decide in My Work; an approved request lets that person edit that one record for `EDIT_ACCESS_WINDOW_HOURS` (24 h, several saves) and the edit **stands with no new approval round**.

- **Locked** = request `APPROVED` / `QUOTATIONS_RECEIVED` (`isMprLocked`); PO `APPROVED` / `PARTIALLY_DELIVERED` / `DELIVERED`, or `PENDING_APPROVAL` once its head step is approved (`isPoLocked`). Both in `services/edit-access.service.ts`; the frontend mirrors the PO rule in `hooks/useEditAccess.ts`.
- **Enforced on the server** where a Supervisor changes content: `PUT /material-purchase-requests/:id`, `POST /purchase-orders/:id/edit-unapproved`, `POST /purchase-orders/:id/edit`. They call `checkEditAccess(user, type, id, locked)` and answer 403 `EDIT_ACCESS_REQUIRED`; a live grant sets `viaGrant`, which makes the edit stand like an admin's (`adminEdit` / `keepStanding`) and puts `editAccessRequestId` in the audit entry. Notes, payment type, budget head and PO classification were never re-approved and are not gated.
- **API** (`/api/edit-access`, `routes/edit-access.routes.ts`): `POST /` (`entityType`, `entityId`, `reason` ≥ 5 chars), `GET /mine`, `POST /:id/approve|reject` (`note`; admins and super admins only, claimed atomically), `POST /:id/cancel`. Table `edit_access_requests` (migration `20261218000000_edit_access_requests`); no relations. Excluded from global search and Miko data questions.
- **My Work**: kind `EDIT_ACCESS`; admins get it under "needs action" with the reason and Approve / Reject (`EditAccessDecision` in `MyWorkPage.tsx`), the requester sees it under "waiting". The request also pushes an in-app notice to every admin role, and the decision notifies the requester.
- **UI**: `components/EditAccessGate.tsx` wraps the Edit control (MPR page, both PO Edit controls): normal button, or "Request edit access" (reason dialog) / "Edit access requested" / "Ask again" with the admin's note. `data-edit-keep` keeps it visible past the Supervisor edit lock. Strings in the `editAccess` i18n namespace.
- Tests: `tests/edit-access.test.ts`, `tests/my-work.test.ts`.

## Approval pop-up

A card with Approve / Reject (plus "Later") that opens in the app for requests waiting on the signed-in user. Off for everyone except Project Heads (`users.approvalPopup`, set by migration `20261125000000_approval_popup`); Admin 1 / Admin 2 / super admins switch it per user on the Module Access page (`PATCH /module-access/approval-popup`). It is only a layer on top of the existing approvals.

- `GET /api/approval-popup` (`services/approval-popup.service.ts`) returns My Work's `APPROVE` items of kind MPR / PO / INVOICE (so it follows the normal rules for who may decide), with the MPR material lines. `enabled: false` when the user's switch is off. Read-only.
- Approve / Reject call the normal `/<module>/:id/approve|reject` endpoints, so the workflow, statuses, audit and notifications are untouched.
- Live: a Prisma `$use` hook on approval-bearing tables sends `SocketEvents.APPROVAL_POPUP_REFRESH` to switched-on users (debounced 0.7 s); the app also refetches every 60 s and on focus. "Later" hides a card for the browser session.
- Frontend: `components/ApprovalPopup.tsx`, mounted in `AppShell`. Tests: `tests/approval-popup.test.ts`.

## Locked documents

General documents (Documents → General) can be PIN-locked. The uploader sets a personal 6-digit **document PIN** (`users.documentPinHash`, separate from the login PIN; change needs the old PIN, or the login PIN to reset). A locked document (`documents.isLocked`) is masked in the list (no name for others, no description/file/people) until `POST /documents/:id/unlock` is called with the uploader's PIN (their 6-digit document PIN, or, if that is forgotten, their 4-digit login PIN; the lengths tell them apart); that returns a 15-minute token (own secret, not a login token) sent back as `x-doc-unlocks` (list) / `x-doc-unlock` (file). The `Document` model is excluded from global search so locked names cannot leak.

## Item catalog, specifications and the price check

- **One list for every project** (`catalog_items` + `catalog_item_specs`, `shared/catalog.ts`), a deliberate exception to "data is per project": codes are `MAT-0001` / `SRV-0001` (no project prefix) and price history compares across projects. Excluded from global search.
- **Every material line links to it.** Request, quotation, PO, gate pass, receipt and stock-entry lines carry `itemId` + `specification`; stock items carry `catalogItemId` + `specification` (one stock item per item + spec, named `lineLabel` = "Steel - 12mm TMT Bar"). The server resolves every incoming line with `resolveCatalogLines` (`services/catalog.service.ts`; `catalogLinesMiddleware` on routes taking `items`, plus `createQuotation`, site bills and inventory item create): found by id, name or alias, else created (a predefined alias like "tmt bars" becomes the predefined item "Steel" with its starting specs); a typed spec is matched in that item's own list or added to it. Never write a material line without going through it.
- **Line identity is item + spec** (`lineKey`, `findLine` in shared): use them, not `materialName.toLowerCase()`, when matching lines across documents. GRN create takes `poItemId` per line.
- Frontend: `MaterialAutocomplete` (`useMaterialCatalog(enabled, kind)`), `SpecAutocomplete`, `CatalogLineFields`. Admins/heads/supervisors (`canManageCatalog`) tidy the list on Settings → "Items & specifications" (`ItemCatalogDialog`: rename, merge, make-spec-of, spec list, vendor prices); `services/catalog-admin.service.ts` rewrites every line table and stock item the same way. Finalized documents (approved POs, finalized quotations, posted receipts) keep showing their approved wording (`recordedName` / `recordedSpecification`, see `docs/DATA_SYNC.md` section 7): any `select` of `materialName` for display on those tables must include both.
- **Old data**: `services/catalog-backfill.service.ts` runs at start-up (idempotent, only rows with no link; `CATALOG_BACKFILL=false` skips) and links old lines, carrying specs request → quotation → PO → gate pass by name order.
- **Price check** (`POST /catalog/price-check`, `PriceFlag` / `usePriceCheck` / `LinePriceFlag`): last PO price for the same item + spec (else finalized quote, else earlier estimate), difference and %, every vendor's latest/lowest, cheapest marked. Warns only, never blocks.
- **Service requests are numbered `<code>-SR001`** (materials keep `-MPR001`); switching type renumbers; the previous number is kept in `material_purchase_requests.legacyNumber` (searched by the MPR list).

## "Payment done" WhatsApp messages

Text only (no picture). `services/payment-message.service.ts` builds the wording and picks who can get it (vendor ticked by default; a one-off shop tells whoever paid for it; office payments list the Project Head only, site payments add Head of Construction and Avinash); `payment-confirmation.service.ts` loads the facts and does `autoSendPaymentDone`; `GET /payments/:id/confirmation` feeds `PaymentConfirmDialog`.

- **Off until three env values exist** (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_PAYMENT_TEMPLATE`, see `.env.example`): then the dialog shows tick-boxes + Send and `POST /payments/:id/confirmation/send` sends through the WhatsApp Cloud API with the approved template (`whatsapp-send.service.ts` documents its body). Without them each name has a button that opens the wa.me chat. No code change is needed to switch on.
- `PAYMENT_DONE_AUTO_RECIPIENTS` (default Kaushal) are told about every PAID payment automatically; they also sit first in the dialog.

## Final checklist before inventory

`services/inventory-checklist.service.ts` (`evaluateReceiptChecklist`, pure; `GET /goods-receipts/:id/checklist`): request approved (site bills: every bill; contract bills: the contract), quotation finalized (vendor POs only), vendor / non-vendor path correct, PO approved, gate pass approved, gate pass photo, inspected, every line on the PO and in the catalog. `POST /goods-receipts/:id/post` refuses with `CHECKLIST_INCOMPLETE` until all pass (no override). Lines of SERVICE catalog items are signed off but never become stock. UI: `ReceiptChecklist` in the GRN detail and the post dialog. Direct stock entries keep their own approval and are not checklisted.

## Inventory matching and merging

Goods receipts and stock entries find the inventory item for a material through `services/inventory-match.service.ts` (`findInventoryItemForMaterial`): by **catalog item + spec** first (a spec'd line never lands on old mixed stock of the bare name), then by **material code** (`inventory_items.materialCode`, the code the material carries in material requests), then by the alias of a merged duplicate, then by plain name; a match without a code gets it. `GET /inventory/duplicates` groups look-alike items (same code, or names equal ignoring spelling; different sizes/numbers or item types are never grouped) and `POST /inventory/merge` (admins/supervisors) folds one into another: movements and assets move across, stock and value add up, the source is retired and its name/code kept in `aliases` so later receipts land on the kept item. UI: Inventory → "Merge duplicates".

## Task Hub integration (approvals in Task Hub)

Approvers (Project Head, Head of Construction, Admin 1, Admin 2, super admins: `canLinkTaskHub` in `shared/enums.ts`, same people as `canFinalizeQuotation`) see their ERP approvals in the separate Task Hub app (`Desktop/taskhub-mobile`, own backend and database). Code: `services/taskhub.service.ts`, `routes/taskhub.routes.ts` (`/api/integrations/taskhub`), tests in `tests/taskhub-integration.test.ts`.

- **Linking, no phone numbers needed.** Settings → "Task Hub" card (`TaskHubLinkCard`) calls `POST /link-code` and shows a 6-digit code (10 min, one use). Codes live only in server memory (no table, by choice: no migration), so a redeploy drops unused codes and it assumes one server instance. The person types it into Task Hub; Task Hub's server calls `POST /link { code }` and keeps the returned ERP user id. The role is re-read on every call, so whoever holds the title gets the list.
- **Reading.** `GET /approvals?erpUserId=` returns My Work's `needsAction` items with action `APPROVE`/`FINALIZE` for that user in every live project, oldest first, each with `project {id, code, name}` and `url` (ERP link with `?project=<id>`). `user: null` = deactivated (Task Hub should unlink); `eligible: false` = no longer an approver. Read-only.
- **Auth.** `/link` and `/approvals` are server to server: header `x-taskhub-secret` must equal `TASKHUB_SYNC_SECRET` (503 `TASKHUB_NOT_CONFIGURED` when unset). Such calls skip the API rate limiter.
- **Nudge.** With `TASKHUB_WEBHOOK_URL` set, a Prisma `$use` hook watches writes to approval-bearing tables and, after 3 s quiet (at most 15 s), POSTs `{ event: 'erp.approvals.changed', models, at }` signed with `x-erp-timestamp` + `x-erp-signature` = hex HMAC-SHA256 of `` `${timestamp}.${body}` `` keyed by `TASKHUB_SYNC_SECRET`. It says only that something changed; Task Hub re-reads `/approvals`.
- **Deep links.** `ProjectLinkSwitcher` (mounted in `App.tsx`) handles `?project=<id>`: switches project if needed (`useSwitchProject().switchTo(id, landing)`), then opens the page without the parameter. A signed-out user lands on login and then home.
- Env: `TASKHUB_SYNC_SECRET`, `TASKHUB_WEBHOOK_URL`, optional `ERP_PUBLIC_URL` (link base, default first `FRONTEND_URL` entry).

## File storage: Google Drive

`STORAGE_MODE=gdrive` sends new uploads to Google Drive (`services/gdrive-storage.service.ts`, OAuth as the Drive owner: `GOOGLE_OAUTH_CLIENT_ID/SECRET/REFRESH_TOKEN`, folder `GOOGLE_DRIVE_FILES_FOLDER_ID`). The record's existing path column holds `gdrive:<fileId>`; files saved earlier keep opening from Supabase / the local folder (`RoutingStorageService`). Files are never shared: the ERP downloads and sends them after its own checks. Never read a stored path from disk or parse it for an extension; go through `getStorageService()` / `serveFile`.

- **Folders per module.** Uploads go to `<root>/<Module>/` ("Quotations", "Payment Vouchers"...). The module comes from the API path (`storageModuleContext` in `app.ts`, table in `services/storage/drive-context.ts`); `/attachments/upload` uses the record's `entityType` (`setStorageModule`). Uploads outside a request use the kind of file (`documents`, `photos`...). The middleware re-binds the request's stream events because multer otherwise loses async context (the duplicate guard's context in `duplicate.service.ts` is still lost after multer, as before).
- **Safe deletes.** `SafeDeleteStorageService` (`services/storage/safe-delete.ts`) waits 15 s after `deleteFile` on a Drive path, then trashes the file only if no record in any table (`FILE_COLUMNS` in `services/storage/file-refs.ts`) still points at it: replaced files, rolled-back deletes and files linked to several records are safe. Trashed files stay recoverable for 30 days. **New file column?** Add it to `FILE_COLUMNS`.
- **Migration** (`scripts/migrate-files-to-drive.ts`, logic in `services/storage/drive-migration.ts`): `--dry-run` first; a plain run copies images/PDFs (`--all-types` for everything), checks Drive's MD5/size against the original, then repoints every record using that path in one transaction. Resumable (state file `DRIVE_MIGRATION_STATE`, plus a hash-of-old-path tag on each copy). `--verify [--download]`, `--orphans [--trash]`, `--cleanup-legacy` (deletes originals only after re-verifying the copy and only if nothing still points at them). Runs against whatever `DATABASE_URL` points at: on the shared database only deliberately.
- Every Drive upload carries private app properties `erp=1` and `sha256` (orphan check, migration).
- Tests: `tests/gdrive-*.test.ts` (in-memory Google at the fetch level in `tests/helpers/fake-google-drive.ts`).

## Second brain (Notion)

This project is documented in Akhil's Notion second brain: "Hospital Construction ERP (Final-hspl-erp)" (https://app.notion.com/p/3fcfb1c823578191b029cbe46451e533). Root page: https://app.notion.com/p/3fcfb1c82357815bb1c2f8b544e206aa

When a session here finishes a feature, fix, schema change, new endpoint, new env variable, deploy change or architecture decision, and Notion tools are available, update that Notion page before ending the session:
- Add a dated bullet to "Recent work" saying what changed in plain words.
- Update any affected section (API endpoints, database tables, env variable NAMES, commands, deploy, rules) and the "Last commit" date.
- Make the smallest edit; don't rewrite unrelated content.
- Never put secret values in Notion (keys, passwords, tokens, connection strings, .env values). Variable names are fine.

If Notion tools aren't available in the session, skip this; a nightly job also syncs recent commits.

## Payroll

Fixed monthly salaries and what was paid against them (`/payroll`, `GET /api/payroll?month=YYYY-MM`, `shared/payroll.ts`, `services/payroll.service.ts`, `tests/payroll.test.ts`). Hospital project (`VGH`) only; Admins, super admins and the Accountant only. No tables of its own: people are `Staff` rows with a base salary (attendance is ignored), and money goes through the normal chain, a request against the Non-vendor with the same name, then PO and payment. A request line saying "advance" is an advance, else one saying "Salary" is salary; any other request in that name (a purchase, a reimbursement) is left out; the month is the one the request was raised in (IST). The page only warns when more than the salary is raised. An advance given without a PO is typed on the page ("Add advance", refused above what is left); with no table of its own it is an audit-log row (`PAYROLL_ADVANCE`, hidden from the activity log for non-payroll viewers; removing adds a cancel row) and posts nothing to cash or ledgers. A request can be left out of Payroll (`PUT /payroll/requests/:id/counted`, no button in the UI; audit-log `PAYROLL_SKIP`, latest row wins); the request, PO and payment are untouched. "Create PO" opens the usual Create PO form with the person picked (`/pos?payrollPayee=`; creation is unchanged, so a Non-vendor still needs an approved request there).

## All Pending

Only three things (by the user's choice): requests waiting for approval, POs waiting for approval and approved payments not yet paid, with the role each is with and since when (`/all-pending`, `GET /api/pending`, `services/pending.service.ts`, `pages/AllPendingPage.tsx`, `tests/pending.test.ts`). Module `allPending`, on for everyone; `visibleStages` limits each viewer to stages they could open, and money (other than request estimates) needs `VIEW_FINANCIALS`. Read-only: "Open" goes to the record's own page. My Work and the Supervisor's goods page at `/pending` are separate and unchanged.

# Unified editing and data synchronization

How shared information stays consistent across modules. Read with `CLAUDE.md` ("Unified data sync").

## 1. Principle

Almost every cross-module fact is **stored once and referenced by id** (Prisma relations), so an edit to the
one authoritative row shows everywhere it is read. Three kinds of data need extra care:

| Kind | Rule | Where it lives |
|------|------|----------------|
| Live master data (vendor, project, phase, budget head, accounts, catalog item, staff) | Edit once; every reader joins by id and sees the new value. The client refetches on every change (`data:changed`). | the master row |
| Mirrored copies (a name copied onto another table) | Kept equal by one central hook, both directions, audited. | `services/data-sync/mirrors.ts` |
| Historical snapshots (what was true at the time) | Never rewritten by a master edit. | see section 4 |

## 2. Dependency map

```
Project ──┬─ Vendor ──┬─ VendorBankAccount (primary mirrored onto Vendor bank columns: vendor-bank.service)
          │           ├─ Ledger (SUNDRY_CREDITORS)   name mirrored  Vendor.name <-> Ledger.name
          │           ├─ Quotation ── QuotationItem ┐
          │           ├─ PurchaseOrder ── POItem ───┤
          │           ├─ VendorInvoice ── PaymentRequest ── Payment ── Bank/CashAccount ── Ledger
          │           └─ Contract / WorkTask / Activity / Asset(vendor snapshot)
          ├─ MaterialPurchaseRequest ── MPR items ──┐          (all line tables carry itemId + specification)
          ├─ GatePass ── items ── GoodsReceipt ── items ┤
          ├─ StockEntry ── items ──────────────────────┴── CatalogItem (global master: name, code, unit, category)
          ├─ InventoryItem (catalogItemId + specification) ── InventoryTransaction ── Asset
          ├─ BudgetHead ── PO / PaymentRequest / JournalEntry / LedgerEntry / revisions
          ├─ JournalVoucher ── LedgerEntry ── Ledger ── (Bank|Cash|Owner account, Vendor)  name mirrored
          ├─ Phase ── Activity ── SitePhoto / PO / Quotation / inventory txns
          ├─ WorkTask ── linked Quotation / PO
          └─ ApprovalWorkflow ── steps ── (MPR | Quotation | PO | Invoice | PaymentRequest | JournalVoucher)
```

Reports and dashboards (`/dashboard`, `/finance-reports`, `/transaction-register`, `/combined-records`,
`/my-work`) are derived on read from the rows above; they hold no copy of their own.

## 3. Authoritative source per shared field

| Field | Source of truth | Copies | How copies follow |
|-------|-----------------|--------|-------------------|
| Vendor name, GST, PAN, phone, email, address, contacts | `vendors` | none (all readers join `vendorId`) | live join + client refetch |
| Vendor primary bank details | `vendor_bank_accounts` (primary) | `vendors.bankName/...` | `vendor-bank.service` (existing, transactional) |
| Vendor name on its ledger | `vendors.name` | `ledgers.name` | data-sync mirror, **both directions**, audited |
| Cash account / owner name on its ledger | the account | `ledgers.name` | data-sync mirror, both directions, audited |
| Bank account name on its ledger | `bank_accounts` | `ledgers.name` (derived "Bank - A/c n") | `ensureBankLedger` after account update (existing) |
| Material name, code | `catalog_items` | `materialName`/`materialCode` on every line table, `inventory_items.name/materialCode` | `renameCatalogItem` rewrites all lines + relabels stock (existing) |
| Material unit, category | `catalog_items` | `inventory_items.unit/category` | `renameCatalogItem` now also updates stock rows; Inventory edits are routed to it |
| Request description | the MPR | quotation/PO notes, payment request description | `description-sync.service` (existing) |
| Project name, address, GST | `projects` | none | live join |
| Budget head name | `budget_heads` | none | live join |
| Totals, balances, outstanding | computed from lines / ledger entries / payments | `currentBalance`, `totalValue` caches | updated only by posting operations (existing) |

Fields with similar names that are **not** the same information: `Asset.vendorName` (snapshot at purchase),
`StockEntry.supplierName` (free text: shop, owner, other project), `DuplicateFlag.vendorName` (snapshot at flag time),
`Comment.deletedByName` (who deleted, at the time).

## 4. Historical and financial protection

Master edits never touch: asset purchase chain (`vendorName`, `poNumber`, ... "frozen"), posted ledger entries and
vouchers, approved POs (their changes keep going through edit/revision/re-approval), finalized invoices,
document numbers (the project code prefix is part of the number), approval history.
Money changes keep using the existing workflows (voucher edit/cancel with reversal rows, payment approval, PO edit
booking its commitment). The sync layer only **announces** and **refreshes**; it adds no new way to change a posted amount.

## 5. The centralized mechanism

* **One write hook** (`services/data-sync/changeFeed.ts`): sees every Prisma write from any route, service,
  scheduler or the assistant. Sends one batched `data:changed` socket event per project burst (held while a
  transaction is open, so nothing is announced before commit). Reconciles mirrors by re-reading committed rows;
  updates only rows that differ, so two mirrored sides cannot loop.
* **One client listener** (`hooks/useDataSync.ts` + `utils/entitySync.ts`): every on-screen query of the connected
  group refetches; own saves refresh immediately without waiting for the socket; reconnect refreshes everything.
* **Permissions**: nothing new can write. Edits still go through the owning module's endpoint with its RBAC, module
  switches, validation, approvals and audit. Inventory edits of shared material fields require catalog rights
  (`canManageCatalog`), otherwise 403 `CATALOG_MASTER`.
* **Audit**: normal edits keep their route audit rows. Changes made to *another* record because of an edit
  (ledger renamed because the vendor was) get their own `audit_logs` row: acting user, time, old and new value,
  `sourceModule`, `changedBecause`.
* **Concurrent edits**: generic update endpoints (`createCrudRouter`) refuse a save from a screen opened before someone
  else's save (`409 STALE_EDIT`, header `x-expected-updated-at`); `EntityPage` sends it automatically. Callers that
  do not send the header behave as before.

## 6. Not covered / limitations

* The stale-edit guard (`utils/staleEdit.ts`) covers the generic update endpoints, PO notes / edit / edit-unapproved,
  invoice update and voucher edit. Screens send the header for the generic pages, the PO screens and the voucher
  screen. Not yet guarded: PO contract-terms (its summary does not carry `updatedAt`), GRN, gate pass, payment and
  quotation edits, and the invoice update has no screen that calls it today (server-side only).
* A form that is already open does not update while open (it would overwrite typing); the stale-edit guard catches the
  conflict on save for the screens above.
* Catalog rename and unit/category edits are global (catalog is shared by every project by design).
* Bank-account ledger names are derived from several fields, so a direct ledger rename is not copied back to the account.
* Mirrors reconcile about 0.35 s after the write (batched); a rolled-back transaction leaves nothing changed.

## 7. Description

"Description" means two different shared things in this ERP; each has one source of truth. Every other text field
named description / notes / remarks / purpose is transaction-specific and is **not** synced.

| Shared description | Source of truth | Copies that follow (same record chain only) | Editable from |
|--------------------|-----------------|----------------------------------------------|---------------|
| Purchase description | `material_purchase_requests.description` | `quotations.notes`, `purchase_orders.notes`, `payment_requests.description` (INVOICE / ADVANCE types) | request, quotation, PO (edit details, edit-unapproved, contract terms), invoice / advance payment edit; reads on invoice, GRN, gate pass and reports are live joins |
| Item description (name + specification) | `catalog_items.name` and `catalog_item_specs.value` | `materialName` / `specification` on request, quotation, PO, gate pass, receipt and stock-entry lines; `inventory_items.name`; assets read the stock item | Settings -> Items & specifications, Inventory item edit, and the pencil beside a material line on requests, quotations, POs, invoices, gate pass, goods receipt, inventory and asset screens (`ItemNameEdit.tsx`; needs catalog rights) |

`services/description-sync.service.ts` does the purchase sync (`syncChainDescription`, called by every editor above;
the payment edit calls it inside its own transaction). Not synced on purpose: gate pass purpose / remarks, stock entry
and asset notes, invoice notes, expense descriptions, voucher and ledger narrations, documents, tasks, issues, projects,
vendors. Closing a request with a receipt appends a closing remark to the request description only (not propagated).
Free typing in a PO / request line chooses a different material; it never renames the shared item, because that would
rename it for every project.

**Finalized documents keep their wording.** Before an item, specification or merge rewrites lines, approved /
delivered POs, finalized quotations and posted goods receipts save what they said in `recordedName` /
`recordedSpecification` (first approval wins). `materialName` still follows the catalog, so quantity matching across the
chain is unchanged; API responses and PDFs show the recorded wording (`utils/recordedWording.ts`, applied by the JSON
replacer). A fixed `select` on those line tables must include both columns. A revision (PO edit, request revision) clears
them. List summaries that rebuild lines (My Work, approval pop-up, combined-record search) show the current name.
Test: `DESC_E2E_DB=<throwaway db> npx vitest run tests/e2e-real-description-sync.test.ts`.

Before relying on it for old data, run the read-only report (writes nothing):

```
npx tsx scripts/report-description-conflicts.ts [projectId] [--json]
```
It lists purchase chains whose copies differ from the request's description, and lines / stock items whose text differs
from the catalog item. Existing differences are not rewritten; each purchase aligns the next time anyone saves its
description, and nothing financial changes.


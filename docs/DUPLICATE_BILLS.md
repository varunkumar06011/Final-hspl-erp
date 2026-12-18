# Duplicate bill prevention

One register (`bill_identities`) covers every record that carries a bill. Rules are pure functions in
`backend/src/services/bill-rules.ts`; enforcement is `bill-registry.service.ts`.

## Protected modules

| Module | On entry | Before processing |
|---|---|---|
| Vendor invoices (create, edit, file upload) | checked | approve, post to books |
| Site bills (create, edit) | checked | generate PO, PO payment |
| Purchase / journal vouchers that credit a vendor | checked | voucher settlement and linking |
| Material request receipts | checked | request approval, PO payment |
| Expense claims with a file | checked | payment |
| Payment requests, payment sheets, record payment | bill status, payment reference | every step |

## Detection rules

Bill numbers are compared ignoring capitals, spaces and punctuation. Financial year is April to
March (IST). The legal entity is the project.

- **Confirmed** (blocked, no override): same party (vendor, GSTIN or name), number and financial
  year; or an identical file (SHA-256), or a PDF with identical text.
- **Suspected** (saved only as "Request review"): similar number; same number in another year with
  the same amount; same party, amount and date; same PO and amount that together exceed the PO;
  a document that OCR (local only) reads as another bill's number.
- Amount or date alone never flags anything.

## Database

Migration `20261211020000_duplicate_bill_prevention`:

- New tables `bill_identities`, `duplicate_attempts`, `idempotency_keys`.
- Unique `(projectId, identityKey)` and `(sourceType, sourceId)`; lookup indexes; GIN on hashes.
- Partial unique index: one live purchase voucher per invoice (skipped if old data already breaks it).
- Drops the unique constraint on `(vendorId, invoiceNumber)`: a vendor may reuse a number in a new
  financial year. The register enforces the identity instead.

## Review and resolution (`/duplicate-bills`)

For Accounts Head, admins and super admins. Every decision needs a reason and is audited.

- **Suspected:** release as genuine, confirm as duplicate, or correct the bill number.
- **Confirmed:** cannot be released. Cancel or reverse the extra record in its own module, or correct a
  mistyped number. Money already paid on copies is shown so it can be recovered.
- **Attempts:** every blocked try with user, module and reason; 3 or more in a week are marked.

Nothing is deleted, merged or re-priced automatically.

## Deployment

1. Take a database backup.
2. Deploy as usual: `npm start` runs `prisma migrate deploy`.
3. About 5 seconds after start the server registers existing bills (it reads stored files to hash them).
4. Finance opens Duplicate Bill Review. Older bills that match another are held until resolved.

## Limitations

- No bulk bill import exists in the app; one added later must call `registerBill`.
- Goods receipts and stock entries create no liability and are not checked.
- Legacy account-based journal vouchers are not covered.
- Re-scanned or re-photographed copies are only caught through the number, amount, date or local OCR.
- An invoice saved without a bill date uses the entry date.
- A reviewer can release a bill they entered themselves.

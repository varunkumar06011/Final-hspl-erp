-- Vendor bank account details, verification, soft delete, and the payee frozen on payments.
-- Additive: existing accounts become VERIFIED and keep every value.

ALTER TABLE "vendor_bank_accounts"
  ADD COLUMN IF NOT EXISTS "branchName" TEXT,
  ADD COLUMN IF NOT EXISTS "accountType" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationStatus" TEXT NOT NULL DEFAULT 'VERIFIED',
  ADD COLUMN IF NOT EXISTS "verifiedById" UUID,
  ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "createdById" UUID,
  ADD COLUMN IF NOT EXISTS "updatedById" UUID,
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

ALTER TABLE "payment_requests"
  ADD COLUMN IF NOT EXISTS "vendorBankAccountId" UUID,
  ADD COLUMN IF NOT EXISTS "payeeSnapshot" JSONB;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "payeeSnapshot" JSONB;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "payeeSnapshot" JSONB;

-- A vendor must not have two primaries before the index below: keep the one used longest.
UPDATE "vendor_bank_accounts" a SET "isPrimary" = false
WHERE a."isPrimary" AND EXISTS (
  SELECT 1 FROM "vendor_bank_accounts" b
  WHERE b."vendorId" = a."vendorId" AND b."isPrimary"
    AND (b."createdAt", b."id") < (a."createdAt", a."id")
);

-- Duplicates are now judged among accounts that are not removed.
DROP INDEX IF EXISTS "vendor_bank_accounts_vendorId_accountNumber_ifscCode_key";
DROP INDEX IF EXISTS "vendor_bank_accounts_vendorId_idx";

CREATE INDEX IF NOT EXISTS "vendor_bank_accounts_vendorId_deletedAt_idx" ON "vendor_bank_accounts"("vendorId", "deletedAt");
CREATE INDEX IF NOT EXISTS "vendor_bank_accounts_vendorId_accountNumber_ifscCode_idx" ON "vendor_bank_accounts"("vendorId", "accountNumber", "ifscCode");
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_bank_accounts_active_account_key" ON "vendor_bank_accounts"("vendorId", "accountNumber", "ifscCode") WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_bank_accounts_one_primary_key" ON "vendor_bank_accounts"("vendorId") WHERE "isPrimary" AND "deletedAt" IS NULL;

CREATE INDEX IF NOT EXISTS "payment_requests_vendorBankAccountId_idx" ON "payment_requests"("vendorBankAccountId");

DO $$ BEGIN
  ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_vendorBankAccountId_fkey"
    FOREIGN KEY ("vendorBankAccountId") REFERENCES "vendor_bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

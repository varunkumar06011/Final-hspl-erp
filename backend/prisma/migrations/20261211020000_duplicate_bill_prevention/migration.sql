-- DropIndex
DROP INDEX "vendor_invoices_vendorId_invoiceNumber_key";

-- CreateTable
CREATE TABLE "bill_identities" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceId" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "vendorId" UUID,
    "vendorName" TEXT,
    "gstin" TEXT,
    "nameKey" TEXT,
    "billNumber" TEXT,
    "numberKey" TEXT,
    "looseKey" TEXT,
    "financialYear" TEXT NOT NULL,
    "billDate" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "poId" UUID,
    "fileHashes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "textHashes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "identityKey" TEXT,
    "status" TEXT NOT NULL DEFAULT 'CLEAR',
    "matchIdentityId" UUID,
    "reason" TEXT,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "justification" TEXT,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bill_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "duplicate_attempts" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "module" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "vendorName" TEXT,
    "billReference" TEXT,
    "amount" DECIMAL(15,2),
    "matchReference" TEXT,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "duplicate_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "statusCode" INTEGER,
    "response" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bill_identities_projectId_numberKey_idx" ON "bill_identities"("projectId", "numberKey");

-- CreateIndex
CREATE INDEX "bill_identities_projectId_looseKey_idx" ON "bill_identities"("projectId", "looseKey");

-- CreateIndex
CREATE INDEX "bill_identities_projectId_vendorId_amount_idx" ON "bill_identities"("projectId", "vendorId", "amount");

-- CreateIndex
CREATE INDEX "bill_identities_projectId_nameKey_amount_idx" ON "bill_identities"("projectId", "nameKey", "amount");

-- CreateIndex
CREATE INDEX "bill_identities_projectId_status_idx" ON "bill_identities"("projectId", "status");

-- CreateIndex
CREATE INDEX "bill_identities_fileHashes_idx" ON "bill_identities" USING GIN ("fileHashes");

-- CreateIndex
CREATE INDEX "bill_identities_textHashes_idx" ON "bill_identities" USING GIN ("textHashes");

-- CreateIndex
CREATE UNIQUE INDEX "bill_identities_sourceType_sourceId_key" ON "bill_identities"("sourceType", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "bill_identities_projectId_identityKey_key" ON "bill_identities"("projectId", "identityKey");

-- CreateIndex
CREATE INDEX "duplicate_attempts_projectId_createdAt_idx" ON "duplicate_attempts"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "duplicate_attempts_projectId_userId_createdAt_idx" ON "duplicate_attempts"("projectId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "idempotency_keys_createdAt_idx" ON "idempotency_keys"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_keys_userId_key_key" ON "idempotency_keys"("userId", "key");

-- CreateIndex
CREATE INDEX "vendor_invoices_vendorId_invoiceNumber_idx" ON "vendor_invoices"("vendorId", "invoiceNumber");


-- One posted purchase voucher per invoice. Skipped (with a notice) if older data already has two;
-- the application refuses new ones either way.
DO $$
BEGIN
  CREATE UNIQUE INDEX "journal_vouchers_one_purchase_per_invoice"
    ON "journal_vouchers" ("sourceInvoiceId")
    WHERE "sourceInvoiceId" IS NOT NULL AND "voucherType" = 'PURCHASE' AND "status" = 'POSTED' AND "deletedAt" IS NULL;
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'Existing invoices have two purchase vouchers; the unique index was not created';
END $$;

-- One payment against several payable vouchers. Additive: no existing table or row changes.
CREATE TABLE "payment_allocations" (
    "id" UUID NOT NULL,
    "paymentRequestId" UUID NOT NULL,
    "journalVoucherId" UUID NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "invoiceId" UUID,
    "poId" UUID,
    "budgetHeadId" UUID,
    "budgetPosted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_allocations_amount_positive" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "payment_allocations_paymentRequestId_journalVoucherId_key" ON "payment_allocations"("paymentRequestId", "journalVoucherId");
CREATE INDEX "payment_allocations_journalVoucherId_idx" ON "payment_allocations"("journalVoucherId");
CREATE INDEX "payment_allocations_invoiceId_idx" ON "payment_allocations"("invoiceId");
CREATE INDEX "payment_allocations_poId_idx" ON "payment_allocations"("poId");

ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId") REFERENCES "payment_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_journalVoucherId_fkey" FOREIGN KEY ("journalVoucherId") REFERENCES "journal_vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Additive only: two new tables, nothing existing is altered.
CREATE TABLE "payment_payouts" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "paymentRequestId" UUID NOT NULL,
    "stage" TEXT NOT NULL,
    "plan" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "initiatedBy" UUID NOT NULL,
    "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "authorizedBy" UUID,
    "authorizedAt" TIMESTAMP(3),
    "bankReference" TEXT,
    "returnReason" TEXT,
    "verifiedBy" UUID,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_payouts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payment_payout_events" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "paymentRequestId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "actorId" UUID NOT NULL,
    "bankReference" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_payout_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payment_payouts_paymentRequestId_key" ON "payment_payouts"("paymentRequestId");
CREATE INDEX "payment_payouts_projectId_stage_idx" ON "payment_payouts"("projectId", "stage");
CREATE INDEX "payment_payout_events_paymentRequestId_createdAt_idx" ON "payment_payout_events"("paymentRequestId", "createdAt");

ALTER TABLE "payment_payouts" ADD CONSTRAINT "payment_payouts_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId") REFERENCES "payment_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_payout_events" ADD CONSTRAINT "payment_payout_events_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId") REFERENCES "payment_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

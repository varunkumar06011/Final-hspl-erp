-- CreateTable
CREATE TABLE "site_plan_vendor_quotes" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "officeItemId" UUID NOT NULL,
    "vendorName" TEXT NOT NULL,
    "phone" TEXT,
    "contactPerson" TEXT,
    "email" TEXT,
    "price" DECIMAL(14,2),
    "leadWeeks" INTEGER,
    "notes" TEXT,
    "finalized" BOOLEAN NOT NULL DEFAULT false,
    "finalizedBy" UUID,
    "finalizedAt" TIMESTAMP(3),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_vendor_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_plan_vendor_quotes_projectId_officeItemId_idx" ON "site_plan_vendor_quotes"("projectId", "officeItemId");


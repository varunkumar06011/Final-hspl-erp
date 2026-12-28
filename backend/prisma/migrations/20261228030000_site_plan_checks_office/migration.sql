-- CreateTable
CREATE TABLE "site_plan_checks" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "floor" TEXT,
    "title" TEXT NOT NULL,
    "gateKey" TEXT,
    "ownerUsername" TEXT,
    "siteBy" UUID,
    "siteAt" TIMESTAMP(3),
    "mepBy" UUID,
    "mepAt" TIMESTAMP(3),
    "vendorName" TEXT,
    "vendorBy" UUID,
    "vendorAt" TIMESTAMP(3),
    "doneBy" UUID,
    "doneAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_plan_office_items" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "note" TEXT,
    "updatedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_office_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_plan_checks_projectId_gateKey_idx" ON "site_plan_checks"("projectId", "gateKey");

-- CreateIndex
CREATE UNIQUE INDEX "site_plan_checks_projectId_key_key" ON "site_plan_checks"("projectId", "key");

-- CreateIndex
CREATE INDEX "site_plan_office_items_projectId_kind_idx" ON "site_plan_office_items"("projectId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "site_plan_office_items_projectId_kind_code_key" ON "site_plan_office_items"("projectId", "kind", "code");


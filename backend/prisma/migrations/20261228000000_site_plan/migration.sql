-- CreateTable
CREATE TABLE "site_plans" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "openingDate" TEXT NOT NULL,
    "siteStartDate" TEXT,
    "dataDate" TEXT NOT NULL,
    "workDays" INTEGER[],
    "holidays" TEXT[],
    "rainDays" INTEGER NOT NULL DEFAULT 0,
    "conditions" JSONB NOT NULL DEFAULT '{}',
    "config" JSONB NOT NULL DEFAULT '{}',
    "trackingStartDate" TEXT,
    "trackingStartedBy" UUID,
    "trackingStartedAt" TIMESTAMP(3),
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "importedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_plan_activities" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "department" TEXT,
    "category" TEXT,
    "categoryCode" TEXT,
    "position" INTEGER,
    "floor" TEXT,
    "area" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'work',
    "isRecord" BOOLEAN NOT NULL DEFAULT false,
    "durationDays" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "confirmOnSite" BOOLEAN NOT NULL DEFAULT false,
    "owner" TEXT,
    "isEstimate" BOOLEAN NOT NULL DEFAULT false,
    "priority" TEXT,
    "snet" TEXT,
    "feedsOpening" BOOLEAN NOT NULL DEFAULT true,
    "conditionKey" TEXT,
    "isOpening" BOOLEAN NOT NULL DEFAULT false,
    "block" TEXT,
    "note" TEXT,
    "remainingDays" INTEGER,
    "percent" INTEGER,
    "actualStart" TEXT,
    "actualFinish" TEXT,
    "plannedStart" TEXT,
    "plannedFinish" TEXT,
    "forecastStart" TEXT,
    "forecastFinish" TEXT,
    "latestStart" TEXT,
    "latestFinish" TEXT,
    "floatDays" INTEGER,
    "critical" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_plan_links" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "predKey" TEXT NOT NULL,
    "succKey" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'FS',
    "lag" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "site_plan_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_plan_events" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "activityKey" TEXT,
    "action" TEXT NOT NULL,
    "fromData" JSONB,
    "toData" JSONB,
    "originalText" TEXT,
    "reason" TEXT,
    "reportId" UUID,
    "byUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "site_plan_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "site_plans_projectId_key" ON "site_plans"("projectId");

-- CreateIndex
CREATE INDEX "site_plan_activities_projectId_status_idx" ON "site_plan_activities"("projectId", "status");

-- CreateIndex
CREATE INDEX "site_plan_activities_projectId_floor_idx" ON "site_plan_activities"("projectId", "floor");

-- CreateIndex
CREATE UNIQUE INDEX "site_plan_activities_projectId_key_key" ON "site_plan_activities"("projectId", "key");

-- CreateIndex
CREATE INDEX "site_plan_links_projectId_succKey_idx" ON "site_plan_links"("projectId", "succKey");

-- CreateIndex
CREATE INDEX "site_plan_links_projectId_predKey_idx" ON "site_plan_links"("projectId", "predKey");

-- CreateIndex
CREATE UNIQUE INDEX "site_plan_links_projectId_predKey_succKey_type_key" ON "site_plan_links"("projectId", "predKey", "succKey", "type");

-- CreateIndex
CREATE INDEX "site_plan_events_projectId_activityKey_createdAt_idx" ON "site_plan_events"("projectId", "activityKey", "createdAt");

-- CreateIndex
CREATE INDEX "site_plan_events_projectId_createdAt_idx" ON "site_plan_events"("projectId", "createdAt");


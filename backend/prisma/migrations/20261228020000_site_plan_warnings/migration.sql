-- CreateTable
CREATE TABLE "site_plan_warnings" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "activityKey" TEXT,
    "audience" TEXT NOT NULL DEFAULT 'SITE',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "message" TEXT NOT NULL,
    "reason" TEXT,
    "pushedRed" BOOLEAN NOT NULL DEFAULT false,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "closeNote" TEXT,

    CONSTRAINT "site_plan_warnings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_plan_warnings_projectId_status_idx" ON "site_plan_warnings"("projectId", "status");

-- CreateIndex
CREATE INDEX "site_plan_warnings_projectId_activityKey_idx" ON "site_plan_warnings"("projectId", "activityKey");

-- CreateIndex
CREATE UNIQUE INDEX "site_plan_warnings_projectId_dedupeKey_key" ON "site_plan_warnings"("projectId", "dedupeKey");


-- CreateTable
CREATE TABLE "site_plan_photo_reports" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reportDate" TEXT NOT NULL,
    "floor" TEXT NOT NULL,
    "area" TEXT,
    "workType" TEXT NOT NULL,
    "note" TEXT,
    "photoCount" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'CHECKING',
    "reviewReason" TEXT,
    "reading" JSONB,
    "percent" INTEGER,
    "suggestedKey" TEXT,
    "suggestedAction" TEXT,
    "needsSignoff" BOOLEAN NOT NULL DEFAULT false,
    "candidates" JSONB,
    "reportId" UUID,
    "lineId" UUID,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_photo_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_plan_photo_reports_projectId_status_idx" ON "site_plan_photo_reports"("projectId", "status");

-- CreateIndex
CREATE INDEX "site_plan_photo_reports_projectId_reportDate_idx" ON "site_plan_photo_reports"("projectId", "reportDate");

-- CreateIndex
CREATE INDEX "site_plan_photo_reports_projectId_userId_createdAt_idx" ON "site_plan_photo_reports"("projectId", "userId", "createdAt");

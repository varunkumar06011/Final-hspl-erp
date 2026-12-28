-- AlterTable
ALTER TABLE "work_tasks" ADD COLUMN     "planActivityId" UUID;

-- CreateTable
CREATE TABLE "site_plan_reports" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reportDate" TEXT NOT NULL,
    "rawText" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'TEXT',
    "ai" TEXT NOT NULL DEFAULT 'OK',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "site_plan_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_plan_report_lines" (
    "id" UUID NOT NULL,
    "reportId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "phrase" TEXT NOT NULL,
    "activityKey" TEXT,
    "action" TEXT,
    "percent" INTEGER,
    "reason" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'UNMATCHED',
    "state" TEXT NOT NULL DEFAULT 'OTHER',
    "askKind" TEXT,
    "choices" JSONB,
    "waiting" JSONB,
    "note" TEXT,
    "warnReason" TEXT,
    "daysLeft" INTEGER,
    "before" JSONB,
    "after" JSONB,
    "workTaskId" UUID,
    "appliedBy" UUID,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_plan_report_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_plan_reports_projectId_reportDate_idx" ON "site_plan_reports"("projectId", "reportDate");

-- CreateIndex
CREATE INDEX "site_plan_reports_projectId_userId_createdAt_idx" ON "site_plan_reports"("projectId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "site_plan_report_lines_reportId_idx" ON "site_plan_report_lines"("reportId");

-- CreateIndex
CREATE INDEX "site_plan_report_lines_projectId_state_idx" ON "site_plan_report_lines"("projectId", "state");

-- CreateIndex
CREATE INDEX "site_plan_report_lines_projectId_activityKey_idx" ON "site_plan_report_lines"("projectId", "activityKey");

-- CreateIndex
CREATE INDEX "work_tasks_projectId_planActivityId_scheduledDate_idx" ON "work_tasks"("projectId", "planActivityId", "scheduledDate");

-- AddForeignKey
ALTER TABLE "site_plan_report_lines" ADD CONSTRAINT "site_plan_report_lines_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "site_plan_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;


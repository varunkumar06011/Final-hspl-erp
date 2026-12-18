-- Edit access requests (additive): a Supervisor asks an admin to edit a head-approved request / PO.
CREATE TABLE IF NOT EXISTS "edit_access_requests" (
  "id" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" UUID NOT NULL,
  "entityNumber" TEXT NOT NULL,
  "requestedById" UUID NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "decidedById" UUID,
  "decidedAt" TIMESTAMP(3),
  "decisionNote" TEXT,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "edit_access_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "edit_access_requests_projectId_status_idx" ON "edit_access_requests"("projectId", "status");
CREATE INDEX IF NOT EXISTS "edit_access_requests_entityType_entityId_status_idx" ON "edit_access_requests"("entityType", "entityId", "status");
CREATE INDEX IF NOT EXISTS "edit_access_requests_requestedById_status_idx" ON "edit_access_requests"("requestedById", "status");

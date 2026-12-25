-- Manual reminders for pending requests. Additive only: one new table and its indexes.
CREATE TABLE IF NOT EXISTS "pending_reminders" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "entityNumber" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "senderId" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "pendingSince" TIMESTAMP(3),
    "deliveredLive" BOOLEAN NOT NULL DEFAULT false,
    "pushSent" BOOLEAN NOT NULL DEFAULT false,
    "acknowledgedAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pending_reminders_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "pending_reminders_projectId_entityType_entityId_createdAt_idx" ON "pending_reminders"("projectId", "entityType", "entityId", "createdAt");
CREATE INDEX IF NOT EXISTS "pending_reminders_recipientId_acknowledgedAt_dismissedAt_idx" ON "pending_reminders"("recipientId", "acknowledgedAt", "dismissedAt");
CREATE INDEX IF NOT EXISTS "pending_reminders_entityType_entityId_recipientId_createdAt_idx" ON "pending_reminders"("entityType", "entityId", "recipientId", "createdAt");

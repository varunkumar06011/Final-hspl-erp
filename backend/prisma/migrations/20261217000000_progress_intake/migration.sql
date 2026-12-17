-- Photos that arrive on their own (WhatsApp Cloud API, bridge, chat export): per-project settings and a log of every decision.
CREATE TABLE "progress_intake_settings" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "uploaderUserId" UUID NOT NULL,
    "bridgeTokenHash" TEXT,
    "cloudPhoneNumberId" TEXT,
    "cloudGroupId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "progress_intake_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "progress_intake_settings_projectId_key" ON "progress_intake_settings"("projectId");
CREATE UNIQUE INDEX "progress_intake_settings_bridgeTokenHash_key" ON "progress_intake_settings"("bridgeTokenHash");
CREATE UNIQUE INDEX "progress_intake_settings_cloudPhoneNumberId_key" ON "progress_intake_settings"("cloudPhoneNumberId");
ALTER TABLE "progress_intake_settings" ADD CONSTRAINT "progress_intake_settings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "progress_intake" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT,
    "sender" TEXT,
    "caption" TEXT,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sha256" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "bytes" INTEGER,
    "verdict" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "imageUrl" TEXT,
    "progressPhotoId" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "progress_intake_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "progress_intake_projectId_sha256_key" ON "progress_intake"("projectId", "sha256");
CREATE UNIQUE INDEX "progress_intake_projectId_source_externalId_key" ON "progress_intake"("projectId", "source", "externalId");
CREATE INDEX "progress_intake_projectId_verdict_createdAt_idx" ON "progress_intake"("projectId", "verdict", "createdAt");
ALTER TABLE "progress_intake" ADD CONSTRAINT "progress_intake_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

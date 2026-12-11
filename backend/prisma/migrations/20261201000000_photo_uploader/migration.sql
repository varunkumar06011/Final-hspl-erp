-- Photo Uploader role: authorised projects per account + the portal's upload ledger. Additive only.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "photoProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE IF NOT EXISTS "photo_uploads" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "uploadedBy" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "target" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" UUID NOT NULL,
    "attachmentId" UUID,
    "sitePhotoId" UUID,
    "targetLabel" TEXT NOT NULL,
    "title" TEXT,
    "description" TEXT,
    "category" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UPLOADED',
    "filePath" TEXT NOT NULL,
    "thumbPath" TEXT,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "contentHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "photo_uploads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "photo_uploads_uploadedBy_clientId_key" ON "photo_uploads"("uploadedBy", "clientId");
CREATE INDEX IF NOT EXISTS "photo_uploads_projectId_uploadedBy_createdAt_idx" ON "photo_uploads"("projectId", "uploadedBy", "createdAt");
CREATE INDEX IF NOT EXISTS "photo_uploads_projectId_entityType_entityId_contentHash_idx" ON "photo_uploads"("projectId", "entityType", "entityId", "contentHash");

DO $$ BEGIN
  ALTER TABLE "photo_uploads" ADD CONSTRAINT "photo_uploads_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "photo_uploads" ADD CONSTRAINT "photo_uploads_uploadedBy_fkey" FOREIGN KEY ("uploadedBy") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

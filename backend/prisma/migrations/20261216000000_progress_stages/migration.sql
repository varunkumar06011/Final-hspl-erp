-- Construction Progress by building stage (additive only).
CREATE TABLE "progress_stages" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "progress_stages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "progress_items" (
    "id" UUID NOT NULL,
    "stageId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "statusBy" UUID,
    "statusAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "progress_items_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "progress_photos" ADD COLUMN "stageId" UUID, ADD COLUMN "itemId" UUID, ADD COLUMN "fileSource" TEXT;

CREATE UNIQUE INDEX "progress_stages_projectId_name_key" ON "progress_stages"("projectId", "name");
CREATE INDEX "progress_stages_projectId_sortOrder_idx" ON "progress_stages"("projectId", "sortOrder");
CREATE UNIQUE INDEX "progress_items_stageId_name_key" ON "progress_items"("stageId", "name");
CREATE INDEX "progress_items_stageId_sortOrder_idx" ON "progress_items"("stageId", "sortOrder");
CREATE INDEX "progress_photos_projectId_stageId_idx" ON "progress_photos"("projectId", "stageId");
CREATE INDEX "progress_photos_itemId_idx" ON "progress_photos"("itemId");

ALTER TABLE "progress_stages" ADD CONSTRAINT "progress_stages_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "progress_items" ADD CONSTRAINT "progress_items_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "progress_stages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "progress_photos" ADD CONSTRAINT "progress_photos_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "progress_stages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "progress_photos" ADD CONSTRAINT "progress_photos_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "progress_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

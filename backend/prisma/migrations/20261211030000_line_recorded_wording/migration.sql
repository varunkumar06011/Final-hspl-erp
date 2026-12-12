-- Finalized documents keep the material wording they were approved with when an item is renamed.
ALTER TABLE "quotation_items" ADD COLUMN IF NOT EXISTS "recordedName" TEXT, ADD COLUMN IF NOT EXISTS "recordedSpecification" TEXT;
ALTER TABLE "po_items" ADD COLUMN IF NOT EXISTS "recordedName" TEXT, ADD COLUMN IF NOT EXISTS "recordedSpecification" TEXT;
ALTER TABLE "goods_receipt_items" ADD COLUMN IF NOT EXISTS "recordedName" TEXT, ADD COLUMN IF NOT EXISTS "recordedSpecification" TEXT;

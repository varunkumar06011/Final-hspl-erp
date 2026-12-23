-- Performance indexes (additive, idempotent; no data is read or changed).
-- The PO list loads each PO's regenerated / balance POs (parentPoId), quotation and request screens load
-- each quotation's POs (quotationId), and gate passes load their receipts (gatePassId). Without an index
-- PostgreSQL reads the whole table once per row on the page.

CREATE INDEX IF NOT EXISTS "purchase_orders_parentPoId_idx" ON "purchase_orders"("parentPoId");
CREATE INDEX IF NOT EXISTS "purchase_orders_quotationId_idx" ON "purchase_orders"("quotationId");
CREATE INDEX IF NOT EXISTS "goods_receipts_gatePassId_idx" ON "goods_receipts"("gatePassId");

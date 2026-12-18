-- Performance indexes (additive, idempotent). Every statement is IF NOT EXISTS, so re-running is safe.
-- Foreign keys of child/line tables (loaded via include / IN lists) and (projectId, createdAt) for the
-- default newest-first list sort. No data is read or changed.

CREATE INDEX IF NOT EXISTS "po_items_poId_idx" ON "po_items"("poId");
CREATE INDEX IF NOT EXISTS "quotation_items_quotationId_idx" ON "quotation_items"("quotationId");
CREATE INDEX IF NOT EXISTS "gate_pass_items_gatePassId_idx" ON "gate_pass_items"("gatePassId");
CREATE INDEX IF NOT EXISTS "goods_receipt_items_goodsReceiptId_idx" ON "goods_receipt_items"("goodsReceiptId");
CREATE INDEX IF NOT EXISTS "goods_receipt_items_poItemId_idx" ON "goods_receipt_items"("poItemId");
CREATE INDEX IF NOT EXISTS "stock_entry_items_stockEntryId_idx" ON "stock_entry_items"("stockEntryId");
CREATE INDEX IF NOT EXISTS "approval_steps_workflowId_idx" ON "approval_steps"("workflowId");
CREATE INDEX IF NOT EXISTS "approval_steps_approverUserId_status_idx" ON "approval_steps"("approverUserId", "status");
CREATE INDEX IF NOT EXISTS "approval_workflows_projectId_status_idx" ON "approval_workflows"("projectId", "status");
CREATE INDEX IF NOT EXISTS "contract_milestones_contractId_idx" ON "contract_milestones"("contractId");
CREATE INDEX IF NOT EXISTS "vendor_materials_vendorId_idx" ON "vendor_materials"("vendorId");
CREATE INDEX IF NOT EXISTS "purchase_orders_vendorId_idx" ON "purchase_orders"("vendorId");
CREATE INDEX IF NOT EXISTS "purchase_orders_budgetHeadId_idx" ON "purchase_orders"("budgetHeadId");
CREATE INDEX IF NOT EXISTS "purchase_orders_projectId_createdAt_idx" ON "purchase_orders"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "quotations_vendorId_idx" ON "quotations"("vendorId");
CREATE INDEX IF NOT EXISTS "quotations_projectId_createdAt_idx" ON "quotations"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "material_purchase_requests_projectId_createdAt_idx" ON "material_purchase_requests"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "vendor_invoices_poId_idx" ON "vendor_invoices"("poId");
CREATE INDEX IF NOT EXISTS "vendor_invoices_projectId_createdAt_idx" ON "vendor_invoices"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "payment_requests_poId_idx" ON "payment_requests"("poId");
CREATE INDEX IF NOT EXISTS "payment_requests_invoiceId_idx" ON "payment_requests"("invoiceId");
CREATE INDEX IF NOT EXISTS "payment_requests_vendorId_idx" ON "payment_requests"("vendorId");
CREATE INDEX IF NOT EXISTS "payment_requests_projectId_createdAt_idx" ON "payment_requests"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "payments_paymentRequestId_idx" ON "payments"("paymentRequestId");
CREATE INDEX IF NOT EXISTS "payments_journalVoucherId_idx" ON "payments"("journalVoucherId");
CREATE INDEX IF NOT EXISTS "goods_receipts_poId_idx" ON "goods_receipts"("poId");
CREATE INDEX IF NOT EXISTS "goods_receipts_projectId_createdAt_idx" ON "goods_receipts"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "gate_passes_poId_idx" ON "gate_passes"("poId");
CREATE INDEX IF NOT EXISTS "gate_passes_invoiceId_idx" ON "gate_passes"("invoiceId");
CREATE INDEX IF NOT EXISTS "gate_passes_projectId_createdAt_idx" ON "gate_passes"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "journal_entries_accountId_idx" ON "journal_entries"("accountId");
CREATE INDEX IF NOT EXISTS "inventory_transactions_goodsReceiptId_idx" ON "inventory_transactions"("goodsReceiptId");
CREATE INDEX IF NOT EXISTS "audit_logs_projectId_timestamp_idx" ON "audit_logs"("projectId", "timestamp");
CREATE INDEX IF NOT EXISTS "app_notifications_userId_isRead_createdAt_idx" ON "app_notifications"("userId", "isRead", "createdAt");

-- Redundant now: each is a left prefix of an index that already exists or is created above.
DROP INDEX IF EXISTS "audit_logs_projectId_idx";
DROP INDEX IF EXISTS "budget_heads_projectId_idx";
DROP INDEX IF EXISTS "journal_vouchers_projectId_idx";
DROP INDEX IF EXISTS "app_notifications_userId_isRead_idx";

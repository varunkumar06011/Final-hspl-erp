-- Default budget head on a ledger (additive, nullable).
ALTER TABLE "ledgers" ADD COLUMN IF NOT EXISTS "budgetHeadId" UUID;
CREATE INDEX IF NOT EXISTS "ledgers_budgetHeadId_idx" ON "ledgers"("budgetHeadId");
DO $$ BEGIN
  ALTER TABLE "ledgers" ADD CONSTRAINT "ledgers_budgetHeadId_fkey"
    FOREIGN KEY ("budgetHeadId") REFERENCES "budget_heads"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

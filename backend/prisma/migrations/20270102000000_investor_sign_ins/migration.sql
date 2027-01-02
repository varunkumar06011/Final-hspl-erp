-- Investor logins (additive): one row per sign-in, plus one per extra sign-in a super admin allows.
CREATE TABLE IF NOT EXISTS "investor_sign_ins" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "day" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'SIGN_IN',
  "device" TEXT,
  "grantedById" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  CONSTRAINT "investor_sign_ins_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "investor_sign_ins_userId_day_idx" ON "investor_sign_ins"("userId", "day");
CREATE INDEX IF NOT EXISTS "investor_sign_ins_userId_createdAt_idx" ON "investor_sign_ins"("userId", "createdAt");

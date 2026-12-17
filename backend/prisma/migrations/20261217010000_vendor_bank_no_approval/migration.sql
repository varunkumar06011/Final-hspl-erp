-- Vendor bank accounts no longer wait for approval: everything counts as verified.
UPDATE "vendor_bank_accounts"
SET "verificationStatus" = 'VERIFIED'
WHERE "verificationStatus" <> 'VERIFIED';

-- Vendors whose primary account had been hidden while pending get their mirror columns back.
UPDATE "vendors" v
SET "bankName" = a."bankName",
    "accountHolderName" = a."accountHolderName",
    "bankAccountNumber" = a."accountNumber",
    "ifscCode" = a."ifscCode"
FROM "vendor_bank_accounts" a
WHERE a."vendorId" = v."id" AND a."isPrimary" = true AND a."deletedAt" IS NULL
  AND v."bankAccountNumber" IS NULL;

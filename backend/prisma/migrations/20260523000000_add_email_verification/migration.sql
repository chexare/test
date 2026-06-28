-- Add email verification fields to User
ALTER TABLE "User" ADD COLUMN "emailVerified"     BOOLEAN  NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "verifyToken"       TEXT;
ALTER TABLE "User" ADD COLUMN "verifyTokenExpiry" DATETIME;
ALTER TABLE "User" ADD COLUMN "resetToken"        TEXT;
ALTER TABLE "User" ADD COLUMN "resetTokenExpiry"  DATETIME;

-- Mark all existing users (created by admins) as already verified
-- so the new requirement doesn't lock out current accounts
UPDATE "User" SET "emailVerified" = 1;

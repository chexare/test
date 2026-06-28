-- AlterTable: add allowedDomains to Account (null = any domain allowed)
ALTER TABLE "Account" ADD COLUMN "allowedDomains" TEXT;

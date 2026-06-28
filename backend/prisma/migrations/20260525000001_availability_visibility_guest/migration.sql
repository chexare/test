-- Add visibility and guest-checkout fields to Availability
ALTER TABLE "Availability" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT 1;
ALTER TABLE "Availability" ADD COLUMN "guestName" TEXT;
ALTER TABLE "Availability" ADD COLUMN "guestEmail" TEXT;
ALTER TABLE "Availability" ADD COLUMN "guestToken" TEXT;

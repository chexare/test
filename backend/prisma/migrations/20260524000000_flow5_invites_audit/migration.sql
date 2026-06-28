-- Flow 5: Facility enhancements
ALTER TABLE "Facility" ADD COLUMN "phone" TEXT;
ALTER TABLE "Facility" ADD COLUMN "email" TEXT;
ALTER TABLE "Facility" ADD COLUMN "rules" TEXT;
ALTER TABLE "Facility" ADD COLUMN "refundWindowHours" INTEGER NOT NULL DEFAULT 24;

-- Flow 5: Space enhancements
ALTER TABLE "Court" ADD COLUMN "occupancyLimit" INTEGER;
ALTER TABLE "Court" ADD COLUMN "rules" TEXT;

-- Flow 8/10.1: Account enhancements
ALTER TABLE "Account" ADD COLUMN "stripeVerifiedOverride" BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE "Account" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT 1;
ALTER TABLE "Account" ADD COLUMN "notificationEmail" TEXT;

-- Flow 7.1: Account invites
CREATE TABLE "AccountInvite" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "accountId" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "permFacility" BOOLEAN NOT NULL DEFAULT 0,
    "permBlueprints" BOOLEAN NOT NULL DEFAULT 1,
    "permSpaces" BOOLEAN NOT NULL DEFAULT 1,
    "permAvailability" BOOLEAN NOT NULL DEFAULT 1,
    "token" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AccountInvite_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountInvite_token_key" ON "AccountInvite"("token");

-- Flow 10.3: Audit log
CREATE TABLE "AuditLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorId" INTEGER,
    "actorEmail" TEXT,
    "effectiveActorId" INTEGER,
    "effectiveActorEmail" TEXT,
    "accountId" INTEGER,
    "facilityId" INTEGER,
    "action" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "targetId" TEXT,
    "targetType" TEXT,
    "metadata" TEXT,
    "ipAddress" TEXT
);
CREATE INDEX "AuditLog_actorId_idx" ON "AuditLog"("actorId");
CREATE INDEX "AuditLog_accountId_idx" ON "AuditLog"("accountId");
CREATE INDEX "AuditLog_action_idx" ON "AuditLog"("action");
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

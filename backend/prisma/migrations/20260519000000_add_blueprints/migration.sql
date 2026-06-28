-- Migration: Add Blueprint + SpacePurpose, move courts from facilityId to blueprintId,
-- auto-create "Default Layout" blueprint per existing facility (migrating blueprintUrl).

PRAGMA foreign_keys = OFF;

-- ── SpacePurpose ──────────────────────────────────────────────────────────────
CREATE TABLE "SpacePurpose" (
    "id"   INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT    NOT NULL,
    CONSTRAINT "SpacePurpose_name_key" UNIQUE ("name")
);

-- ── Blueprint ─────────────────────────────────────────────────────────────────
CREATE TABLE "Blueprint" (
    "id"         INTEGER  NOT NULL PRIMARY KEY AUTOINCREMENT,
    "facilityId" INTEGER  NOT NULL,
    "name"       TEXT     NOT NULL DEFAULT 'Default Layout',
    "imageUrl"   TEXT,
    "createdAt"  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Blueprint_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Create one "Default Layout" blueprint per existing facility, migrating blueprintUrl -> imageUrl
INSERT INTO "Blueprint" ("facilityId", "name", "imageUrl")
SELECT "id", 'Default Layout', "blueprintUrl"
FROM "Facility";

-- ── Court (recreate with blueprintId + purpose) ───────────────────────────────
CREATE TABLE "Court_new" (
    "id"           INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name"         TEXT    NOT NULL,
    "blueprintId"  INTEGER NOT NULL,
    "purpose"      TEXT,
    "mapping"      TEXT,
    "defaultPrice" REAL,
    CONSTRAINT "Court_name_blueprintId_key" UNIQUE ("name", "blueprintId"),
    CONSTRAINT "Court_blueprintId_fkey" FOREIGN KEY ("blueprintId") REFERENCES "Blueprint" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Copy courts, resolving facilityId -> blueprintId via the Default Layout blueprint
INSERT INTO "Court_new" ("id", "name", "blueprintId", "purpose", "mapping", "defaultPrice")
SELECT c."id", c."name", b."id", NULL, c."mapping", c."defaultPrice"
FROM "Court" c
JOIN "Blueprint" b ON b."facilityId" = c."facilityId" AND b."name" = 'Default Layout';

DROP TABLE "Court";
ALTER TABLE "Court_new" RENAME TO "Court";

-- ── Facility (recreate without blueprintUrl) ──────────────────────────────────
CREATE TABLE "Facility_new" (
    "id"        INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name"      TEXT    NOT NULL,
    "address"   TEXT,
    "accountId" INTEGER NOT NULL,
    CONSTRAINT "Facility_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

INSERT INTO "Facility_new" ("id", "name", "address", "accountId")
SELECT "id", "name", "address", "accountId"
FROM "Facility";

DROP TABLE "Facility";
ALTER TABLE "Facility_new" RENAME TO "Facility";

PRAGMA foreign_keys = ON;

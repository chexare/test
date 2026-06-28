-- Multi-tenant + Blueprint migration
-- Adds Account, Facility; migrates Court and User to new schema

PRAGMA foreign_keys=OFF;

-- ────────────────────────────────────────────────
-- 1. Account (tenant)
-- ────────────────────────────────────────────────
CREATE TABLE "Account" (
    "id"        INTEGER  NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name"      TEXT     NOT NULL,
    "slug"      TEXT     NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "Account_name_key" ON "Account"("name");
CREATE UNIQUE INDEX "Account_slug_key" ON "Account"("slug");

-- Default account for all existing data
INSERT INTO "Account" ("id","name","slug") VALUES (1,'Default Account','default');

-- ────────────────────────────────────────────────
-- 2. Facility (venue)
-- ────────────────────────────────────────────────
CREATE TABLE "Facility" (
    "id"           INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name"         TEXT    NOT NULL,
    "address"      TEXT,
    "blueprintUrl" TEXT,
    "accountId"    INTEGER NOT NULL,
    CONSTRAINT "Facility_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Default facility
INSERT INTO "Facility" ("id","name","accountId") VALUES (1,'Main Venue',1);

-- ────────────────────────────────────────────────
-- 3. Recreate Court with facilityId + mapping
-- ────────────────────────────────────────────────
CREATE TABLE "Court_new" (
    "id"         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name"       TEXT    NOT NULL,
    "facilityId" INTEGER NOT NULL DEFAULT 1,
    "mapping"    TEXT,
    CONSTRAINT "Court_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "Court_new" ("id","name","facilityId")
    SELECT "id","name",1 FROM "Court";
DROP TABLE "Court";
ALTER TABLE "Court_new" RENAME TO "Court";
CREATE UNIQUE INDEX "Court_name_facilityId_key" ON "Court"("name","facilityId");

-- ────────────────────────────────────────────────
-- 4. Recreate User with accountId + expanded roles
-- ────────────────────────────────────────────────
CREATE TABLE "User_new" (
    "id"        INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "email"     TEXT    NOT NULL,
    "password"  TEXT    NOT NULL,
    "name"      TEXT,
    "role"      TEXT    NOT NULL DEFAULT 'USER',
    "accountId" INTEGER,
    CONSTRAINT "User_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "User_new" ("id","email","password","name","role","accountId")
    SELECT
        "id","email","password","name",
        CASE
            WHEN "role" = 'ADMIN' THEN 'ACCOUNT_ADMIN'
            WHEN "role" = 'COACH' THEN 'COACH'
            ELSE 'USER'
        END,
        1
    FROM "User";
-- First user (id=1) becomes super admin with no account
UPDATE "User_new" SET "role" = 'SUPER_ADMIN', "accountId" = NULL WHERE "id" = 1;
DROP TABLE "User";
ALTER TABLE "User_new" RENAME TO "User";
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

PRAGMA foreign_keys=ON;

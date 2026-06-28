-- Add permission columns to UserAccount and change role default from USER to MEMBER
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_UserAccount" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "accountId" INTEGER NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "permFacility" BOOLEAN NOT NULL DEFAULT false,
    "permBlueprints" BOOLEAN NOT NULL DEFAULT true,
    "permSpaces" BOOLEAN NOT NULL DEFAULT true,
    "permAvailability" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "UserAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "UserAccount_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Migrate existing rows; treat any prior ADMIN/ACCOUNT_ADMIN roles as ACCOUNT_ADMIN, rest as MEMBER
INSERT INTO "new_UserAccount" ("accountId", "id", "permAvailability", "permBlueprints", "permFacility", "permSpaces", "role", "userId")
SELECT
    "accountId",
    "id",
    1,  -- permAvailability default true
    1,  -- permBlueprints default true
    CASE WHEN "role" IN ('ACCOUNT_ADMIN', 'ADMIN') THEN 0 ELSE 0 END,  -- permFacility default false
    1,  -- permSpaces default true
    CASE WHEN "role" IN ('ACCOUNT_ADMIN', 'ADMIN') THEN 'ACCOUNT_ADMIN' ELSE 'MEMBER' END,
    "userId"
FROM "UserAccount";

DROP TABLE "UserAccount";
ALTER TABLE "new_UserAccount" RENAME TO "UserAccount";
CREATE UNIQUE INDEX "UserAccount_userId_accountId_key" ON "UserAccount"("userId", "accountId");

PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

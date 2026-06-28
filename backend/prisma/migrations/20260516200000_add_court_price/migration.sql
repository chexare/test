-- AlterTable: add defaultPrice (per-hour cost, nullable) to Court
ALTER TABLE "Court" ADD COLUMN "defaultPrice" REAL;

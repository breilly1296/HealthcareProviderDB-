-- Add an explicit, indexed active/deactivated status to providers. (SCHEMA-2 / SCHEMA-9)
--
-- Previously status was derived everywhere from the truthy VarChar
-- `deactivation_date`, which (a) also held the non-date sentinel string
-- 'deactivated', (b) had no index, and (c) ignored `reactivation_date` so a
-- reactivated provider read as DEACTIVATED forever. This migration introduces a
-- first-class `npi_status` column that the NPPES enrichment sync maintains from
-- the authoritative NPPES `basic.status` ('A'/'D'), and that consumer search /
-- nearby / detail queries filter and display on.
--
-- Idempotent-ish and safe to review before applying. NOTE: this repo's Prisma
-- migration history is known to be out of sync with the live schema, so you may
-- prefer to apply this SQL directly (psql / `prisma db execute --file`) rather
-- than via `prisma migrate deploy`.

ALTER TABLE "providers"
  ADD COLUMN IF NOT EXISTS "npi_status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE';

ALTER TABLE "providers"
  DROP CONSTRAINT IF EXISTS "providers_npi_status_check";
ALTER TABLE "providers"
  ADD CONSTRAINT "providers_npi_status_check"
  CHECK ("npi_status" IN ('ACTIVE', 'DEACTIVATED'));

-- Backfill: a provider is DEACTIVATED iff it has a deactivation_date (including
-- the legacy 'deactivated' sentinel) AND no reactivation_date. A non-empty
-- reactivation_date always post-dates the deactivation, so it means ACTIVE.
-- This avoids comparing the inconsistently-formatted VarChar date strings.
UPDATE "providers"
SET "npi_status" = 'DEACTIVATED'
WHERE "deactivation_date" IS NOT NULL
  AND "deactivation_date" <> ''
  AND ("reactivation_date" IS NULL OR "reactivation_date" = '');

-- Drop the non-date 'deactivated' sentinel now that status lives in npi_status.
-- (Real CMS deactivation dates are preserved.)
UPDATE "providers"
SET "deactivation_date" = NULL
WHERE "deactivation_date" = 'deactivated';

CREATE INDEX IF NOT EXISTS "idx_providers_npi_status" ON "providers" ("npi_status");

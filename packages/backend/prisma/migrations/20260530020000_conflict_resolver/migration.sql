-- Make import_conflicts resolvable and de-duplicated. (ENR-2 / SCHEMA-3)
--
-- Adds record_id (which specific row the conflict is about, e.g.
-- practice_locations.id) so the resolver can apply an accepted value to the
-- exact row, plus a unique key so re-running the enrichment sync updates the
-- existing conflict instead of appending a duplicate each time.
--
-- Review before applying; apply directly (psql / `prisma db execute`) given the
-- drifted Prisma migration history.

ALTER TABLE "import_conflicts" ADD COLUMN IF NOT EXISTS "record_id" INTEGER;

-- NOTE: record_id is nullable and Postgres treats NULLs as DISTINCT, so this
-- unique index only dedups rows that carry a record_id (the practice_locations
-- conflicts the resolver handles). PPA confidence conflicts with a NULL
-- record_id are not deduped by it. On PG15+ consider NULLS NOT DISTINCT.
CREATE UNIQUE INDEX IF NOT EXISTS "uq_import_conflicts"
  ON "import_conflicts" ("npi", "table_name", "field_name", "record_id");

-- Per-fact provenance & freshness table. (SCHEMA-1 / CONF-3)
--
-- Stores one row per observation of a provider fact (address, phone, specialty,
-- active-status, ...) from a given source, each with its own confirmed-on date
-- and optional hard expiry. factProvenanceService resolves the effective value
-- and a freshness/confidence score from these rows.
--
-- Review before applying. As with the npi_status migration, you may prefer to
-- apply this SQL directly (psql / `prisma db execute`) given the drifted Prisma
-- migration history.

CREATE TABLE IF NOT EXISTS "provider_fact_provenance" (
  "id"           SERIAL PRIMARY KEY,
  "npi"          VARCHAR(10)  NOT NULL,
  "location_id"  INTEGER,
  "fact_type"    VARCHAR(20)  NOT NULL,
  "fact_key"     VARCHAR(50),
  "value"        VARCHAR(500),
  "source_type"  VARCHAR(30)  NOT NULL,
  "observed_at"  TIMESTAMPTZ(6) NOT NULL,
  "confirmed_at" TIMESTAMPTZ(6) NOT NULL,
  "expires_at"   TIMESTAMPTZ(6),
  "evidence_url" VARCHAR(500),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

ALTER TABLE "provider_fact_provenance"
  DROP CONSTRAINT IF EXISTS "provider_fact_provenance_npi_fkey";
ALTER TABLE "provider_fact_provenance"
  ADD CONSTRAINT "provider_fact_provenance_npi_fkey"
  FOREIGN KEY ("npi") REFERENCES "providers"("npi") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- NOTE: this unique index spans nullable columns (location_id, fact_key), and
-- Postgres treats NULLs as DISTINCT — so it does NOT prevent duplicate rows when
-- those columns are NULL. The application layer (factProvenanceService.recordFact)
-- therefore upserts via find-then-write. On PG15+ you may add NULLS NOT DISTINCT.
CREATE UNIQUE INDEX IF NOT EXISTS "uq_fact_provenance"
  ON "provider_fact_provenance" ("npi", "location_id", "fact_type", "fact_key", "source_type");

CREATE INDEX IF NOT EXISTS "idx_fact_prov_npi" ON "provider_fact_provenance" ("npi");
CREATE INDEX IF NOT EXISTS "idx_fact_prov_npi_fact" ON "provider_fact_provenance" ("npi", "fact_type");
CREATE INDEX IF NOT EXISTS "idx_fact_prov_expires" ON "provider_fact_provenance" ("expires_at");

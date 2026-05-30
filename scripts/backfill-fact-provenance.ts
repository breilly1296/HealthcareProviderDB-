/**
 * Backfill provider_fact_provenance from existing data. (SCHEMA-1 / CONF-3)
 *
 * Seeds one provenance observation per existing fact so the freshness model has
 * a baseline the moment it ships, instead of every fact reading UNKNOWN until a
 * fresh sync/verification happens:
 *
 *   providers          -> STATUS (npi_status), IDENTITY (name), SPECIALTY
 *   practice_locations -> LOCATION (address), CONTACT (phone)
 *
 * source_type is derived from each row's data_source; confirmed_at from the best
 * available "we last saw this" timestamp (enriched_at / nppes_last_synced),
 * falling back to now(). Each observation gets a hard expiry of 3x its fact
 * type's staleness threshold.
 *
 * Idempotent: every INSERT is guarded with NOT EXISTS on
 * (npi, fact_type, fact_key, location_id), so re-running does not duplicate.
 *
 * Usage:
 *   npx tsx scripts/backfill-fact-provenance.ts            # DRY RUN (counts only)
 *   npx tsx scripts/backfill-fact-provenance.ts --apply    # write rows
 */

import 'dotenv/config';
import { createPool } from './pre-import-check.js';

// Map the row-level data_source string to a SourceType. Kept in sync with
// SOURCE_PRIORITY in packages/backend/src/services/factProvenanceService.ts.
const SOURCE_CASE = `
  CASE data_source
    WHEN 'user_verification' THEN 'USER_VERIFICATION'
    WHEN 'enrichment'        THEN 'ENRICHMENT'
    WHEN 'hospital_scrape'   THEN 'HOSPITAL_SCRAPE'
    ELSE 'NPPES'
  END`;

// Same CASE but qualified for the practice_locations alias.
const SOURCE_CASE_PL = SOURCE_CASE.replace(/data_source/g, 'pl.data_source');

const COLUMNS =
  'npi, location_id, fact_type, fact_key, source_type, observed_at, confirmed_at, expires_at, value';

interface Seed {
  name: string;
  body: string; // a SELECT producing rows matching COLUMNS
}

const SEEDS: Seed[] = [
  {
    name: 'STATUS (npi_status)',
    body: `
      SELECT p.npi, NULL::int AS location_id, 'STATUS' AS fact_type, 'npi_status' AS fact_key,
             ${SOURCE_CASE.replace(/data_source/g, 'p.data_source')} AS source_type,
             now() AS observed_at,
             COALESCE(p.nppes_last_synced, now()) AS confirmed_at,
             COALESCE(p.nppes_last_synced, now()) + interval '540 days' AS expires_at,
             p.npi_status AS value
      FROM providers p
      WHERE NOT EXISTS (
        SELECT 1 FROM provider_fact_provenance x
        WHERE x.npi = p.npi AND x.fact_type = 'STATUS' AND x.fact_key = 'npi_status' AND x.location_id IS NULL
      )`,
  },
  {
    name: 'IDENTITY (name)',
    body: `
      SELECT p.npi, NULL::int AS location_id, 'IDENTITY' AS fact_type, 'name' AS fact_key,
             ${SOURCE_CASE.replace(/data_source/g, 'p.data_source')} AS source_type,
             now() AS observed_at,
             COALESCE(p.nppes_last_synced, now()) AS confirmed_at,
             COALESCE(p.nppes_last_synced, now()) + interval '2190 days' AS expires_at,
             COALESCE(p.organization_name, NULLIF(TRIM(CONCAT_WS(' ', p.first_name, p.last_name)), '')) AS value
      FROM providers p
      WHERE NOT EXISTS (
        SELECT 1 FROM provider_fact_provenance x
        WHERE x.npi = p.npi AND x.fact_type = 'IDENTITY' AND x.fact_key = 'name' AND x.location_id IS NULL
      )`,
  },
  {
    name: 'SPECIALTY (primary_specialty)',
    body: `
      SELECT p.npi, NULL::int AS location_id, 'SPECIALTY' AS fact_type, 'primary_specialty' AS fact_key,
             ${SOURCE_CASE.replace(/data_source/g, 'p.data_source')} AS source_type,
             now() AS observed_at,
             COALESCE(p.nppes_last_synced, now()) AS confirmed_at,
             COALESCE(p.nppes_last_synced, now()) + interval '1095 days' AS expires_at,
             p.primary_specialty AS value
      FROM providers p
      WHERE p.primary_specialty IS NOT NULL AND p.primary_specialty <> ''
        AND NOT EXISTS (
          SELECT 1 FROM provider_fact_provenance x
          WHERE x.npi = p.npi AND x.fact_type = 'SPECIALTY' AND x.fact_key = 'primary_specialty' AND x.location_id IS NULL
        )`,
  },
  {
    name: 'LOCATION (address)',
    body: `
      SELECT pl.npi, pl.id AS location_id, 'LOCATION' AS fact_type, 'address' AS fact_key,
             ${SOURCE_CASE_PL} AS source_type,
             now() AS observed_at,
             COALESCE(pl.enriched_at, p.nppes_last_synced, now()) AS confirmed_at,
             COALESCE(pl.enriched_at, p.nppes_last_synced, now()) + interval '540 days' AS expires_at,
             NULLIF(TRIM(CONCAT_WS(', ', pl.address_line1, pl.city, pl.state)), '') AS value
      FROM practice_locations pl
      JOIN providers p ON p.npi = pl.npi
      WHERE NOT EXISTS (
        SELECT 1 FROM provider_fact_provenance x
        WHERE x.npi = pl.npi AND x.fact_type = 'LOCATION' AND x.fact_key = 'address' AND x.location_id = pl.id
      )`,
  },
  {
    name: 'CONTACT (phone)',
    body: `
      SELECT pl.npi, pl.id AS location_id, 'CONTACT' AS fact_type, 'phone' AS fact_key,
             ${SOURCE_CASE_PL} AS source_type,
             now() AS observed_at,
             COALESCE(pl.enriched_at, p.nppes_last_synced, now()) AS confirmed_at,
             COALESCE(pl.enriched_at, p.nppes_last_synced, now()) + interval '270 days' AS expires_at,
             pl.phone AS value
      FROM practice_locations pl
      JOIN providers p ON p.npi = pl.npi
      WHERE pl.phone IS NOT NULL AND pl.phone <> ''
        AND NOT EXISTS (
          SELECT 1 FROM provider_fact_provenance x
          WHERE x.npi = pl.npi AND x.fact_type = 'CONTACT' AND x.fact_key = 'phone' AND x.location_id = pl.id
        )`,
  },
];

async function main() {
  const applyMode = process.argv.includes('--apply');

  console.log('\n🧬 Backfill provider_fact_provenance');
  console.log('='.repeat(60));
  console.log(`Mode: ${applyMode ? 'APPLY' : 'DRY RUN'}\n`);

  const pool = createPool(process.env.DATABASE_URL!, 3);
  let grandTotal = 0;

  try {
    for (const seed of SEEDS) {
      if (applyMode) {
        const res = await pool.query(`INSERT INTO provider_fact_provenance (${COLUMNS}) ${seed.body}`);
        grandTotal += res.rowCount ?? 0;
        console.log(`  ✓ ${seed.name}: inserted ${(res.rowCount ?? 0).toLocaleString()}`);
      } else {
        const res = await pool.query(`SELECT COUNT(*)::int AS c FROM (${seed.body}) t`);
        const c = res.rows[0].c as number;
        grandTotal += c;
        console.log(`  • ${seed.name}: would insert ${c.toLocaleString()}`);
      }
    }

    console.log('\n' + '='.repeat(60));
    console.log(`${applyMode ? 'Inserted' : 'Would insert'}: ${grandTotal.toLocaleString()} provenance rows`);
    if (!applyMode) console.log('\nRun with --apply to write rows.');
  } catch (err) {
    console.error('\n❌ Error:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();

/**
 * Bulk-refresh existing providers from the NPPES Data Dissemination file. (ING-1 / OPS-1)
 *
 * The per-NPI API enricher (enrich-providers-nppes.ts) makes ~one HTTP call per
 * provider and is impractical for the full ~248K set. This streams the (large)
 * NPPES full OR weekly dissemination CSV, matches each row to an NPI already in
 * our DB, and refreshes the NPPES-sourced provider fields in bulk:
 *   credential, primary taxonomy, deactivation/reactivation dates, npi_status,
 *   last_update_date  (+ stamps nppes_last_synced = NOW()).
 *
 * Authoritative status comes from the NPPES deactivation/reactivation dates:
 * a provider is DEACTIVATED only if it has a deactivation date and no later
 * reactivation date — this is exactly what un-hides the 976 reactivated-and-
 * active NYC providers the read-only assessment found.
 *
 * Enrichment-protected fields are NEVER touched (provider_profile_url,
 * confidence_score, verification_count, lat/lng, geocoded_at, address_hash,
 * data_source). credential/taxonomy use COALESCE so a blank in the file never
 * erases an existing value.
 *
 * PREREQUISITE: apply the npi_status migration first (this writes npi_status).
 *
 * Get the file from CMS NPPES Data Dissemination (download.cms.gov), unzip, and
 * point --file at the big "npidata_pfile_*.csv". Weekly incremental files share
 * the same columns, so this handles both (use the weekly file for deltas).
 *
 *   npx tsx scripts/refresh-nppes-bulk.ts --file npidata_pfile.csv            # DRY RUN
 *   npx tsx scripts/refresh-nppes-bulk.ts --file npidata_pfile.csv --apply
 *   npx tsx scripts/refresh-nppes-bulk.ts --file ... --limit 200000           # cap rows scanned (testing)
 */

import fs from 'fs';
import { parse } from 'csv-parse';
import 'dotenv/config';
import { createPool } from './pre-import-check.js';

// NPPES dissemination column headers (the file includes a header row).
const COL_NPI = 'NPI';
const COL_CREDENTIAL = 'Provider Credential Text';
const COL_DEACTIVATION = 'NPI Deactivation Date';
const COL_REACTIVATION = 'NPI Reactivation Date';
const COL_LAST_UPDATE = 'Last Update Date';
const taxoCode = (i: number) => `Healthcare Provider Taxonomy Code_${i}`;
const taxoSwitch = (i: number) => `Healthcare Provider Primary Taxonomy Switch_${i}`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

// Primary taxonomy = the code whose "Primary Taxonomy Switch_N" is 'Y';
// fall back to the first non-empty code.
function primaryTaxonomy(rec: Record<string, string>): string | null {
  for (let i = 1; i <= 15; i++) {
    if (rec[taxoSwitch(i)] === 'Y') {
      const code = (rec[taxoCode(i)] || '').trim();
      if (code) return code;
    }
  }
  for (let i = 1; i <= 15; i++) {
    const code = (rec[taxoCode(i)] || '').trim();
    if (code) return code;
  }
  return null;
}

interface Update {
  npi: string;
  credential: string | null;
  taxonomy: string | null;
  deact: string | null;
  react: string | null;
  status: string;
  lastUpdate: string | null;
}

async function main() {
  const file = arg('--file');
  const applyMode = process.argv.includes('--apply');
  const limit = arg('--limit') ? parseInt(arg('--limit')!, 10) : 0;

  if (!file) {
    console.log('Usage: npx tsx scripts/refresh-nppes-bulk.ts --file <npidata_pfile.csv> [--apply] [--limit N]');
    return;
  }

  const pool = createPool(process.env.DATABASE_URL!, 3);
  console.log('\n🔄 Bulk NPPES refresh');
  console.log('='.repeat(64));
  console.log(`File: ${file}`);
  console.log(`Mode: ${applyMode ? 'APPLY' : 'DRY RUN'}${limit ? `  (scan limit ${limit.toLocaleString()})` : ''}\n`);

  console.log('Loading existing NPIs from DB...');
  const ours = new Set<string>();
  const res = await pool.query('SELECT npi FROM providers');
  for (const r of res.rows) ours.add(r.npi);
  console.log(`  ${ours.size.toLocaleString()} providers in DB\n`);

  const BATCH = 1000;
  let scanned = 0;
  let matched = 0;
  let updated = 0;
  let wouldDeactivate = 0;
  let withCredential = 0;
  let errors = 0;
  let batch: Update[] = [];

  async function flush() {
    if (batch.length === 0 || !applyMode) {
      batch = [];
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tuples: string[] = [];
      const params: unknown[] = [];
      let p = 1;
      for (const u of batch) {
        tuples.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
        params.push(u.npi, u.credential, u.taxonomy, u.deact, u.react, u.status, u.lastUpdate);
      }
      await client.query(
        `UPDATE providers AS pr SET
           credential            = COALESCE(v.credential, pr.credential),
           primary_taxonomy_code = COALESCE(v.taxonomy, pr.primary_taxonomy_code),
           deactivation_date     = v.deact,
           reactivation_date     = v.react,
           npi_status            = v.status,
           last_update_date      = COALESCE(v.last_update, pr.last_update_date),
           nppes_last_synced     = NOW()
         FROM (VALUES ${tuples.join(',')}) AS v(npi, credential, taxonomy, deact, react, status, last_update)
         WHERE pr.npi = v.npi`,
        params
      );
      await client.query('COMMIT');
      updated += batch.length;
    } catch (err) {
      await client.query('ROLLBACK');
      errors += batch.length;
      console.error('\n  batch failed (rolled back):', err instanceof Error ? err.message : err);
    } finally {
      client.release();
      batch = [];
    }
  }

  const parser = fs
    .createReadStream(file)
    .pipe(parse({ columns: true, skip_empty_lines: true, relax_quotes: true, relax_column_count: true }));

  for await (const rec of parser as AsyncIterable<Record<string, string>>) {
    scanned++;
    if (limit && scanned > limit) break;
    if (scanned % 500000 === 0) {
      process.stdout.write(`\r  scanned ${scanned.toLocaleString()} | matched ${matched.toLocaleString()}`);
    }

    const npi = (rec[COL_NPI] || '').trim();
    if (!npi || !ours.has(npi)) continue;
    matched++;

    const deact = (rec[COL_DEACTIVATION] || '').trim() || null;
    const react = (rec[COL_REACTIVATION] || '').trim() || null;
    const status = deact && !react ? 'DEACTIVATED' : 'ACTIVE';
    if (status === 'DEACTIVATED') wouldDeactivate++;
    const credential = (rec[COL_CREDENTIAL] || '').trim() || null;
    if (credential) withCredential++;

    batch.push({
      npi,
      credential,
      taxonomy: primaryTaxonomy(rec),
      deact,
      react,
      status,
      lastUpdate: (rec[COL_LAST_UPDATE] || '').trim() || null,
    });
    if (batch.length >= BATCH) await flush();
  }
  await flush();

  console.log(`\n\n${'='.repeat(64)}`);
  console.log(`Scanned rows:          ${scanned.toLocaleString()}`);
  console.log(`Matched our NPIs:      ${matched.toLocaleString()}`);
  console.log(`Would be DEACTIVATED:  ${wouldDeactivate.toLocaleString()}`);
  console.log(`Have a credential:     ${withCredential.toLocaleString()}`);
  if (applyMode) {
    console.log(`Rows updated:          ${updated.toLocaleString()}`);
    console.log(`Errored (rolled back): ${errors.toLocaleString()}`);
  } else {
    console.log('\n(dry run — re-run with --apply to write changes)');
  }
  await pool.end();
}

main().catch((err) => {
  console.error('\nRefresh failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

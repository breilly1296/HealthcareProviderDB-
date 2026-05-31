/**
 * READ-ONLY data-quality assessment: provider status & freshness.
 *
 * Runs only SELECT/COUNT queries (no writes) to size the staleness and
 * deactivation problem on the ACTUAL data before any re-sync. Queries the
 * CURRENT schema (deactivation_date / nppes_last_synced), since the npi_status
 * migration may not be applied yet. Each query is isolated so a missing column
 * degrades to "n/a" rather than aborting the report.
 *
 * Usage:
 *   npx tsx scripts/assess-status-freshness.ts
 */

import 'dotenv/config';
import { createPool } from './pre-import-check.js';

const pool = createPool(process.env.DATABASE_URL!, 3);

async function row(sql: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await pool.query(sql);
    return res.rows[0] ?? null;
  } catch (err) {
    console.log(`   (query failed: ${err instanceof Error ? err.message : err})`);
    return null;
  }
}

async function rows(sql: string): Promise<Array<Record<string, unknown>>> {
  try {
    const res = await pool.query(sql);
    return res.rows;
  } catch (err) {
    console.log(`   (query failed: ${err instanceof Error ? err.message : err})`);
    return [];
  }
}

const n = (v: unknown) => (v == null ? 'n/a' : Number(v).toLocaleString());
const pct = (part: unknown, whole: unknown) => {
  const p = Number(part), w = Number(whole);
  if (!w || Number.isNaN(p)) return '';
  return ` (${((p / w) * 100).toFixed(1)}%)`;
};

async function main() {
  console.log('\n' + '='.repeat(72));
  console.log(' PROVIDER STATUS & FRESHNESS — READ-ONLY ASSESSMENT');
  console.log('='.repeat(72));

  const totalRow = await row(`SELECT COUNT(*)::bigint AS total FROM providers`);
  const total = totalRow?.total ?? null;
  console.log(`\nTotal providers: ${n(total)}`);

  // --- NPPES sync freshness (the core staleness metric) ---
  console.log('\n— NPPES sync freshness (nppes_last_synced) —');
  const fresh = await row(`
    SELECT
      COUNT(*) FILTER (WHERE nppes_last_synced IS NULL) AS never_synced,
      COUNT(*) FILTER (WHERE nppes_last_synced >= NOW() - INTERVAL '90 days') AS le_90d,
      COUNT(*) FILTER (WHERE nppes_last_synced <  NOW() - INTERVAL '90 days'
                         AND nppes_last_synced >= NOW() - INTERVAL '180 days') AS d90_180,
      COUNT(*) FILTER (WHERE nppes_last_synced <  NOW() - INTERVAL '180 days'
                         AND nppes_last_synced >= NOW() - INTERVAL '365 days') AS d180_365,
      COUNT(*) FILTER (WHERE nppes_last_synced <  NOW() - INTERVAL '365 days') AS over_365d,
      MIN(nppes_last_synced) AS oldest,
      MAX(nppes_last_synced) AS newest
    FROM providers
  `);
  if (fresh) {
    console.log(`   Never synced:            ${n(fresh.never_synced)}${pct(fresh.never_synced, total)}`);
    console.log(`   Synced <= 90 days:       ${n(fresh.le_90d)}${pct(fresh.le_90d, total)}`);
    console.log(`   Synced 90-180 days ago:  ${n(fresh.d90_180)}${pct(fresh.d90_180, total)}`);
    console.log(`   Synced 180-365 days ago: ${n(fresh.d180_365)}${pct(fresh.d180_365, total)}`);
    console.log(`   Synced > 365 days ago:   ${n(fresh.over_365d)}${pct(fresh.over_365d, total)}`);
    console.log(`   Oldest sync: ${fresh.oldest ?? 'n/a'}   Newest sync: ${fresh.newest ?? 'n/a'}`);
  }

  // --- Deactivation status (legacy deactivation_date) ---
  console.log('\n— Deactivation status (deactivation_date) —');
  let status = await row(`
    SELECT
      COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> '') AS deactivated_any,
      COUNT(*) FILTER (WHERE deactivation_date = 'deactivated') AS sentinel,
      COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> '' AND deactivation_date <> 'deactivated') AS real_date,
      COUNT(*) FILTER (WHERE reactivation_date IS NOT NULL AND reactivation_date <> '') AS reactivated,
      COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> ''
                         AND (reactivation_date IS NULL OR reactivation_date = '')) AS truly_deactivated,
      COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> ''
                         AND reactivation_date IS NOT NULL AND reactivation_date <> '') AS deact_then_react,
      COUNT(*) FILTER (WHERE (deactivation_date IS NULL OR deactivation_date = '')
                         AND reactivation_date IS NOT NULL AND reactivation_date <> '') AS react_no_deact
    FROM providers
  `);
  if (!status) {
    // Fallback without reactivation_date if that column is absent.
    status = await row(`
      SELECT
        COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> '') AS deactivated_any,
        COUNT(*) FILTER (WHERE deactivation_date = 'deactivated') AS sentinel,
        COUNT(*) FILTER (WHERE deactivation_date IS NOT NULL AND deactivation_date <> '' AND deactivation_date <> 'deactivated') AS real_date
      FROM providers
    `);
  }
  if (status) {
    console.log(`   Deactivated (any):       ${n(status.deactivated_any)}${pct(status.deactivated_any, total)}`);
    console.log(`     ...with a real date:   ${n(status.real_date)}`);
    console.log(`     ...'deactivated' sentinel (no real date): ${n(status.sentinel)}`);
    if ('reactivated' in status) {
      console.log(`   Reactivated (has reactivation_date): ${n(status.reactivated)}`);
      console.log(`   TRULY deactivated (deactivated, never reactivated): ${n(status.truly_deactivated)}`);
      console.log(`   Deactivated THEN reactivated (= still ACTIVE):      ${n(status.deact_then_react)}`);
      console.log(`   Reactivation date but no deactivation (data quirk): ${n(status.react_no_deact)}`);
    }
  }

  // npi_status column (present only after the add_npi_status migration is applied).
  const npiStatusRows = await rows(`SELECT npi_status, COUNT(*)::bigint AS c FROM providers GROUP BY npi_status ORDER BY c DESC`);
  if (npiStatusRows.length) {
    console.log('   npi_status column:');
    for (const r of npiStatusRows) console.log(`     ${String(r.npi_status).padEnd(12)} ${n(r.c)}`);
  }

  // --- Identity / specialty completeness (affects status display) ---
  console.log('\n— Completeness —');
  const comp = await row(`
    SELECT
      COUNT(*) FILTER (WHERE entity_type = '1') AS individuals,
      COUNT(*) FILTER (WHERE entity_type = '2') AS organizations,
      COUNT(*) FILTER (WHERE credential IS NULL OR credential = '') AS missing_credential,
      COUNT(*) FILTER (WHERE primary_specialty IS NULL OR primary_specialty = '') AS missing_specialty,
      COUNT(*) FILTER (WHERE specialty_category IS NULL OR specialty_category = '' OR specialty_category = 'OTHER') AS other_or_missing_cat
    FROM providers
  `);
  if (comp) {
    console.log(`   Individuals: ${n(comp.individuals)}   Organizations: ${n(comp.organizations)}`);
    console.log(`   Missing credential:       ${n(comp.missing_credential)}${pct(comp.missing_credential, total)}`);
    console.log(`   Missing primary_specialty:${n(comp.missing_specialty)}${pct(comp.missing_specialty, total)}`);
    console.log(`   specialty_category OTHER/missing: ${n(comp.other_or_missing_cat)}${pct(comp.other_or_missing_cat, total)}`);
  }

  const orphan = await row(`
    SELECT COUNT(*)::bigint AS orphans
    FROM providers p
    WHERE NOT EXISTS (SELECT 1 FROM practice_locations pl WHERE pl.npi = p.npi)
  `);
  if (orphan) console.log(`   Providers with NO practice location: ${n(orphan.orphans)}${pct(orphan.orphans, total)}`);

  // --- Provenance / NY scope ---
  console.log('\n— Source & scope —');
  const srcRows = await rows(`SELECT COALESCE(data_source,'(null)') AS src, COUNT(*)::bigint AS c FROM providers GROUP BY data_source ORDER BY c DESC`);
  for (const r of srcRows) console.log(`   data_source ${String(r.src).padEnd(18)} ${n(r.c)}`);
  const ny = await row(`SELECT COUNT(DISTINCT npi)::bigint AS ny FROM practice_locations WHERE state = 'NY'`);
  if (ny) console.log(`   Providers with a NY practice location: ${n(ny.ny)}`);

  // --- Existing DQ signals ---
  console.log('\n— Existing data-quality signals —');
  const dq = await rows(`SELECT severity, COUNT(*) FILTER (WHERE NOT resolved)::bigint AS unresolved, COUNT(*)::bigint AS total FROM data_quality_audit GROUP BY severity ORDER BY severity`);
  if (dq.length) for (const r of dq) console.log(`   data_quality_audit [${r.severity}] unresolved ${n(r.unresolved)} / ${n(r.total)}`);
  else console.log('   data_quality_audit: (no rows / table empty)');
  const conf = await rows(`SELECT resolution, COUNT(*)::bigint AS c FROM import_conflicts GROUP BY resolution ORDER BY c DESC`);
  if (conf.length) for (const r of conf) console.log(`   import_conflicts [${r.resolution}] ${n(r.c)}`);
  else console.log('   import_conflicts: (no rows / table empty)');

  console.log('\n' + '='.repeat(72) + '\n');
}

main()
  .catch((err) => {
    console.error('\nAssessment failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

/**
 * Transactional SQL-file applier (Windows-friendly; no psql required).
 *
 * Runs a .sql migration file inside a SINGLE transaction via the pg pool, so a
 * failure rolls the whole file back. Dry-run by default — prints the SQL and the
 * target without executing. Use this to apply the review-ready migrations given
 * the drifted Prisma migration history.
 *
 *   npx tsx scripts/run-sql-file.ts --file <path.sql>           # DRY RUN (print only)
 *   npx tsx scripts/run-sql-file.ts --file <path.sql> --apply   # execute in one transaction
 *
 * Pending migrations (apply in this order):
 *   packages/backend/prisma/migrations/20260530000000_add_npi_status/migration.sql
 *   packages/backend/prisma/migrations/20260530010000_add_fact_provenance/migration.sql
 *   packages/backend/prisma/migrations/20260530020000_conflict_resolver/migration.sql
 */

import fs from 'fs';
import 'dotenv/config';
import { createPool } from './pre-import-check.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const file = arg('--file');
  const applyMode = process.argv.includes('--apply');

  if (!file) {
    console.log('Usage: npx tsx scripts/run-sql-file.ts --file <path.sql> [--apply]');
    return;
  }

  const sql = fs.readFileSync(file, 'utf8');
  console.log(`\nSQL file: ${file}`);
  console.log(`Mode: ${applyMode ? 'APPLY (single transaction)' : 'DRY RUN'}\n`);

  if (!applyMode) {
    console.log('----- SQL that WOULD be executed -----\n');
    console.log(sql);
    console.log('\n----- (dry run — nothing executed; re-run with --apply) -----');
    return;
  }

  const pool = createPool(process.env.DATABASE_URL!, 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
    console.log('✅ Applied successfully (committed).');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed; rolled back. No changes were made.');
    console.error('   ', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

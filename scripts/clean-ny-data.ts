/**
 * Report (and intentionally DO NOT delete) NY provider data. (ING-4)
 *
 * The original version ran `DELETE FROM providers WHERE state = 'NY'`, which is
 * now doubly wrong: `providers` no longer has a `state` column (city/state moved
 * to practice_locations in the 2026-01-14 split), and a raw delete of providers
 * would violate the many child FKs (practice_locations, provider_taxonomies,
 * provider_plan_acceptance, verification_logs, ...) which are ON DELETE NO ACTION.
 *
 * Safely deleting a state's providers requires an FK-ordered cascade (child rows
 * first) inside a reviewed migration. This script therefore only REPORTS what a
 * NY purge would affect; it never deletes.
 */
import pg from 'pg';
import 'dotenv/config';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function reportNYData() {
  try {
    const providers = await pool.query(
      `SELECT COUNT(DISTINCT npi) AS count FROM practice_locations WHERE state = 'NY'`
    );
    const locations = await pool.query(
      `SELECT COUNT(*) AS count FROM practice_locations WHERE state = 'NY'`
    );
    const total = await pool.query(`SELECT COUNT(*) AS count FROM providers`);

    console.log('\n📊 NY data report (read-only):');
    console.log('================================');
    console.log(`Providers with a NY practice location: ${providers.rows[0].count}`);
    console.log(`NY practice_location rows:             ${locations.rows[0].count}`);
    console.log(`Total providers in database:           ${total.rows[0].count}`);
    console.log(
      "\n⚠️  This script does not delete. Removing a state's providers requires an" +
        '\n   FK-ordered cascade (child tables first) inside a reviewed migration.'
    );
  } catch (error: any) {
    console.error('❌ Error:', error.message);
  } finally {
    await pool.end();
  }
}

reportNYData();

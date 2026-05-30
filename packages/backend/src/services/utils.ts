import { Prisma } from '@prisma/client';

/**
 * Shared utility functions for services
 * Extracted to follow DRY principle
 */

/** Default pagination values */
export const DEFAULT_PAGE = 1;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

/** Pagination result interface for consistent API responses */
export interface PaginatedResult<T> {
  items: T;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Calculate pagination values with bounds checking
 */
export function getPaginationValues(page = DEFAULT_PAGE, limit = DEFAULT_LIMIT) {
  const take = Math.min(limit, MAX_LIMIT);
  const skip = (page - 1) * take;
  return { take, skip, page };
}

/**
 * Build paginated result from items and count
 */
export function buildPaginatedResult<T>(
  items: T,
  total: number,
  page: number,
  limit: number
): PaginatedResult<T> {
  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * Parse comma-separated cities into a city filter condition for practiceLocations.
 * Returns a Prisma-compatible where fragment for the city field.
 */
export function buildCityFilter(
  cities: string | undefined,
  city: string | undefined
): Prisma.PracticeLocationWhereInput | null {
  if (cities) {
    const cityArray = cities.split(',').map(c => c.trim()).filter(Boolean);
    if (cityArray.length > 0) {
      return {
        OR: cityArray.map(cityName => ({
          city: { equals: cityName, mode: 'insensitive' as const }
        }))
      };
    }
  }

  if (city) {
    return { city: { contains: city, mode: 'insensitive' as const } };
  }

  return null;
}

/**
 * Normalize a raw NPPES city string for display and de-duplication.
 *
 * NPPES city values are dirty: trailing state codes ("Brooklyn, NY", "Birmingham,al"),
 * trailing punctuation ("Birmingham,"), appended ZIPs ("Staten Island 10301"),
 * inconsistent casing ("NEW YORK") and stray whitespace. Left raw, each variant
 * becomes a separate city-dropdown entry and fragments search results (a patient
 * picking one spelling misses providers stored under another). This collapses the
 * common variants to a single title-cased value. (DATA-02 / ING-5)
 *
 * NOTE: this intentionally does NOT do neighborhood→borough mapping (e.g.
 * "Harlem" → "New York"); that requires the state-specific dictionaries in
 * scripts/normalize-city-names.ts, which rewrites the stored data.
 */
export function normalizeCityName(raw: string): string {
  if (!raw) return '';
  let s = raw.trim();
  // Strip a trailing ZIP (with optional +4), possibly comma/space separated.
  s = s.replace(/[\s,]+\d{5}(?:-\d{4})?$/, '');
  // Strip a trailing spelled-out state name after a comma.
  s = s.replace(
    /,\s*(?:new york|california|illinois|texas|arizona|pennsylvania|new jersey)\s*$/i,
    ''
  );
  // Strip a trailing 2-letter state code after a comma ("Brooklyn, NY", ",al").
  s = s.replace(/,\s*[A-Za-z]{2}\.?\s*$/, '');
  // Collapse internal whitespace and drop any leftover trailing comma/space.
  s = s.replace(/\s+/g, ' ').replace(/[,\s]+$/, '').trim();
  // Title-case each word.
  return s
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Derive active/deactivated status from the legacy NPPES date columns.
 *
 * Used to backfill/repair the npi_status column and as a defensive fallback for
 * any row whose npi_status is somehow unset. A non-empty reactivation_date
 * always post-dates the deactivation, so it means the NPI is ACTIVE again —
 * this honours reactivation without comparing the inconsistently-formatted
 * VarChar date strings. (SCHEMA-2)
 */
export function deriveNpiStatus(
  deactivationDate?: string | null,
  reactivationDate?: string | null
): 'ACTIVE' | 'DEACTIVATED' {
  const deactivated = !!deactivationDate && deactivationDate.trim() !== '';
  const reactivated = !!reactivationDate && reactivationDate.trim() !== '';
  return deactivated && !reactivated ? 'DEACTIVATED' : 'ACTIVE';
}

/**
 * Map entity type from API value (INDIVIDUAL/ORGANIZATION) to DB value ('1'/'2')
 */
export function mapEntityTypeToDb(entityType: string): string {
  if (entityType === 'INDIVIDUAL') return '1';
  if (entityType === 'ORGANIZATION') return '2';
  return entityType;
}

/**
 * Map entity type from DB value ('1'/'2') to API value (INDIVIDUAL/ORGANIZATION)
 */
export function mapEntityTypeToApi(dbValue: string | null | undefined): string {
  if (dbValue === '1') return 'INDIVIDUAL';
  if (dbValue === '2') return 'ORGANIZATION';
  return dbValue || 'UNKNOWN';
}

/** Type for Prisma where clauses with optional AND array */
type WhereWithAnd = { AND?: unknown[] | unknown };

/**
 * Clean up empty AND arrays in Prisma where clauses
 */
export function cleanWhereClause<T extends WhereWithAnd>(where: T): T {
  const w = where as { AND?: unknown[] };
  if (Array.isArray(w.AND) && w.AND.length === 0) {
    delete w.AND;
  }
  return where;
}

/**
 * Add condition to AND array, initializing if needed
 */
export function addAndCondition<T extends WhereWithAnd>(
  where: T,
  condition: unknown
): void {
  const w = where as { AND?: unknown[] };
  if (!w.AND) {
    w.AND = [];
  }
  w.AND.push(condition);
}

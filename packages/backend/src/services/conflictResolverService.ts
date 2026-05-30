import prisma from '../lib/prisma';
import logger from '../utils/logger';
import { SOURCE_PRIORITY, FACT_FRESHNESS_DAYS, type SourceType, type FactType } from './factProvenanceService';

/**
 * Import-conflict resolver. (ENR-2 / SCHEMA-3 / strategy P4)
 *
 * The enrichment sync logs an import_conflicts row whenever fresh NPPES data
 * disagrees with an existing enriched value, then keeps the enriched value
 * (fill-not-overwrite). Nothing ever drained that queue, so conflicts piled up
 * as 'pending' forever and a stale enriched phone/address could outrank fresh
 * NPPES indefinitely.
 *
 * This resolver introduces TIME into the source hierarchy: a higher-priority
 * source (enrichment) only wins while it is still fresh. Once the enriched value
 * is older than its fact type's staleness threshold, the fresher incoming NPPES
 * value is accepted and applied to the target row. Genuinely ambiguous cases are
 * left 'pending' for a human.
 */

const DAY_MS = 1000 * 60 * 60 * 24;

// practice_locations columns the resolver may safely write, mapped to the fact
// type whose staleness threshold governs them. Doubles as the SQL-injection
// allowlist: only these column names are ever interpolated into an UPDATE.
const LOCATION_FIELD_FACT: Record<string, FactType> = {
  address_line1: 'LOCATION',
  address_line2: 'LOCATION',
  city: 'LOCATION',
  state: 'LOCATION',
  zip_code: 'LOCATION',
  phone: 'CONTACT',
  fax: 'CONTACT',
};

export type ConflictAction = 'accept_incoming' | 'keep_current' | 'pending';
export interface ConflictDecision {
  action: ConflictAction;
  reason: string;
}

// data_source strings are stored lowercase ('enrichment','nppes',...); the
// SOURCE_PRIORITY keys are the uppercase SourceType values.
function priority(source: string | null): number {
  if (!source) return 0;
  return SOURCE_PRIORITY[source.toUpperCase() as SourceType] ?? 0;
}

/**
 * Decide how to resolve one conflict. Pure and deterministic (`now` injected).
 *
 *  - incoming strictly more authoritative      → accept_incoming
 *  - current >= priority but stale past TTL     → accept_incoming (fresher wins)
 *  - current >= priority and still fresh        → keep_current
 *  - unknown field or unknowable freshness      → pending (manual review)
 */
export function decideResolution(
  conflict: { fieldName: string; currentSource: string | null; incomingSource: string | null },
  currentEnrichedAt: Date | null,
  now: Date
): ConflictDecision {
  const factType = LOCATION_FIELD_FACT[conflict.fieldName];
  if (!factType) {
    return { action: 'pending', reason: `field "${conflict.fieldName}" is not auto-resolvable` };
  }

  const curPrio = priority(conflict.currentSource);
  const inPrio = priority(conflict.incomingSource);

  if (inPrio > curPrio) {
    return { action: 'accept_incoming', reason: 'incoming source is higher priority than current' };
  }

  const threshold = FACT_FRESHNESS_DAYS[factType] ?? 180;
  if (currentEnrichedAt === null) {
    return { action: 'pending', reason: 'current value has no enriched_at; cannot assess freshness' };
  }

  const ageDays = Math.floor((now.getTime() - currentEnrichedAt.getTime()) / DAY_MS);
  if (ageDays > threshold) {
    return { action: 'accept_incoming', reason: `current ${factType} value is stale (${ageDays}d > ${threshold}d TTL)` };
  }
  return { action: 'keep_current', reason: `current ${factType} value is fresh (${ageDays}d) and authoritative` };
}

export interface ResolveStats {
  processed: number;
  acceptedIncoming: number;
  keptCurrent: number;
  leftPending: number;
  errors: number;
}

export interface ResolveOptions {
  dryRun?: boolean;
  limit?: number;
  now?: Date;
}

/**
 * Drain pending practice_locations conflicts. Accepts fresh NPPES values over
 * stale enrichment (applying them to the target row), confirms fresh
 * authoritative values as keep_current, and leaves ambiguous cases pending.
 */
export async function resolvePendingConflicts(opts: ResolveOptions = {}): Promise<ResolveStats> {
  const { dryRun = false, limit, now = new Date() } = opts;
  const stats: ResolveStats = { processed: 0, acceptedIncoming: 0, keptCurrent: 0, leftPending: 0, errors: 0 };

  const conflicts = await prisma.importConflict.findMany({
    where: { resolution: 'pending', tableName: 'practice_locations', recordId: { not: null } },
    orderBy: { id: 'asc' },
    ...(limit ? { take: limit } : {}),
  });

  for (const c of conflicts) {
    stats.processed++;
    try {
      const loc = await prisma.practiceLocation.findUnique({
        where: { id: c.recordId! },
        select: { enrichedAt: true },
      });

      const decision = decideResolution(
        { fieldName: c.fieldName, currentSource: c.currentSource, incomingSource: c.incomingSource },
        loc?.enrichedAt ?? null,
        now
      );

      if (decision.action === 'pending') {
        stats.leftPending++;
        continue;
      }

      if (!dryRun) {
        await prisma.$transaction(async (tx) => {
          if (decision.action === 'accept_incoming') {
            // Defensive re-check of the column allowlist before interpolating.
            if (!(c.fieldName in LOCATION_FIELD_FACT)) {
              throw new Error(`refusing to write non-allowlisted column "${c.fieldName}"`);
            }
            await tx.$executeRawUnsafe(
              `UPDATE practice_locations SET "${c.fieldName}" = $1 WHERE id = $2`,
              c.incomingValue,
              c.recordId
            );
          }
          await tx.importConflict.update({
            where: { id: c.id },
            data: { resolution: decision.action, resolvedAt: now },
          });
        });
      }

      if (decision.action === 'accept_incoming') stats.acceptedIncoming++;
      else stats.keptCurrent++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, conflictId: c.id }, 'Failed to resolve import conflict');
    }
  }

  logger.info({ ...stats, dryRun }, 'Import conflict resolution complete');
  return stats;
}

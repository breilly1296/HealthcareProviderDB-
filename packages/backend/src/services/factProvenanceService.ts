import prisma from '../lib/prisma';
import logger from '../utils/logger';

/**
 * Per-fact provenance & freshness model. (SCHEMA-1 / CONF-3)
 *
 * The existing confidence model scores ONE thing — insurance acceptance. The
 * facts a patient most relies on to reach and choose a doctor (address, phone,
 * specialty, still-practicing) carry no provenance or freshness at all, and the
 * schema previously tracked source only at row granularity ("this row came from
 * enrichment") which is wrong for at least one field whenever a row mixes
 * sources.
 *
 * This module scores each FACT independently from a set of observations, each
 * carrying its own source, "confirmed on" date and optional expiry. The
 * effective value for a fact is the highest-priority non-expired observation;
 * its freshness/confidence blends source authority, recency (per-fact-type
 * thresholds) and cross-source agreement. The scoring is a transparent heuristic
 * — deliberately NOT dressed up with borrowed research citations (see CONF-5).
 */

export type FactType =
  | 'IDENTITY'   // name / credential
  | 'SPECIALTY'  // primary specialty / taxonomy
  | 'LOCATION'   // practice address
  | 'CONTACT'    // phone / fax
  | 'STATUS'     // active / deactivated
  | 'INSURANCE'; // plan acceptance (kept for unification with the PPA model)

export type SourceType =
  | 'USER_VERIFICATION'
  | 'PROVIDER_PORTAL'
  | 'CARRIER_API'
  | 'CMS_NATIONAL'
  | 'ENRICHMENT'
  | 'HOSPITAL_SCRAPE'
  | 'NPPES_SYNC'
  | 'NPPES';

export type FreshnessLevel = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

/** Source authority, higher = more trustworthy. Mirrors the documented
 *  data_source hierarchy (user_verification > enrichment > hospital_scrape >
 *  nppes) and extends it with the authoritative external sources. */
export const SOURCE_PRIORITY: Record<SourceType, number> = {
  USER_VERIFICATION: 100,
  PROVIDER_PORTAL: 90,
  CARRIER_API: 80,
  CMS_NATIONAL: 70,
  ENRICHMENT: 60,
  HOSPITAL_SCRAPE: 50,
  NPPES_SYNC: 40,
  NPPES: 30,
};

/** Days after confirmation that a fact is considered stale, by fact type.
 *  Contact/location decay fast (offices move, numbers disconnect); identity and
 *  specialty barely change. */
export const FACT_FRESHNESS_DAYS: Record<FactType, number> = {
  CONTACT: 90,
  LOCATION: 180,
  INSURANCE: 60,
  STATUS: 180,
  SPECIALTY: 365,
  IDENTITY: 730,
};

const DAY_MS = 1000 * 60 * 60 * 24;

export interface FactRecord {
  value: string | null;
  sourceType: SourceType | string;
  confirmedAt: Date;
  expiresAt?: Date | null;
}

export interface FactFreshness {
  value: string | null;
  sourceType: string | null;
  confirmedAt: Date | null;
  daysSinceConfirmed: number | null;
  isStale: boolean;
  /** 0-100 heuristic blend of source authority + recency + agreement. */
  confidence: number;
  level: FreshnessLevel;
  /** Distinct sources whose current value matches the effective value. */
  agreeingSources: number;
}

function sourcePriority(source: string): number {
  return SOURCE_PRIORITY[source as SourceType] ?? 0;
}

function normalizeValue(v: string | null): string {
  return (v ?? '').trim().toLowerCase();
}

const UNKNOWN_FRESHNESS: FactFreshness = {
  value: null,
  sourceType: null,
  confirmedAt: null,
  daysSinceConfirmed: null,
  isStale: true,
  confidence: 0,
  level: 'UNKNOWN',
  agreeingSources: 0,
};

/**
 * Compute the effective value + freshness/confidence for one fact from its
 * observations. Pure and deterministic — `now` is injected so decay boundaries
 * are testable without clock mocking.
 */
export function computeFactFreshness(
  factType: FactType,
  records: FactRecord[],
  now: Date
): FactFreshness {
  // Only observations that have not hard-expired can speak for the fact. This
  // is what stops a stale manual/enrichment value from outranking fresh
  // authoritative data forever (the ENR-1 "enrichment never expires" gap).
  const live = records.filter((r) => !r.expiresAt || r.expiresAt.getTime() > now.getTime());
  if (live.length === 0) return { ...UNKNOWN_FRESHNESS };

  // Effective observation = highest source priority, tie-broken by most recent.
  const effective = live.reduce((best, r) => {
    if (!best) return r;
    const dp = sourcePriority(r.sourceType) - sourcePriority(best.sourceType);
    if (dp > 0) return r;
    if (dp === 0 && r.confirmedAt.getTime() > best.confirmedAt.getTime()) return r;
    return best;
  }, null as FactRecord | null)!;

  const daysSinceConfirmed = Math.floor((now.getTime() - effective.confirmedAt.getTime()) / DAY_MS);
  const threshold = FACT_FRESHNESS_DAYS[factType] ?? 180;
  const isStale = daysSinceConfirmed > threshold;

  // Distinct sources whose live value agrees with the effective value.
  const effKey = normalizeValue(effective.value);
  const agreeingSources = new Set(
    live.filter((r) => normalizeValue(r.value) === effKey).map((r) => r.sourceType)
  ).size;

  // Source authority (0-50).
  const sourceScore = Math.round((sourcePriority(effective.sourceType) / 100) * 50);

  // Recency (0-35), relative to this fact type's staleness threshold.
  let recencyScore: number;
  if (daysSinceConfirmed <= threshold * 0.5) recencyScore = 35;
  else if (daysSinceConfirmed <= threshold) recencyScore = 25;
  else if (daysSinceConfirmed <= threshold * 1.5) recencyScore = 12;
  else recencyScore = 0;

  // Cross-source corroboration (0-15): one source = 0, two = 8, three+ = 15.
  const agreementScore = Math.min(15, Math.max(0, agreeingSources - 1) * 8);

  const confidence = Math.min(100, sourceScore + recencyScore + agreementScore);
  const level: FreshnessLevel =
    confidence >= 75 ? 'HIGH' : confidence >= 45 ? 'MEDIUM' : confidence > 0 ? 'LOW' : 'UNKNOWN';

  return {
    value: effective.value,
    sourceType: effective.sourceType,
    confirmedAt: effective.confirmedAt,
    daysSinceConfirmed,
    isStale,
    confidence,
    level,
    agreeingSources,
  };
}

/** Default hard-expiry for a freshly recorded fact: 3× its staleness threshold,
 *  after which the observation no longer counts toward the effective value. */
export function defaultExpiry(factType: FactType, from: Date): Date {
  const days = (FACT_FRESHNESS_DAYS[factType] ?? 180) * 3;
  return new Date(from.getTime() + days * DAY_MS);
}

export interface RecordFactInput {
  npi: string;
  factType: FactType;
  factKey?: string | null;
  locationId?: number | null;
  value: string | null;
  sourceType: SourceType;
  confirmedAt?: Date;
  expiresAt?: Date | null;
  evidenceUrl?: string | null;
}

/**
 * Upsert a single fact observation for (npi, locationId, factType, factKey,
 * sourceType). Uses find-then-write rather than prisma.upsert because the
 * unique key spans nullable columns and Postgres treats NULLs as distinct.
 */
export async function recordFact(input: RecordFactInput): Promise<void> {
  const confirmedAt = input.confirmedAt ?? new Date();
  const expiresAt =
    input.expiresAt === undefined ? defaultExpiry(input.factType, confirmedAt) : input.expiresAt;

  const where = {
    npi: input.npi,
    factType: input.factType,
    factKey: input.factKey ?? null,
    locationId: input.locationId ?? null,
    sourceType: input.sourceType,
  };

  const existing = await prisma.providerFactProvenance.findFirst({ where });

  const data = {
    value: input.value,
    observedAt: new Date(),
    confirmedAt,
    expiresAt,
    evidenceUrl: input.evidenceUrl ?? null,
  };

  if (existing) {
    await prisma.providerFactProvenance.update({ where: { id: existing.id }, data });
  } else {
    await prisma.providerFactProvenance.create({
      data: {
        npi: input.npi,
        factType: input.factType,
        factKey: input.factKey ?? null,
        locationId: input.locationId ?? null,
        sourceType: input.sourceType,
        ...data,
      },
    });
  }
}

/**
 * Resolve per-fact freshness for a provider, keyed by `factType:factKey`.
 *
 * Best-effort: if the provenance table is absent (migration not yet applied) or
 * the query fails, returns an empty map so callers degrade gracefully — fact
 * freshness is enhancement data, never load-bearing for the page.
 */
export async function getProviderFactFreshness(
  npi: string,
  now: Date = new Date()
): Promise<Record<string, FactFreshness>> {
  try {
    const rows = await prisma.providerFactProvenance.findMany({ where: { npi } });
    const groups = new Map<string, { factType: FactType; records: FactRecord[] }>();

    for (const r of rows) {
      const key = `${r.factType}:${r.factKey ?? ''}`;
      if (!groups.has(key)) groups.set(key, { factType: r.factType as FactType, records: [] });
      groups.get(key)!.records.push({
        value: r.value,
        sourceType: r.sourceType,
        confirmedAt: r.confirmedAt,
        expiresAt: r.expiresAt,
      });
    }

    const result: Record<string, FactFreshness> = {};
    for (const [key, group] of groups) {
      result[key] = computeFactFreshness(group.factType, group.records, now);
    }
    return result;
  } catch (err) {
    logger.warn({ err, npi }, 'Fact provenance unavailable; returning empty freshness map');
    return {};
  }
}

jest.mock('../../lib/prisma', () => ({
  __esModule: true,
  default: { providerFactProvenance: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() } },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  computeFactFreshness,
  defaultExpiry,
  FACT_FRESHNESS_DAYS,
  type FactRecord,
} from '../factProvenanceService';

const NOW = new Date('2026-05-30T00:00:00.000Z');
const DAY = 1000 * 60 * 60 * 24;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const daysAhead = (n: number) => new Date(NOW.getTime() + n * DAY);

describe('computeFactFreshness', () => {
  test('no records → UNKNOWN', () => {
    const r = computeFactFreshness('CONTACT', [], NOW);
    expect(r.level).toBe('UNKNOWN');
    expect(r.confidence).toBe(0);
    expect(r.value).toBeNull();
  });

  test('excludes hard-expired observations', () => {
    const recs: FactRecord[] = [
      { value: '212-555-1000', sourceType: 'NPPES', confirmedAt: daysAgo(10), expiresAt: daysAgo(1) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    expect(r.level).toBe('UNKNOWN');
  });

  test('higher-authority source wins even when older', () => {
    const recs: FactRecord[] = [
      { value: 'NPPES-PHONE', sourceType: 'NPPES', confirmedAt: daysAgo(5) },
      { value: 'USER-PHONE', sourceType: 'USER_VERIFICATION', confirmedAt: daysAgo(40) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    expect(r.value).toBe('USER-PHONE');
    expect(r.sourceType).toBe('USER_VERIFICATION');
  });

  test('ties on authority break by recency', () => {
    const recs: FactRecord[] = [
      { value: 'OLD', sourceType: 'NPPES', confirmedAt: daysAgo(50) },
      { value: 'NEW', sourceType: 'NPPES', confirmedAt: daysAgo(5) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    expect(r.value).toBe('NEW');
  });

  test('marks a fact stale past its per-type threshold', () => {
    // CONTACT threshold is 90 days.
    const recs: FactRecord[] = [
      { value: 'p', sourceType: 'ENRICHMENT', confirmedAt: daysAgo(120) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    expect(r.daysSinceConfirmed).toBe(120);
    expect(r.isStale).toBe(true);
  });

  test('a fresh, fully-authoritative, multi-source-agreeing fact scores HIGH', () => {
    const recs: FactRecord[] = [
      { value: '100 Main St', sourceType: 'USER_VERIFICATION', confirmedAt: daysAgo(5) },
      { value: '100 Main St', sourceType: 'CARRIER_API', confirmedAt: daysAgo(20) },
      { value: '100 Main St', sourceType: 'NPPES_SYNC', confirmedAt: daysAgo(30) },
    ];
    const r = computeFactFreshness('LOCATION', recs, NOW);
    expect(r.agreeingSources).toBe(3);
    expect(r.level).toBe('HIGH');
    // source 50 + recency 35 (<=90) + agreement 15 = 100
    expect(r.confidence).toBe(100);
  });

  test('a lone, stale NPPES fact scores LOW', () => {
    const recs: FactRecord[] = [
      { value: 'x', sourceType: 'NPPES', confirmedAt: daysAgo(400) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    // source 15 + recency 0 (>1.5*90) + agreement 0 = 15
    expect(r.confidence).toBe(15);
    expect(r.level).toBe('LOW');
    expect(r.isStale).toBe(true);
  });

  test('disagreeing sources do not earn the agreement bonus', () => {
    const recs: FactRecord[] = [
      { value: 'A', sourceType: 'USER_VERIFICATION', confirmedAt: daysAgo(5) },
      { value: 'B', sourceType: 'NPPES', confirmedAt: daysAgo(5) },
    ];
    const r = computeFactFreshness('LOCATION', recs, NOW);
    expect(r.value).toBe('A'); // higher authority
    expect(r.agreeingSources).toBe(1);
  });

  test('value comparison for agreement is case/whitespace-insensitive', () => {
    const recs: FactRecord[] = [
      { value: 'Cardiology', sourceType: 'ENRICHMENT', confirmedAt: daysAgo(5) },
      { value: ' cardiology ', sourceType: 'NPPES', confirmedAt: daysAgo(5) },
    ];
    const r = computeFactFreshness('SPECIALTY', recs, NOW);
    expect(r.agreeingSources).toBe(2);
  });

  test('future-dated (non-expired) observations are honored', () => {
    const recs: FactRecord[] = [
      { value: 'p', sourceType: 'NPPES', confirmedAt: daysAgo(1), expiresAt: daysAhead(30) },
    ];
    const r = computeFactFreshness('CONTACT', recs, NOW);
    expect(r.level).not.toBe('UNKNOWN');
  });
});

describe('defaultExpiry', () => {
  test('is 3x the fact type freshness threshold from the confirmation date', () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const exp = defaultExpiry('CONTACT', from);
    const expectedDays = FACT_FRESHNESS_DAYS.CONTACT * 3;
    expect(Math.round((exp.getTime() - from.getTime()) / DAY)).toBe(expectedDays);
  });
});

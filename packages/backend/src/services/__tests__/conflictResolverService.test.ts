jest.mock('../../lib/prisma', () => ({
  __esModule: true,
  default: {
    importConflict: { findMany: jest.fn(), update: jest.fn() },
    practiceLocation: { findUnique: jest.fn() },
    $transaction: jest.fn((fn: any) => fn()),
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { decideResolution } from '../conflictResolverService';

const NOW = new Date('2026-05-30T00:00:00.000Z');
const DAY = 1000 * 60 * 60 * 24;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

describe('decideResolution', () => {
  test('non-allowlisted field is left pending', () => {
    const d = decideResolution(
      { fieldName: 'credential', currentSource: 'enrichment', incomingSource: 'nppes' },
      daysAgo(1000),
      NOW
    );
    expect(d.action).toBe('pending');
  });

  test('accepts incoming when it is strictly higher priority', () => {
    // current nppes (30) < incoming enrichment (60)
    const d = decideResolution(
      { fieldName: 'phone', currentSource: 'nppes', incomingSource: 'enrichment' },
      daysAgo(5),
      NOW
    );
    expect(d.action).toBe('accept_incoming');
  });

  test('leaves pending when current freshness is unknown (no enriched_at)', () => {
    const d = decideResolution(
      { fieldName: 'phone', currentSource: 'enrichment', incomingSource: 'nppes' },
      null,
      NOW
    );
    expect(d.action).toBe('pending');
  });

  test('accepts fresh NPPES over STALE enrichment (CONTACT past 90d)', () => {
    const d = decideResolution(
      { fieldName: 'phone', currentSource: 'enrichment', incomingSource: 'nppes' },
      daysAgo(200),
      NOW
    );
    expect(d.action).toBe('accept_incoming');
  });

  test('keeps FRESH enrichment over incoming NPPES (CONTACT within 90d)', () => {
    const d = decideResolution(
      { fieldName: 'phone', currentSource: 'enrichment', incomingSource: 'nppes' },
      daysAgo(10),
      NOW
    );
    expect(d.action).toBe('keep_current');
  });

  test('LOCATION fields use the longer 180d threshold', () => {
    // zip_code is a LOCATION fact: 100 days is fresh, 200 days is stale.
    expect(
      decideResolution(
        { fieldName: 'zip_code', currentSource: 'enrichment', incomingSource: 'nppes' },
        daysAgo(100),
        NOW
      ).action
    ).toBe('keep_current');
    expect(
      decideResolution(
        { fieldName: 'zip_code', currentSource: 'enrichment', incomingSource: 'nppes' },
        daysAgo(200),
        NOW
      ).action
    ).toBe('accept_incoming');
  });

  test('user_verification is never overridden by a stale-enrichment rule (different sources)', () => {
    // current user_verification (100) > incoming enrichment (60): not the
    // nppes-vs-enrichment case; fresh current is kept.
    const d = decideResolution(
      { fieldName: 'phone', currentSource: 'user_verification', incomingSource: 'enrichment' },
      daysAgo(10),
      NOW
    );
    expect(d.action).toBe('keep_current');
  });
});

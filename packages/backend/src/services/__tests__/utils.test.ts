import { normalizeCityName, deriveNpiStatus } from '../utils';

describe('normalizeCityName', () => {
  test('title-cases a simple lowercase city', () => {
    expect(normalizeCityName('brooklyn')).toBe('Brooklyn');
  });

  test('normalizes all-caps to title case', () => {
    expect(normalizeCityName('NEW YORK')).toBe('New York');
  });

  test('collapses internal whitespace', () => {
    expect(normalizeCityName('new   york')).toBe('New York');
  });

  test('strips a trailing 2-letter state code after a comma', () => {
    expect(normalizeCityName('Brooklyn, NY')).toBe('Brooklyn');
    expect(normalizeCityName('Birmingham,al')).toBe('Birmingham');
  });

  test('strips a trailing comma with no state', () => {
    expect(normalizeCityName('Birmingham,')).toBe('Birmingham');
  });

  test('strips a spelled-out trailing state name', () => {
    expect(normalizeCityName('New York, New York')).toBe('New York');
  });

  test('strips an appended ZIP code', () => {
    expect(normalizeCityName('Staten Island 10301')).toBe('Staten Island');
    expect(normalizeCityName('Bronx, NY 10451')).toBe('Bronx');
  });

  test('collapses case + punctuation variants to one canonical value', () => {
    const variants = ['NEW YORK', 'New York, NY', 'new york', 'New York 10001', 'New York,'];
    const normalized = new Set(variants.map(normalizeCityName));
    expect(normalized.size).toBe(1);
    expect([...normalized][0]).toBe('New York');
  });

  test('preserves a real city name that is not followed by a state token', () => {
    expect(normalizeCityName('New York')).toBe('New York');
    expect(normalizeCityName('Los Angeles')).toBe('Los Angeles');
  });

  test('does not strip an embedded two-letter word that is not a trailing state', () => {
    // "Mc" here is part of the name, not a trailing ", ST" token.
    expect(normalizeCityName('McKinney')).toBe('Mckinney');
  });

  test('returns empty string for empty/whitespace input', () => {
    expect(normalizeCityName('')).toBe('');
    expect(normalizeCityName('   ')).toBe('');
  });
});

describe('deriveNpiStatus', () => {
  test('ACTIVE when no deactivation date', () => {
    expect(deriveNpiStatus(null, null)).toBe('ACTIVE');
    expect(deriveNpiStatus('', '')).toBe('ACTIVE');
    expect(deriveNpiStatus(undefined, undefined)).toBe('ACTIVE');
  });

  test('DEACTIVATED when a deactivation date is present and there is no reactivation', () => {
    expect(deriveNpiStatus('2020-01-01', null)).toBe('DEACTIVATED');
    // legacy non-date sentinel still counts as deactivated
    expect(deriveNpiStatus('deactivated', null)).toBe('DEACTIVATED');
  });

  test('ACTIVE when a reactivation date is present (reactivation post-dates deactivation)', () => {
    expect(deriveNpiStatus('2020-01-01', '2021-06-01')).toBe('ACTIVE');
  });

  test('treats whitespace-only dates as empty', () => {
    expect(deriveNpiStatus('   ', null)).toBe('ACTIVE');
    expect(deriveNpiStatus('2020-01-01', '   ')).toBe('DEACTIVATED');
  });
});

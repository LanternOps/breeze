import { describe, expect, it } from 'vitest';
import { expiryLabel, remainingFraction, requestedAtLabel, spokenExpiryLabel } from './approvalTime';

const NOW = Date.parse('2026-08-12T15:00:00Z'); // 11:00 in New York, see vitest.config.ts
const at = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;
const H = 60 * MIN;

describe('expiryLabel: the words of the approvals page on the web', () => {
  it.each([
    [20_000, 'Expires in under a minute', 'Expires in under a minute'],
    [MIN, 'Expires in 1 min', 'Expires in 1 minute'],
    [12 * MIN + 30_000, 'Expires in 12 min', 'Expires in 12 minutes'],
    [89 * MIN, 'Expires in 89 min', 'Expires in 89 minutes'],
    [90 * MIN, 'Expires in 1 h', 'Expires in 1 hour'],
    [47 * H, 'Expires in 47 h', 'Expires in 47 hours'],
    [48 * H, 'Expires in 2 days', 'Expires in 2 days'],
    [0, 'Expired', 'Expired'],
    [-MIN, 'Expired', 'Expired'],
  ])('%d ms', (ms, label, spoken) => {
    expect(expiryLabel(at(ms), NOW)).toBe(label);
    expect(spokenExpiryLabel(at(ms), NOW)).toBe(spoken);
  });
});

describe('remainingFraction: the ring measures the whole window, not the time since the page opened', () => {
  it('is what is left of the window', () => {
    expect(remainingFraction(at(-9 * MIN), at(MIN), NOW)).toBeCloseTo(0.1);
    expect(remainingFraction(at(0), at(MIN), NOW)).toBe(1);
  });
  it('stays between 0 and 1', () => {
    expect(remainingFraction(at(-MIN), at(-1), NOW)).toBe(0);
    expect(remainingFraction(at(MIN), at(2 * MIN), NOW)).toBe(1);
    expect(remainingFraction('nonsense', at(MIN), NOW)).toBe(0);
  });
});

describe('requestedAtLabel', () => {
  it('shows only the time today', () => {
    expect(requestedAtLabel('2026-08-12T07:12:00Z', NOW)).toMatch(/^3:12\sAM$/);
  });
  it('puts the date beside the time on any other day, by the local calendar', () => {
    expect(requestedAtLabel('2026-08-12T03:12:00Z', NOW)).toMatch(/^Aug 11, 11:12\sPM$/);
  });
  it('adds the year when it is another one', () => {
    expect(requestedAtLabel('2025-12-31T17:00:00Z', NOW)).toMatch(/^Dec 31, 2025, 12:00\sPM$/);
  });
  it('shows nothing for a time it cannot read', () => {
    expect(requestedAtLabel('nonsense', NOW)).toBe('');
  });
});

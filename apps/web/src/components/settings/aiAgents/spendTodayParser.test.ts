import { describe, expect, it } from 'vitest';
import { parseSpendToday } from './spendTodayParser';

// #12950 — GET /ai/agents rows carry `spendToday`; the page casts the body, so
// this parser is what stands between a wire change and a wrong number.
describe('parseSpendToday', () => {
  const entry = {
    orgId: 'org-1', orgName: 'Org A', totalCents: 57,
    byShare: { verdict: 15, alert_triage: 25, assessment: 7, other: 10 },
  };

  it('keeps a well-formed entry, every share included', () => {
    expect(parseSpendToday([entry])).toEqual([entry]);
  });

  it('is undefined when the server did not report the field (an older API)', () => {
    expect(parseSpendToday(undefined)).toBeUndefined();
    expect(parseSpendToday(null)).toBeUndefined();
    expect(parseSpendToday({})).toBeUndefined();
  });

  it('is empty when nothing was spent', () => {
    expect(parseSpendToday([])).toEqual([]);
  });

  it('drops an entry it cannot read rather than showing a wrong number', () => {
    expect(parseSpendToday([
      entry,
      { ...entry, orgId: 7 },
      { ...entry, totalCents: '57' },
      { ...entry, byShare: null },
      { ...entry, byShare: { ...entry.byShare, alert_triage: 'x' } },
      'nonsense',
    ])).toEqual([entry]);
  });

  it('reads a share the server left out as zero', () => {
    const { assessment: _omitted, ...partial } = entry.byShare;
    expect(parseSpendToday([{ ...entry, byShare: partial }])).toEqual([
      { ...entry, byShare: { ...entry.byShare, assessment: 0 } },
    ]);
  });
});

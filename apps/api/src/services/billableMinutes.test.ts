import { describe, expect, it } from 'vitest';
import { computeBillableMinutes } from './billableMinutes';
import { BILLABLE_MINUTES_GRID } from './billableMinutes.fixtures';

describe('computeBillableMinutes', () => {
  for (const row of BILLABLE_MINUTES_GRID) {
    it(row.name, () => {
      expect(
        computeBillableMinutes({
          durationMinutes: row.durationMinutes,
          minimumMinutes: row.minimumMinutes,
          roundingIncrementMinutes: row.roundingIncrementMinutes,
        })
      ).toBe(row.expected);
    });
  }

  it('never returns a non-integer even with an awkward increment', () => {
    const out = computeBillableMinutes({ durationMinutes: 100, minimumMinutes: null, roundingIncrementMinutes: 7 });
    expect(out).toBe(105);
    expect(Number.isInteger(out)).toBe(true);
  });
});

/**
 * NOT a regression test — it documents the contract #4547 must implement.
 *
 * Block hours are unbuilt, so there is no drawdown code to exercise: the
 * helpers below are defined in this file and asserted against themselves, and
 * they will keep passing however `src/` changes. They are here so the decision
 * is written down where the person building #4547 will read it, and the name
 * says so plainly rather than leaving a future reader to believe drawdown is
 * covered by a test. When #4547 lands, these move onto its real function.
 */
describe('block hours (#4547 §5): the contract W03 hands forward — documentation, not coverage', () => {
  const drawdownMinutes = (r: { durationMinutes: number | null; billableMinutes: number | null }) =>
    (r.billableMinutes ?? r.durationMinutes) ?? 0;

  it('a block draws the BILLED quantity, so a 1 h minimum consumes an hour', () => {
    expect(drawdownMinutes({ durationMinutes: 20, billableMinutes: 60 })).toBe(60);
  });

  it('a pre-feature entry draws its actual duration', () => {
    expect(drawdownMinutes({ durationMinutes: 30, billableMinutes: null })).toBe(30);
  });

  it('INCLUDED hours never draw a block: they are born billing_status=contract, so they never reach drawdown', () => {
    // §5, decision 3 (closed 2026-09-19). "Included" means covered by the flat
    // fee; block eligibility requires a not_billed entry. This assertion pins
    // the ELIGIBILITY predicate, which is the thing that keeps them out — the
    // minute count above is irrelevant if the row is never a candidate.
    const isBlockEligible = (r: { billingStatus: string; isBillable: boolean }) =>
      r.isBillable && r.billingStatus === 'not_billed';
    expect(isBlockEligible({ billingStatus: 'contract', isBillable: true })).toBe(false);
    expect(isBlockEligible({ billingStatus: 'not_billed', isBillable: true })).toBe(true);
  });
});

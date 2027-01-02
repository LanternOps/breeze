// The grid is the contract. billableMinutes.test.ts runs it through the
// function; billableMinutesAgreement.integration.test.ts replays the same table
// through Postgres and through the CHECK constraint.
export const BILLABLE_MINUTES_GRID: Array<{
  name: string;
  durationMinutes: number | null;
  minimumMinutes: number | null;
  roundingIncrementMinutes: number | null;
  expected: number | null;
}> = [
  { name: 'no terms at all → actual duration', durationMinutes: 37, minimumMinutes: null, roundingIncrementMinutes: null, expected: 37 },
  { name: 'running timer → null', durationMinutes: null, minimumMinutes: 60, roundingIncrementMinutes: 15, expected: null },
  { name: 'rounding only, exact multiple stays put', durationMinutes: 30, minimumMinutes: null, roundingIncrementMinutes: 15, expected: 30 },
  { name: 'rounding only, rounds UP never down', durationMinutes: 31, minimumMinutes: null, roundingIncrementMinutes: 15, expected: 45 },
  { name: 'rounding only, one minute rounds to a full block', durationMinutes: 1, minimumMinutes: null, roundingIncrementMinutes: 15, expected: 15 },
  { name: 'zero-minute entry with rounding stays zero', durationMinutes: 0, minimumMinutes: null, roundingIncrementMinutes: 15, expected: 0 },
  { name: 'minimum only, below the floor', durationMinutes: 20, minimumMinutes: 60, roundingIncrementMinutes: null, expected: 60 },
  { name: 'minimum only, above the floor', durationMinutes: 75, minimumMinutes: 60, roundingIncrementMinutes: null, expected: 75 },
  { name: 'minimum wins over rounding', durationMinutes: 20, minimumMinutes: 60, roundingIncrementMinutes: 15, expected: 60 },
  { name: 'rounding wins over minimum', durationMinutes: 61, minimumMinutes: 60, roundingIncrementMinutes: 15, expected: 75 },
  { name: 'they tie', durationMinutes: 55, minimumMinutes: 60, roundingIncrementMinutes: 60, expected: 60 },
  { name: 'increment 0 is treated as no rounding, not a divide by zero', durationMinutes: 37, minimumMinutes: null, roundingIncrementMinutes: 0, expected: 37 },
  { name: 'minimum 0 is not a floor', durationMinutes: 7, minimumMinutes: 0, roundingIncrementMinutes: null, expected: 7 },
  { name: 'increment 1 is a no-op', durationMinutes: 37, minimumMinutes: null, roundingIncrementMinutes: 1, expected: 37 },
  { name: 'increment 480 (the §4.2 ceiling)', durationMinutes: 1, minimumMinutes: null, roundingIncrementMinutes: 480, expected: 480 },
  { name: 'long entry, 6-minute increment', durationMinutes: 487, minimumMinutes: null, roundingIncrementMinutes: 6, expected: 492 },
];

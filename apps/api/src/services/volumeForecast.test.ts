import { describe, expect, it } from 'vitest';
import type { VolumeForecast, VolumeForecastState } from '@breeze/shared';
import {
  FORECAST_LOOKBACK_DAYS,
  LAG_TOLERANCE_DAYS,
  MAX_HORIZON_DAYS,
  MIN_WEEKLY_DIFFS,
  RECENT_MIN_DIFFS,
  RECENT_WINDOW_DAYS,
  STALE_AFTER_DAYS,
  TREND_SIGNAL_RATIO,
  WEEK_LAG_DAYS,
  addDays,
  daysBetween,
  forecastVolume,
  quantile,
  weeklyRates,
  type ForecastInput,
  type ForecastPoint,
} from './volumeForecast';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

const GiB = 2 ** 30;
const TODAY = '2026-12-03'; // a Thursday

interface SeriesOptions {
  days?: number;
  endDaysAgo?: number;
  start: number;
  slope?: number;
  noise?: number;
  saw?: number;
  steps?: Array<{ daysAgo: number; GiB: number }>;
  spike?: { daysAgo: number; GiB: number };
  weekdaysOnly?: boolean;
  stopDaysAgo?: number;
}

/**
 * The plan's corpus generator. Day i = 0..days−1 is `days − 1 − i + endDaysAgo`
 * days before TODAY; space in use is in GiB before rounding to bytes.
 */
function series(o: SeriesOptions): ForecastPoint[] {
  const days = o.days ?? 90;
  const endDaysAgo = o.endDaysAgo ?? 1;
  const stopIndex = o.stopDaysAgo === undefined ? undefined : days - 1 - (o.stopDaysAgo - endDaysAgo);
  const out: ForecastPoint[] = [];
  for (let i = 0; i < days; i++) {
    const daysAgo = endDaysAgo + days - 1 - i;
    const day = addDays(TODAY, -daysAgo);
    if (o.weekdaysOnly) {
      const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
    }
    let gib = o.start
      + (o.slope ?? 0) * Math.min(i, stopIndex ?? i)
      + (o.noise ?? 0) * Math.sin(2.3 * i)
      + (o.saw ?? 0) * ((i % 7) / 6);
    for (const step of o.steps ?? []) if (daysAgo <= step.daysAgo) gib += step.GiB;
    if (o.spike && daysAgo === o.spike.daysAgo) gib += o.spike.GiB;
    out.push({ day, inUseBytes: Math.round(gib * GiB), estimated: false });
  }
  return out;
}

/** totalBytes 500 GiB and freeBytes = total − last in use, unless overridden. */
function input(points: ForecastPoint[], over: Partial<Omit<ForecastInput, 'points'>> = {}): ForecastInput {
  const totalBytes = over.totalBytes ?? 500 * GiB;
  const last = points[points.length - 1];
  const freeBytes = over.freeBytes ?? totalBytes - (last ? last.inUseBytes : 0);
  return { points, totalBytes, freeBytes, today: over.today ?? TODAY };
}

/**
 * Alternating weeks: weeks 0–2 of every 5 gain 35 GiB, weeks 3–4 lose 21 GiB,
 * linear within the week, from 200 GiB over the usual 90 completed days.
 */
function alternatingWeeks(sign: 1 | -1 = 1, start = 200): ForecastPoint[] {
  const out: ForecastPoint[] = [];
  let gib = start;
  for (let i = 0; i < 90; i++) {
    out.push({ day: addDays(TODAY, -(90 - i)), inUseBytes: Math.round(gib * GiB), estimated: false });
    gib += sign * (Math.floor(i / 7) % 5 < 3 ? 5 : -3);
  }
  return out;
}

interface Expected {
  state: VolumeForecastState;
  paceGiB: number | null;
  /** Absolute bound on |pace| in GiB/day instead of an exact pace. */
  paceAbsBelow?: number;
  projectedFullOn?: string | null;
  earliestFullOn?: string | null;
  latestFullOn?: string | null;
  basisDays?: number;
  needGiB1y?: number;
  needGiB3y?: number;
  daysUntilTrend?: number | null;
}

interface CorpusCase { name: string; input: ForecastInput; expected: Expected }

const NO_DATES = { projectedFullOn: null, earliestFullOn: null, latestFullOn: null } as const;

const CORPUS: CorpusCase[] = [
  {
    name: '1 steady growth',
    input: input(series({ start: 200, slope: 1 })),
    expected: {
      state: 'growing', paceGiB: 1,
      projectedFullOn: '2027-07-02', earliestFullOn: '2027-07-02', latestFullOn: '2027-07-02',
      needGiB1y: 654, needGiB3y: 1384, basisDays: 90, daysUntilTrend: null,
    },
  },
  {
    name: '2 flat',
    input: input(series({ start: 300 })),
    expected: { state: 'stable', paceGiB: 0, ...NO_DATES, needGiB1y: 300, needGiB3y: 300 },
  },
  {
    name: '3a flat with daily noise',
    input: input(series({ start: 300, noise: 1 })),
    expected: { state: 'stable', paceGiB: null, paceAbsBelow: 0.05, ...NO_DATES },
  },
  {
    name: '3b flat with daily noise, 10 GiB free',
    input: input(series({ start: 490, noise: 1 })),
    expected: { state: 'stable', paceGiB: null, paceAbsBelow: 0.05, ...NO_DATES },
  },
  {
    name: '4 weekly sawtooth, rising envelope',
    input: input(series({ start: 300, slope: 0.5, saw: 6 })),
    expected: { state: 'growing', paceGiB: 0.5, projectedFullOn: '2027-09-30' },
  },
  {
    name: '5 growth with a cleanup step 10 days ago',
    input: input(series({ start: 200, slope: 1, steps: [{ daysAgo: 10, GiB: -40 }] })),
    expected: { state: 'growing', paceGiB: 1, projectedFullOn: '2027-08-11' },
  },
  {
    name: '6 growth with a one-day 30% copy',
    input: input(series({ start: 200, slope: 1, spike: { daysAgo: 20, GiB: 150 } })),
    expected: { state: 'growing', paceGiB: 1, projectedFullOn: '2027-07-02' },
  },
  {
    // In-use is continuous across the resize; only the current total and free matter.
    name: '7 resize mid-window (250 GiB before 45 days ago, 500 GiB now)',
    input: input(series({ start: 150, slope: 0.5 }), { totalBytes: 500 * GiB, freeBytes: Math.round(305.5 * GiB) }),
    expected: { state: 'growing', paceGiB: 0.5, projectedFullOn: '2028-08-05' },
  },
  {
    name: '8 laptop with weekend gaps',
    input: input(series({ start: 200, slope: 1, weekdaysOnly: true })),
    expected: { state: 'growing', paceGiB: 1, projectedFullOn: '2027-07-02', basisDays: 64 },
  },
  {
    name: '9 ten days of data',
    input: input(series({ days: 10, start: 200, slope: 1 })),
    expected: {
      state: 'insufficient_history', paceGiB: null, ...NO_DATES, daysUntilTrend: 9, basisDays: 10,
    },
  },
  {
    name: '10 growth that stopped a month ago',
    input: input(series({ start: 200, slope: 1, stopDaysAgo: 30 })),
    expected: {
      state: 'variable', paceGiB: 1, projectedFullOn: null, earliestFullOn: '2027-07-31', latestFullOn: null,
    },
  },
  {
    name: '11 shrinking',
    input: input(series({ start: 300, slope: -0.5 })),
    expected: { state: 'stable', paceGiB: -0.5, ...NO_DATES, needGiB1y: 255.5, needGiB3y: 255.5 },
  },
  {
    name: '12 no data for 10 days',
    input: input(series({ days: 80, endDaysAgo: 11, start: 200, slope: 1 })),
    expected: { state: 'stale', paceGiB: null, ...NO_DATES, basisDays: 80, daysUntilTrend: null },
  },
  {
    name: 'full now (free 0)',
    input: input(series({ start: 410, slope: 1 }), { freeBytes: 0 }),
    expected: {
      state: 'growing', paceGiB: 1, projectedFullOn: TODAY, earliestFullOn: TODAY, needGiB1y: 865,
    },
  },
  {
    name: 'full now (free reported as −1 GiB)',
    input: input(series({ start: 410, slope: 1 }), { freeBytes: -1 * GiB }),
    expected: { state: 'growing', paceGiB: 1, projectedFullOn: TODAY, earliestFullOn: TODAY },
  },
  {
    name: 'alternating weeks',
    input: input(alternatingWeeks(), { totalBytes: 600 * GiB }),
    expected: { state: 'variable', paceGiB: 5, projectedFullOn: null, earliestFullOn: '2027-01-06' },
  },
  {
    name: 'no points',
    input: input([]),
    expected: {
      state: 'insufficient_history', paceGiB: null, ...NO_DATES, daysUntilTrend: 19, basisDays: 0,
    },
  },
];

function expectFinite(f: VolumeForecast): void {
  for (const k of ['paceBytesPerDay', 'basisDays', 'needBytes1y', 'needBytes3y', 'daysUntilTrend'] as const) {
    const v = f[k];
    if (v !== null) expect(Number.isFinite(v), `${k} = ${v}`).toBe(true);
  }
  for (const k of ['projectedFullOn', 'earliestFullOn', 'latestFullOn'] as const) {
    const v = f[k];
    if (v !== null) expect(v, k).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }
  // JSON.stringify(Infinity) is null: a round trip must not change anything.
  expect(JSON.parse(JSON.stringify(f))).toEqual(f);
}

describe('forecastVolume: shape corpus (spec §8.5)', () => {
  it.each(CORPUS)('$name', ({ input: inp, expected }) => {
    const f = forecastVolume(inp);
    expect(f.state).toBe(expected.state);
    if (expected.paceAbsBelow !== undefined) {
      expect(f.paceBytesPerDay).not.toBeNull();
      expect(Math.abs(f.paceBytesPerDay! / GiB)).toBeLessThan(expected.paceAbsBelow);
    } else if (expected.paceGiB === null) {
      expect(f.paceBytesPerDay).toBeNull();
    } else {
      expect(f.paceBytesPerDay! / GiB).toBeCloseTo(expected.paceGiB, 2);
    }
    for (const k of ['projectedFullOn', 'earliestFullOn', 'latestFullOn'] as const) {
      if (expected[k] === null) expect(f[k], k).toBeNull();
      else if (expected[k]) {
        expect(f[k], k).not.toBeNull();
        expect(Math.abs(daysBetween(expected[k]!, f[k]!)), `${k} ${f[k]} vs ${expected[k]}`).toBeLessThanOrEqual(1);
      }
    }
    if (expected.basisDays !== undefined) expect(f.basisDays).toBe(expected.basisDays);
    if (expected.daysUntilTrend !== undefined) expect(f.daysUntilTrend).toBe(expected.daysUntilTrend);
    if (expected.needGiB1y !== undefined) expect(f.needBytes1y! / GiB).toBeCloseTo(expected.needGiB1y, 2);
    if (expected.needGiB3y !== undefined) expect(f.needBytes3y! / GiB).toBeCloseTo(expected.needGiB3y, 2);
  });

  it('projectedFullOn is set only for growing; variable carries earliestFullOn alone', () => {
    for (const { input: inp } of CORPUS) {
      const f = forecastVolume(inp);
      if (f.state !== 'growing') expect(f.projectedFullOn).toBeNull();
      if (f.state === 'variable') expect(f.latestFullOn).toBeNull();
      if (f.state === 'insufficient_history' || f.state === 'stale') {
        expect(f).toMatchObject({ paceBytesPerDay: null, needBytes1y: null, needBytes3y: null });
      }
      if (f.state !== 'insufficient_history') expect(f.daysUntilTrend).toBeNull();
    }
  });
});

describe('forecastVolume: every numeric output is finite or null', () => {
  it('across the corpus', () => {
    for (const { input: inp } of CORPUS) expectFinite(forecastVolume(inp));
  });

  it('zero pace', () => {
    const f = forecastVolume(input(series({ start: 300 })));
    expect(f.paceBytesPerDay).toBe(0);
    expectFinite(f);
  });

  it('zero free space, with a flat and a growing volume', () => {
    expectFinite(forecastVolume(input(series({ start: 300 }), { freeBytes: 0 })));
    const growing = forecastVolume(input(series({ start: 300, slope: 1 }), { freeBytes: 0 }));
    expect(growing.projectedFullOn).toBe(TODAY);
    expectFinite(growing);
  });

  it('zero total and zero free', () => {
    expectFinite(forecastVolume(input(series({ start: 0 }), { totalBytes: 0, freeBytes: 0 })));
  });

  it('a single point', () => {
    const f = forecastVolume(input([{ day: addDays(TODAY, -1), inUseBytes: 10 * GiB, estimated: false }]));
    expect(f.state).toBe('insufficient_history');
    expect(f.basisDays).toBe(1);
    // 13 more weekly differences after the first, which needs a 5-day span: 13 + 5.
    expect(f.daysUntilTrend).toBe(18);
    expectFinite(f);
  });

  it('an empty input', () => {
    const f = forecastVolume({ points: [], totalBytes: 0, freeBytes: 0, today: TODAY });
    expect(f).toEqual({
      state: 'insufficient_history', paceBytesPerDay: null, projectedFullOn: null, earliestFullOn: null,
      latestFullOn: null, basisDays: 0, usesEstimatedHistory: false, needBytes1y: null, needBytes3y: null,
      daysUntilTrend: MIN_WEEKLY_DIFFS + WEEK_LAG_DAYS - LAG_TOLERANCE_DAYS,
    });
    expectFinite(f);
  });
});

describe('weeklyRates', () => {
  const at = (daysAgo: number, gib: number): ForecastPoint =>
    ({ day: addDays(TODAY, -daysAgo), inUseBytes: gib * GiB, estimated: false });

  it('pairs on the exact 7-day lag first, then the closer of 6 and 8, never 10', () => {
    // −20 → −13 is an exact 7. −5 has −11 (gap 6) and −13 (gap 8) but no −12: the tie goes to 6.
    const rates = weeklyRates([at(20, 100), at(13, 114), at(11, 130), at(5, 160)], TODAY);
    const byDay = new Map(rates.map((r) => [r.day, r.rate / GiB]));
    expect(byDay.get(addDays(TODAY, -13))).toBeCloseTo(14 / 7, 9);
    expect(byDay.get(addDays(TODAY, -5))).toBeCloseTo(30 / 6, 9);
    // −11 → −20 is a gap of 9: inside the tolerance, divided by the real gap.
    expect(byDay.get(addDays(TODAY, -11))).toBeCloseTo(30 / 9, 9);
    expect(rates.map((r) => r.day)).toEqual([-13, -11, -5].map((d) => addDays(TODAY, d)));

    // With −12 present at the exact lag, the exact lag wins over 6 and 8.
    const exact = weeklyRates([at(13, 100), at(12, 107), at(11, 200), at(5, 121)], TODAY);
    expect(new Map(exact.map((r) => [r.day, r.rate / GiB])).get(addDays(TODAY, -5))).toBeCloseTo(14 / 7, 9);

    // A gap of 10 is outside 7 ± 2: no rate at all.
    expect(weeklyRates([at(15, 100), at(5, 110)], TODAY)).toEqual([]);
    // Neither is 4.
    expect(weeklyRates([at(9, 100), at(5, 110)], TODAY)).toEqual([]);
  });

  it('ignores today, future days and days older than the lookback', () => {
    const base = series({ start: 200, slope: 1 });
    const withExtras = [
      ...base,
      { day: TODAY, inUseBytes: 1024 * GiB, estimated: false },
      { day: addDays(TODAY, 3), inUseBytes: 2048 * GiB, estimated: false },
      { day: addDays(TODAY, -(FORECAST_LOOKBACK_DAYS + 1)), inUseBytes: 0, estimated: false },
    ];
    expect(weeklyRates(withExtras, TODAY)).toEqual(weeklyRates(base, TODAY));
  });

  it('accepts unsorted input and keeps the first point of a duplicated day', () => {
    const base = series({ start: 200, slope: 1, days: 30 });
    const shuffled = [...base].reverse();
    expect(weeklyRates(shuffled, TODAY)).toEqual(weeklyRates(base, TODAY));
    const dup = [...base, { ...base[10]!, inUseBytes: 999 * GiB }];
    expect(weeklyRates(dup, TODAY)).toEqual(weeklyRates(base, TODAY));
  });
});

describe('forecastVolume: inputs it must ignore or respect', () => {
  it('ignores today, future days and days older than 90 for rates, but an old point still makes the volume stale', () => {
    const old = forecastVolume(input([{ day: addDays(TODAY, -100), inUseBytes: 10 * GiB, estimated: false }]));
    expect(old.state).toBe('stale');
    expect(old.basisDays).toBe(0);

    const base = input(series({ start: 200, slope: 1 }));
    const withToday = {
      ...base,
      points: [...base.points, { day: TODAY, inUseBytes: base.points.at(-1)!.inUseBytes + 1024 * GiB, estimated: false }],
    };
    expect(forecastVolume(withToday)).toEqual(forecastVolume(base));

    const withFuture = {
      ...base,
      points: [...base.points, { day: addDays(TODAY, 5), inUseBytes: 0, estimated: false }],
    };
    expect(forecastVolume(withFuture)).toEqual(forecastVolume(base));
  });

  it('a volume observed only today is treated as having no completed day', () => {
    const f = forecastVolume(input([{ day: TODAY, inUseBytes: 10 * GiB, estimated: false }]));
    expect(f).toMatchObject({ state: 'insufficient_history', basisDays: 0, daysUntilTrend: 19 });
  });

  it('a point dated today does not make a quiet volume fresh', () => {
    const quiet = series({ start: 200, slope: 1, endDaysAgo: 20 });
    const f = forecastVolume(input([...quiet, { day: TODAY, inUseBytes: 300 * GiB, estimated: false }]));
    expect(f.state).toBe('stale');
  });

  // Literal days, not the imported constant, so changing the constant turns this red.
  it('stale is decided on the last completed day: 7 days ago is fresh, 8 is stale', () => {
    const fresh = forecastVolume(input(series({ start: 200, slope: 1, endDaysAgo: 7 })));
    expect(fresh.state).toBe('growing');
    const stale = forecastVolume(input(series({ start: 200, slope: 1, endDaysAgo: 8 })));
    expect(stale.state).toBe('stale');
  });

  it('a volume already full projects today exactly, never a past day', () => {
    for (const freeBytes of [0, -1, -1 * GiB, -50 * GiB]) {
      const f = forecastVolume(input(series({ start: 410, slope: 1 }), { freeBytes }));
      expect(f.state).toBe('growing');
      expect(f.projectedFullOn, `free ${freeBytes}`).toBe(TODAY);
      expect(f.earliestFullOn, `free ${freeBytes}`).toBe(TODAY);
      expect(f.latestFullOn, `free ${freeBytes}`).toBe(TODAY);
      expectFinite(f);
    }
  });

  it('needBytes use the current total and free, not the last point', () => {
    // Last point says 289 GiB in use; the current numbers say 400 GiB.
    const f = forecastVolume(input(series({ start: 200, slope: 1 }), { totalBytes: 1000 * GiB, freeBytes: 600 * GiB }));
    expect(f.needBytes1y! / GiB).toBeCloseTo(400 + 365, 6);
    expect(f.needBytes3y! / GiB).toBeCloseTo(400 + 1095, 6);
    expect(Number.isInteger(f.needBytes1y)).toBe(true);
    // ...and the date comes from current free space: 600 days at 1 GiB/day.
    expect(daysBetween(TODAY, f.projectedFullOn!)).toBe(600);
  });

  it('usesEstimatedHistory follows any estimated point inside the window', () => {
    const pts = series({ start: 200, slope: 1 });
    expect(forecastVolume(input(pts)).usesEstimatedHistory).toBe(false);
    const est = pts.map((p, i) => (i === 5 ? { ...p, estimated: true } : p));
    expect(forecastVolume(input(est)).usesEstimatedHistory).toBe(true);
    // An estimated point older than the window does not count.
    const older = [{ day: addDays(TODAY, -120), inUseBytes: 0, estimated: true }, ...pts];
    expect(forecastVolume(input(older)).usesEstimatedHistory).toBe(false);
  });

  it(`a growing pace that fills beyond ${MAX_HORIZON_DAYS} days is stable`, () => {
    // 0.1 GiB/day with 300 GiB free fills in ~3,000 days.
    const f = forecastVolume(input(series({ start: 100, slope: 0.1 }), { totalBytes: 410 * GiB }));
    expect(f.state).toBe('stable');
    expect(f.paceBytesPerDay! / GiB).toBeCloseTo(0.1, 6);
    expect(f.projectedFullOn).toBeNull();
  });

  it('latestFullOn is null when the slow pace never fills (P5)', () => {
    // Flat for the first 35 days, then 1 GiB/day: 30 of 85 weekly changes are 0, so p25 = 0.
    const pts = series({ start: 200 }).map((p, i) => ({ ...p, inUseBytes: (200 + Math.max(0, i - 34)) * GiB }));
    const f = forecastVolume(input(pts));
    expect(f.state).toBe('growing');
    expect(f.projectedFullOn).not.toBeNull();
    expect(f.earliestFullOn).not.toBeNull();
    expect(f.latestFullOn).toBeNull();
  });

  it(`latestFullOn is null when the slow pace fills beyond ${MAX_HORIZON_DAYS} days (P5)`, () => {
    // 0.1 GiB/day for the first 31 days, then 1 GiB/day: p25 = 0.1, ~2,400 days for the 238 GiB free.
    const pts = series({ start: 200 }).map((p, i) => ({
      ...p,
      inUseBytes: Math.round((200 + 0.1 * Math.min(i, 30) + Math.max(0, i - 30)) * GiB),
    }));
    const f = forecastVolume(input(pts));
    expect(f.state).toBe('growing');
    expect(quantile(weeklyRates(pts, TODAY).map((r) => r.rate).sort((a, b) => a - b), 0.25) / GiB).toBeCloseTo(0.1, 6);
    expect(f.projectedFullOn).not.toBeNull();
    expect(f.latestFullOn).toBeNull();
  });
});

describe('review follow-ups: boundaries the corpus tolerance does not pin', () => {
  it('daysUntilTrend is exact: after that many more daily points the trend is available, one fewer it is not', () => {
    for (let n = 1; n <= 18; n++) {
      const d = forecastVolume(input(series({ days: n, start: 200, slope: 1 }))).daysUntilTrend!;
      expect(d, `n=${n}`).toBeGreaterThanOrEqual(1);
      const ready = forecastVolume(input(series({ days: n + d, start: 200, slope: 1 })));
      expect(ready.state, `n=${n}, +${d}`).toBe('growing');
      const notYet = forecastVolume(input(series({ days: n + d - 1, start: 200, slope: 1 })));
      expect(notYet.state, `n=${n}, +${d - 1}`).toBe('insufficient_history');
    }
  });

  it('dates floor the fractional days to full: 600.6 days at 1 GiB/day is today + 600', () => {
    const f = forecastVolume(input(series({ start: 200, slope: 1 }), { totalBytes: 1000 * GiB, freeBytes: Math.round(600.6 * GiB) }));
    expect(daysBetween(TODAY, f.projectedFullOn!)).toBe(600);
    expect(daysBetween(TODAY, f.earliestFullOn!)).toBe(600);
    const g = forecastVolume(input(series({ start: 200, slope: 1 }), { totalBytes: 1000 * GiB, freeBytes: Math.round(600.4 * GiB) }));
    expect(daysBetween(TODAY, g.projectedFullOn!)).toBe(600);
  });

  it('P1 needs a positive median: a crossing range around a falling median is stable', () => {
    const f = forecastVolume(input(alternatingWeeks(-1, 450), { totalBytes: 600 * GiB }));
    expect(f.paceBytesPerDay! / GiB).toBeCloseTo(-5, 6);
    expect(f.state).toBe('stable');
    expect(f.earliestFullOn).toBeNull();
  });

  it(`P2 needs ${RECENT_MIN_DIFFS} recent weekly changes: 6 falling ones leave the volume growing, 7 make it variable`, () => {
    // Daily growth from 90 to 30 days ago, then sparse points, each lower than the one before.
    const old = series({ days: 61, endDaysAgo: 30, start: 200, slope: 1 });
    const last = old[old.length - 1]!.inUseBytes;
    const sparse = (daysAgo: number[]) => daysAgo.map((a, k) =>
      ({ day: addDays(TODAY, -a), inUseBytes: last - (k + 1) * 5 * GiB, estimated: false }));
    const recentCount = (pts: ForecastPoint[]) =>
      weeklyRates(pts, TODAY).filter((r) => daysBetween(r.day, TODAY) <= 28).length;

    const six = [...old, ...sparse([28, 23, 18, 13, 8, 7])];
    expect(recentCount(six)).toBe(6);
    expect(forecastVolume(input(six)).state).toBe('growing');

    const seven = [...old, ...sparse([28, 23, 18, 13, 8, 7, 3])];
    expect(recentCount(seven)).toBe(7);
    expect(forecastVolume(input(seven)).state).toBe('variable');
  });

  it('usesEstimatedHistory and basisDays are reported for stale and insufficient_history too', () => {
    const est = (pts: ForecastPoint[]) => pts.map((p) => ({ ...p, estimated: true }));
    expect(forecastVolume(input(est(series({ days: 10, start: 200, slope: 1 })))))
      .toMatchObject({ state: 'insufficient_history', usesEstimatedHistory: true, basisDays: 10 });
    expect(forecastVolume(input(est(series({ days: 80, endDaysAgo: 11, start: 200, slope: 1 })))))
      .toMatchObject({ state: 'stale', usesEstimatedHistory: true, basisDays: 80 });
  });
});

describe('quantile', () => {
  it('interpolates linearly', () => {
    expect(quantile([0, 1, 2, 3], 0.25)).toBe(0.75);
    expect(quantile([0, 1, 2, 3], 0.5)).toBe(1.5);
    expect(quantile([5], 0.75)).toBe(5);
    expect(quantile([1, 2, 3, 4, 5], 0)).toBe(1);
    expect(quantile([1, 2, 3, 4, 5], 1)).toBe(5);
  });

  it('refuses an empty array or a q outside [0, 1] instead of returning NaN', () => {
    expect(() => quantile([], 0.5)).toThrow(RangeError);
    expect(() => quantile([1], 1.5)).toThrow(RangeError);
  });
});

describe('UTC day arithmetic', () => {
  it('adds and subtracts days across month, year and leap boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(daysBetween('2026-12-03', '2027-07-02')).toBe(211);
    expect(daysBetween('2027-07-02', '2026-12-03')).toBe(-211);
  });

  it('refuses a malformed day instead of producing NaN', () => {
    expect(() => addDays('2026-12-3', 1)).toThrow(RangeError);
    expect(() => daysBetween('not-a-day', TODAY)).toThrow(RangeError);
    expect(() => addDays('2026-02-30', 0)).toThrow(RangeError);
  });

  it.each(['Pacific/Pago_Pago', 'America/Los_Angeles', 'Pacific/Kiritimati'])(
    'gives the same days and forecast on a host in %s',
    (zone) => {
      const pts = series({ start: 200, slope: 1, weekdaysOnly: true });
      const utc = forecastVolume(input(pts));
      withHostTimeZone(zone, () => {
        expect(addDays('2026-12-03', 0)).toBe('2026-12-03');
        expect(addDays('2026-12-03', 1)).toBe('2026-12-04');
        // Across the US DST change in March.
        expect(addDays('2027-03-13', 1)).toBe('2027-03-14');
        expect(addDays('2027-03-14', 1)).toBe('2027-03-15');
        expect(daysBetween('2027-03-01', '2027-04-01')).toBe(31);
        expect(forecastVolume(input(pts))).toEqual(utc);
      });
    },
  );
});

describe('constants are the contract (C3)', () => {
  it('match the plan', () => {
    expect({
      FORECAST_LOOKBACK_DAYS, WEEK_LAG_DAYS, LAG_TOLERANCE_DAYS, MIN_WEEKLY_DIFFS, STALE_AFTER_DAYS,
      MAX_HORIZON_DAYS, RECENT_WINDOW_DAYS, RECENT_MIN_DIFFS, TREND_SIGNAL_RATIO,
    }).toEqual({
      FORECAST_LOOKBACK_DAYS: 90, WEEK_LAG_DAYS: 7, LAG_TOLERANCE_DAYS: 2, MIN_WEEKLY_DIFFS: 14,
      STALE_AFTER_DAYS: 7, MAX_HORIZON_DAYS: 1095, RECENT_WINDOW_DAYS: 28, RECENT_MIN_DIFFS: 7,
      TREND_SIGNAL_RATIO: 0.25,
    });
  });
});

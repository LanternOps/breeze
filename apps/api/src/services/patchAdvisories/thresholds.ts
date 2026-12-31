import { z } from 'zod';

/**
 * Instance advisory thresholds and switches (#14129, plan W4a Task 2, spec §9).
 *
 * Starting thresholds, to be calibrated against real candidates before automatic activation is
 * switched on (plan operator step O4):
 *   - `removes_app`: `missing` outcomes from at least 3 distinct eligible partners in the window;
 *   - `fails_to_install`: version's-fault failures from at least 5 distinct eligible partners and
 *     at least 50 devices, with at least 30% of attempting devices failing in each of 3 partners.
 * An eligible partner is at least 30 days old (see eligibility.ts); an advisory lasts 30 days
 * unless fresh evidence renews it.
 *
 * `PATCH_ADVISORY_THRESHOLDS` overrides any of these as a JSON object. Anything invalid falls back
 * to the defaults as a whole, with one warning per distinct value: a half-applied override is
 * harder to reason about than none.
 */

export const DEFAULT_ADVISORY_THRESHOLDS = {
  windowDays: 14,
  removesAppMinPartners: 3,
  failsMinPartners: 5,
  failsMinDevices: 50,
  failsMinRate: 0.3,
  failsRatePartners: 3,
  minPartnerAgeDays: 30,
  advisoryDays: 30,
} as const;

export type AdvisoryThresholds = { -readonly [K in keyof typeof DEFAULT_ADVISORY_THRESHOLDS]: number };

const count = (min: number) => z.number().int().min(min).max(100_000);

/**
 * Partner floors stay at 2 or more: an advisory is a signal from several partners, never one
 * (spec §11: nothing exists as an advisory below several distinct partners).
 */
const overrideSchema = z
  .object({
    windowDays: count(1).max(90),
    removesAppMinPartners: count(2),
    failsMinPartners: count(2),
    failsMinDevices: count(1),
    failsMinRate: z.number().gt(0).max(1),
    failsRatePartners: count(2),
    minPartnerAgeDays: count(0).max(3650),
    advisoryDays: count(1).max(365),
  })
  .partial()
  .strict();

const warned = new Set<string>();

function warnOnce(raw: string, why: string): void {
  if (warned.has(raw)) return;
  warned.add(raw);
  console.warn(`[patchAdvisories] PATCH_ADVISORY_THRESHOLDS is invalid (${why}); using the defaults`);
}

export type AdvisoryThresholdsResult = {
  thresholds: AdvisoryThresholds;
  /** False when `PATCH_ADVISORY_THRESHOLDS` is set but invalid (the defaults are in effect). */
  overrideValid: boolean;
};

/** Defaults merged with `PATCH_ADVISORY_THRESHOLDS`, and whether a set override was usable. Read per call. */
export function readAdvisoryThresholds(): AdvisoryThresholdsResult {
  const raw = process.env.PATCH_ADVISORY_THRESHOLDS?.trim();
  const defaults = (): AdvisoryThresholds => ({ ...DEFAULT_ADVISORY_THRESHOLDS });
  if (!raw) return { thresholds: defaults(), overrideValid: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnOnce(raw, 'not JSON');
    return { thresholds: defaults(), overrideValid: false };
  }
  const result = overrideSchema.safeParse(parsed);
  if (!result.success) {
    warnOnce(raw, result.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; '));
    return { thresholds: defaults(), overrideValid: false };
  }
  const merged: AdvisoryThresholds = { ...DEFAULT_ADVISORY_THRESHOLDS, ...result.data };
  // "≥ N rate partners" among "≥ M failing partners" is unmeetable as stated when N > M.
  if (merged.failsRatePartners > merged.failsMinPartners) {
    warnOnce(raw, 'failsRatePartners is greater than failsMinPartners');
    return { thresholds: defaults(), overrideValid: false };
  }
  return { thresholds: merged, overrideValid: true };
}

/** Defaults merged with `PATCH_ADVISORY_THRESHOLDS`. Read per call. */
export function advisoryThresholds(): AdvisoryThresholds {
  return readAdvisoryThresholds().thresholds;
}

/** `PATCH_ADVISORY_AUTO_ACTIVATE`: off unless `true` or `1` (any case). */
export function advisoryAutoActivate(): boolean {
  const v = process.env.PATCH_ADVISORY_AUTO_ACTIVATE?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/**
 * `PATCH_ADVISORY_AGGREGATION_ENABLED`: the aggregator's kill switch. Unset or empty = on;
 * `true` / `1` / `yes` / `on` = on; anything else = off. An unrecognised value turns it off (with one
 * warning): an operator reaching for a kill switch must never be left with it running.
 */
export function advisoryAggregationEnabled(): boolean {
  const raw = process.env.PATCH_ADVISORY_AGGREGATION_ENABLED?.trim();
  if (!raw) return true;
  const v = raw.toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (!(v === 'false' || v === '0' || v === 'no' || v === 'off') && !warned.has(`enabled:${raw}`)) {
    warned.add(`enabled:${raw}`);
    console.warn(`[patchAdvisories] PATCH_ADVISORY_AGGREGATION_ENABLED=${JSON.stringify(raw)} is not recognised; treating it as off`);
  }
  return false;
}

export function __resetAdvisoryThresholdWarningsForTests(): void {
  warned.clear();
}

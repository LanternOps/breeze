import type { AdvisoryThresholds } from './thresholds';
import type { PatchAdvisorySeverity } from '../../db/schema/patchAdvisories';

/**
 * The §9 decision for one (provider, package, version), over evidence the aggregator counted from
 * bound `install` rows of eligible partners in the window, each device and each partner once.
 * Pure; no database import.
 */
export type AdvisoryKeyEvidence = {
  /** Distinct eligible partners with a `missing` row. */
  missingPartners: number;
  /** Distinct eligible partners with a version's-fault failure. */
  failingPartners: number;
  /** Distinct devices with a version's-fault failure. */
  failingDevices: number;
  /** Per eligible partner that attempted the version: devices failing for the version's fault, devices attempting. */
  partnerAttempts: ReadonlyArray<{ failed: number; attempted: number }>;
};

/**
 * `failed / attempted >= rate`, without a floating-point miss at the boundary (3 of 10 at 30%).
 * No attempts never meets a rate.
 */
export function meetsFailureRate(p: { failed: number; attempted: number }, rate: number): boolean {
  if (p.attempted <= 0) return false;
  return p.failed / p.attempted >= rate - 1e-9;
}

/** `removes_app`, `fails_to_install`, or null. `removes_app` wins when both hold. */
export function decideAdvisory(e: AdvisoryKeyEvidence, t: AdvisoryThresholds): PatchAdvisorySeverity | null {
  if (e.missingPartners >= t.removesAppMinPartners) return 'removes_app';
  const partnersAtRate = e.partnerAttempts.filter((p) => meetsFailureRate(p, t.failsMinRate)).length;
  if (
    e.failingPartners >= t.failsMinPartners
    && e.failingDevices >= t.failsMinDevices
    && partnersAtRate >= t.failsRatePartners
  ) {
    return 'fails_to_install';
  }
  return null;
}

/**
 * What an audit baseline apply request covers.
 *
 * An apply request is approved by a second person and later consumed by the
 * apply step, which sends the baseline's settings to the target devices. The
 * request therefore records, at request time, everything that decides what the
 * devices receive (OS type, profile and settings) as a digest plus a readable
 * snapshot for the approver. The approve step and the apply step both call
 * `checkApplyRequestBaseline`, which refuses when the baseline no longer
 * matches what the request recorded. Editing a baseline is allowed; any open
 * request for it simply stops matching and has to be made again.
 *
 * Requests made before the digest existed carry none and are refused at both
 * steps (`not_recorded`); the requester submits a new one.
 */
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';

/** The baseline fields that decide what an apply sends to a device. */
export type BaselineApplyFields = {
  osType: string;
  profile: string;
  settings: unknown;
};

export type BaselineApplySnapshot = BaselineApplyFields & { name: string };

export type BaselineApplyRecord = {
  baselineDigest: string;
  baselineSnapshot: BaselineApplySnapshot;
};

export type BaselineMatch = 'matches' | 'changed' | 'not_recorded';

export type BaselineCheckResult =
  | { ok: true }
  | { ok: false; status: 409; code: 'BASELINE_CHANGED' | 'BASELINE_NOT_RECORDED'; error: string };

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/**
 * SHA-256 (hex) of the canonical form (the shared approval canonicalizer:
 * object keys sorted at every level) of the fields an apply sends.
 */
export function baselineApplyDigest(baseline: BaselineApplyFields): string {
  return computeArgumentDigest(canonicalizeArguments({
    osType: baseline.osType,
    profile: baseline.profile,
    settings: baseline.settings ?? {},
  }));
}

/** The fields an apply request stores about its baseline, taken at request time. */
export function baselineApplyRecord(baseline: BaselineApplySnapshot): BaselineApplyRecord {
  return {
    baselineDigest: baselineApplyDigest(baseline),
    baselineSnapshot: {
      name: baseline.name,
      osType: baseline.osType,
      profile: baseline.profile,
      settings: baseline.settings ?? {},
    },
  };
}

function recordedDigest(requestPayload: unknown): string | null {
  if (!requestPayload || typeof requestPayload !== 'object' || Array.isArray(requestPayload)) return null;
  const digest = (requestPayload as Record<string, unknown>).baselineDigest;
  return typeof digest === 'string' && DIGEST_PATTERN.test(digest) ? digest : null;
}

/** Whether the baseline as it is now still matches what the request recorded. */
export function applyRequestBaselineMatch(requestPayload: unknown, baseline: BaselineApplyFields): BaselineMatch {
  const recorded = recordedDigest(requestPayload);
  if (!recorded) return 'not_recorded';
  return recorded === baselineApplyDigest(baseline) ? 'matches' : 'changed';
}

/**
 * The one check the approve and apply steps share. Refuses (409) when the
 * baseline changed after the request was made, or when the request recorded
 * no baseline digest.
 */
export function checkApplyRequestBaseline(requestPayload: unknown, baseline: BaselineApplyFields): BaselineCheckResult {
  const match = applyRequestBaselineMatch(requestPayload, baseline);
  if (match === 'matches') return { ok: true };
  if (match === 'changed') {
    return {
      ok: false,
      status: 409,
      code: 'BASELINE_CHANGED',
      error: 'The baseline has changed since this apply request was made; submit a new apply request for the current settings',
    };
  }
  return {
    ok: false,
    status: 409,
    code: 'BASELINE_NOT_RECORDED',
    error: 'This apply request does not record the baseline settings it covers; submit a new apply request',
  };
}

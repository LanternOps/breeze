/**
 * The published bound on how long a readiness change can take to show
 * (docs/operations/health-probes.md). Invariant, enforced below:
 *
 *   cache TTL + database probe deadline <= 10 s
 *
 * The database probe deadline is READINESS_DB_PROBE_TIMEOUT_MULTIPLIER times
 * the probe timeout (#14533): both database probes run in one context (one
 * permit, select 1, then the read-only probe, then COMMIT) bounded by that
 * one deadline. Redis runs beside it under a single probe timeout, so the
 * database deadline is the longest wait. A verdict cached just before a change
 * lasts the TTL, and the evaluation after it answers within that deadline.
 */
export const READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS = 10_000;
/** The database probe context's deadline, in probe timeouts (#14533). */
export const READINESS_DB_PROBE_TIMEOUT_MULTIPLIER = 2;
/** 4 s since #14533 round 4, so the defaults keep the invariant: 4 + 2 x 3 = 10 s. */
export const DEFAULT_READINESS_CACHE_TTL_MS = 4_000;
export const DEFAULT_READINESS_PROBE_TIMEOUT_MS = 3_000;

type ReadinessTimingName =
  | 'READINESS_CACHE_TTL_MS'
  | 'READINESS_PROBE_TIMEOUT_MS';

function parseInteger(raw: string | undefined, fallback: number): number {
  if (!raw || !/^-?\d+$/u.test(raw.trim())) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function clamp(
  name: ReadinessTimingName,
  requested: number,
  minimum: number,
  maximum: number,
  onClamp?: (name: ReadinessTimingName, requested: number, effective: number) => void,
): number {
  const effective = Math.min(Math.max(requested, minimum), maximum);
  if (effective !== requested) onClamp?.(name, requested, effective);
  return effective;
}

export function resolveReadinessTiming(
  env: NodeJS.ProcessEnv,
  onClamp?: (name: ReadinessTimingName, requested: number, effective: number) => void,
): {
  ttlMs: number;
  probeTimeoutMs: number;
  /** READINESS_DB_PROBE_TIMEOUT_MULTIPLIER x probeTimeoutMs. */
  dbProbeDeadlineMs: number;
  transitionVisibilityThresholdMs: 10_000;
} {
  const requestedProbeTimeoutMs = parseInteger(
    env.READINESS_PROBE_TIMEOUT_MS,
    DEFAULT_READINESS_PROBE_TIMEOUT_MS,
  );
  const probeTimeoutMs = clamp(
    'READINESS_PROBE_TIMEOUT_MS',
    requestedProbeTimeoutMs,
    100,
    5_000,
    onClamp,
  );
  const requestedTtlMs = parseInteger(
    env.READINESS_CACHE_TTL_MS,
    DEFAULT_READINESS_CACHE_TTL_MS,
  );
  const dbProbeDeadlineMs = READINESS_DB_PROBE_TIMEOUT_MULTIPLIER * probeTimeoutMs;
  // The TTL gets what the database probe deadline leaves of the threshold
  // (none at a 5 s probe timeout: every evaluation then probes, single-flight).
  const ttlMs = clamp(
    'READINESS_CACHE_TTL_MS',
    requestedTtlMs,
    0,
    READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS - dbProbeDeadlineMs,
    onClamp,
  );

  return {
    ttlMs,
    probeTimeoutMs,
    dbProbeDeadlineMs,
    transitionVisibilityThresholdMs: READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS,
  };
}

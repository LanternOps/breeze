import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_READINESS_CACHE_TTL_MS,
  DEFAULT_READINESS_PROBE_TIMEOUT_MS,
  READINESS_DB_PROBE_TIMEOUT_MULTIPLIER,
  READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS,
  resolveReadinessTiming,
} from './readinessConfig';

describe('resolveReadinessTiming', () => {
  it('uses the documented defaults within the visibility threshold', () => {
    const timing = resolveReadinessTiming({});

    expect(timing).toEqual({
      ttlMs: DEFAULT_READINESS_CACHE_TTL_MS,
      probeTimeoutMs: DEFAULT_READINESS_PROBE_TIMEOUT_MS,
      dbProbeDeadlineMs: READINESS_DB_PROBE_TIMEOUT_MULTIPLIER * DEFAULT_READINESS_PROBE_TIMEOUT_MS,
      transitionVisibilityThresholdMs: READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS,
    });
    // #14533 round 4: the worst case is a cached verdict plus the database
    // probe context, whose deadline is twice the probe timeout. The defaults
    // fit without a clamp.
    expect(timing.ttlMs + timing.dbProbeDeadlineMs).toBeLessThanOrEqual(10_000);
    const onClamp = vi.fn();
    resolveReadinessTiming({}, onClamp);
    expect(onClamp).not.toHaveBeenCalled();
  });

  it('the database probe deadline is twice the probe timeout', () => {
    expect(READINESS_DB_PROBE_TIMEOUT_MULTIPLIER).toBe(2);
    expect(resolveReadinessTiming({ READINESS_PROBE_TIMEOUT_MS: '1500' }).dbProbeDeadlineMs).toBe(3_000);
  });

  it.each(
    [100, 1_000, 2_500, 3_000, 4_000, 4_999, 5_000, 5_001].flatMap((probe) =>
      [0, 1, 4_000, 5_000, 9_999, 99_999].map((ttl) => [probe, ttl] as const)),
  )('probe %i ms, TTL %i ms: TTL plus the database probe deadline stays within 10 s', (probe, ttl) => {
    const timing = resolveReadinessTiming({
      READINESS_PROBE_TIMEOUT_MS: String(probe),
      READINESS_CACHE_TTL_MS: String(ttl),
    });
    expect(timing.ttlMs).toBeGreaterThanOrEqual(0);
    expect(timing.ttlMs + timing.dbProbeDeadlineMs).toBeLessThanOrEqual(READINESS_TRANSITION_VISIBILITY_THRESHOLD_MS);
  });

  it.each([
    [{ READINESS_PROBE_TIMEOUT_MS: '99' }, { ttlMs: 4_000, probeTimeoutMs: 100 }],
    [{ READINESS_PROBE_TIMEOUT_MS: '5001' }, { ttlMs: 0, probeTimeoutMs: 5_000 }],
    [{ READINESS_CACHE_TTL_MS: '-1' }, { ttlMs: 0, probeTimeoutMs: 3_000 }],
    [{ READINESS_CACHE_TTL_MS: '99999' }, { ttlMs: 4_000, probeTimeoutMs: 3_000 }],
    // The value the .env.examples carried before round 4: clamped, not refused.
    [{ READINESS_CACHE_TTL_MS: '5000' }, { ttlMs: 4_000, probeTimeoutMs: 3_000 }],
    [
      { READINESS_CACHE_TTL_MS: '9000', READINESS_PROBE_TIMEOUT_MS: '5000' },
      { ttlMs: 0, probeTimeoutMs: 5_000 },
    ],
  ])('clamps timing input %o', (env, expected) => {
    const onClamp = vi.fn();
    const timing = resolveReadinessTiming(env, onClamp);

    expect(timing).toMatchObject(expected);
    expect(timing.ttlMs + timing.dbProbeDeadlineMs).toBeLessThanOrEqual(10_000);
    expect(onClamp).toHaveBeenCalled();
  });

  it('uses defaults for non-integer values without logging untrusted input', () => {
    const onClamp = vi.fn();
    const timing = resolveReadinessTiming({
      READINESS_CACHE_TTL_MS: 'secret://not-an-integer',
      READINESS_PROBE_TIMEOUT_MS: '1.5',
    }, onClamp);

    expect(timing.ttlMs).toBe(4_000);
    expect(timing.probeTimeoutMs).toBe(3_000);
    expect(onClamp).not.toHaveBeenCalled();
  });
});

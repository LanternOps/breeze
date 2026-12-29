/**
 * #12956 W03b Task 5 — the guards of `decideWispUnattended` that need no
 * database. The decision itself (candidacy, the sample, the authorising
 * compare-and-set, races, the window) is proven on a live database in
 * `__tests__/integration/wispCardFirst.integration.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ambient: null as null | { scope: string },
  systemCalls: 0,
}));

vi.mock('../../db', () => ({
  db: {},
  getCurrentDbAccessContext: () => h.ambient,
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: async <T>(fn: () => Promise<T>) => {
    h.systemCalls += 1;
    throw new Error('the database is not available in this unit test');
    // eslint-disable-next-line no-unreachable
    return fn();
  },
}));

import { PolicyDecisionTransientError } from '../actionIntents/policyDecide';
import { __setWispDecisionTestHooks, decideWispUnattended } from './unattendedDecision';

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDecisionTestHooks({});
  h.ambient = null;
  h.systemCalls = 0;
});

describe('decideWispUnattended guards', () => {
  it('refuses to run inside a held DB context: its transactions must be its own', async () => {
    h.ambient = { scope: 'organization' };
    await expect(decideWispUnattended('11111111-1111-4111-8111-111111111111')).rejects.toThrow(/held DB context/);
    expect(h.systemCalls).toBe(0);
  });

  it('a fault reading the committed row is transient (the outbox job retries), never a silent no-op', async () => {
    const err = await decideWispUnattended('11111111-1111-4111-8111-111111111111').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyDecisionTransientError);
    expect(h.systemCalls).toBe(1);
  });
});

describe('test hooks', () => {
  it('can be armed under the test runner', () => {
    expect(() => __setWispDecisionTestHooks({ afterLocks: () => undefined })).not.toThrow();
  });

  it.each(['', 'false', '1'])('cannot be armed when VITEST is %j (production never sets them)', (value) => {
    vi.stubEnv('VITEST', value);
    expect(() => __setWispDecisionTestHooks({})).toThrow(/test runner only/);
  });
});

/**
 * #12956 W03b (plan D3, D9, B11): what the eligibility function does before it
 * reads anything, and the exposure arithmetic. Every term on real rows is in
 * __tests__/integration/unattendedEligibility.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  scope: 'system' as string | undefined,
  answers: [] as unknown[][],
  texts: [] as unknown[],
  contractDevices: 10,
}));

vi.mock('../../db', () => ({
  db: {
    execute: async (statement: unknown) => {
      state.texts.push(statement);
      return state.answers.shift() ?? [];
    },
  },
  getCurrentDbAccessContext: () => (state.scope ? { scope: state.scope } : undefined),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withSystemDbAccessContext: <T>(fn: () => T): T => fn(),
  withDbAccessContext: <T>(_c: unknown, fn: () => T): T => fn(),
  assertInTransaction: vi.fn(),
}));

vi.mock('../contractQuantities', () => ({
  countContractDevices: vi.fn(async () => state.contractDevices),
}));

import { evaluateWispUnattended, readWispExposure, type WispUnattendedIntent } from './unattendedEligibility';

const dialect = new PgDialect();
const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const intent = { id: 'i1', orgId: ORG, scopeDeviceId: DEVICE } as unknown as WispUnattendedIntent;

function arm(orgIds = ORG): void {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', orgIds);
}

beforeEach(() => {
  state.scope = 'system';
  state.answers = [];
  state.texts = [];
  state.contractDevices = 10;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('evaluateWispUnattended before any read', () => {
  it("throws outside a system context: it never opens one of its own", async () => {
    arm();
    state.scope = 'organization';
    await expect(evaluateWispUnattended(intent, 'decision')).rejects.toThrow(/system transaction/);
    state.scope = undefined;
    await expect(evaluateWispUnattended(intent, 'decision')).rejects.toThrow(/system transaction/);
    expect(state.texts).toHaveLength(0);
  });

  it('acting off → availability:off; org not listed → availability:org_not_listed; neither reads the database', async () => {
    expect(await evaluateWispUnattended(intent, 'decision')).toEqual({ ok: false, reason: 'availability:off' });
    arm('33333333-3333-4333-8333-333333333333');
    expect(await evaluateWispUnattended(intent, 'last_check')).toEqual({ ok: false, reason: 'availability:org_not_listed' });
    expect(state.texts).toHaveLength(0);
  });
});

describe('readWispExposure (D9)', () => {
  const base = { orgId: ORG, agentId: 'a1', deviceId: DEVICE, maxFleetPercentPerDay: 5, maxPolicyDecisionsPerDay: 10, excludeReservationId: null };

  it('projects this device when it is not already exposed; floors the allowance with no minimum', async () => {
    state.contractDevices = 39;
    state.answers = [[{ devices: '1', device_exposed: false, day: '2' }]];
    expect(await readWispExposure(base)).toEqual({ fleetUsed: 2, fleetAllowance: 1, dayUsed: 2, dayCap: 10 });
    state.contractDevices = 19;
    state.answers = [[{ devices: '1', device_exposed: true, day: '0' }]];
    expect(await readWispExposure(base)).toEqual({ fleetUsed: 1, fleetAllowance: 0, dayUsed: 0, dayCap: 10 });
  });

  it('counts by clock_timestamp(); excludes exactly the given reservation, by id, from every count', async () => {
    state.answers = [[{ devices: 0, device_exposed: false, day: 0 }], [{ devices: 0, device_exposed: false, day: 0 }]];
    await readWispExposure(base);
    const plain = dialect.sqlToQuery(state.texts[0] as SQL);
    expect(plain.sql).toContain('clock_timestamp()');
    expect(plain.sql).not.toContain('now()');
    expect(plain.sql).not.toContain('e.id <>');
    await readWispExposure({ ...base, excludeReservationId: 'r1' });
    const excluded = dialect.sqlToQuery(state.texts[1] as SQL);
    expect(excluded.sql.match(/e\.id <> \$\d+/g)).toHaveLength(3);
    expect(excluded.sql).not.toMatch(/run_id/);
    expect(excluded.params.filter((p) => p === 'r1')).toHaveLength(3);
  });
});

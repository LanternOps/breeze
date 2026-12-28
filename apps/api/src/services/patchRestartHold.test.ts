import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// #13202 Task 3b.5: why a patch job's restart was held, on the device's
// summary row. Real Postgres covers the locking and the RLS reads
// (patchRestartHold.integration.test.ts); this pins the decisions.

const state = vi.hoisted(() => ({
  calls: [] as string[],
  summaryRows: [] as Array<{ id: string; restartHoldReason: string | null }>,
  command: [] as Array<{ payload: unknown }>,
  job: [] as Array<{ id: string }>,
  inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  updates: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  selects: [] as Array<{ table: unknown; where: unknown }>,
}));

vi.mock('../db', () => {
  const select = vi.fn(() => {
    const chain: Record<string, unknown> = {};
    let table: unknown;
    chain.from = vi.fn((t: unknown) => { table = t; return chain; });
    chain.where = vi.fn((where: unknown) => {
      state.selects.push({ table, where });
      return chain;
    });
    const rowsFor = () => {
      const name = (table as { __name?: string })?.__name;
      if (name === 'patch_job_results') return state.summaryRows;
      if (name === 'device_commands') return state.command;
      if (name === 'patch_jobs') return state.job;
      return [];
    };
    chain.for = vi.fn(() => { state.calls.push('lock-rows'); return Promise.resolve(rowsFor()); });
    chain.limit = vi.fn(() => Promise.resolve(rowsFor()));
    return chain;
  });
  return {
    db: {
      select,
      execute: vi.fn(async () => { state.calls.push('advisory-lock'); return []; }),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn(async (values: Record<string, unknown>) => {
          state.inserts.push({ table, values });
          state.calls.push(`insert:${(table as { __name?: string }).__name}`);
        }),
      })),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((values: Record<string, unknown>) => ({
          where: vi.fn(() => {
            state.updates.push({ table, values });
            state.calls.push('update');
            return Promise.resolve([]);
          }),
        })),
      })),
    },
    withSystemDbAccessContextIsolated: vi.fn(async (fn: () => Promise<unknown>) => {
      const result = await fn();
      state.calls.push('commit');
      return result;
    }),
  };
});

vi.mock('../db/schema', async () => {
  const actual = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  const tag = <T extends object>(t: T, name: string) => Object.assign(Object.create(t), t, { __name: name }) as T;
  return {
    ...actual,
    patchJobResults: tag(actual.patchJobResults, 'patch_job_results'),
    deviceCommands: tag(actual.deviceCommands, 'device_commands'),
    patchJobs: tag(actual.patchJobs, 'patch_jobs'),
    auditLogs: tag(actual.auditLogs, 'audit_logs'),
  };
});

vi.mock('./auditRequestTracking', () => ({
  markRequestAuditWritten: vi.fn(() => { state.calls.push('mark'); }),
}));

const {
  BITLOCKER_AGENT_TOO_OLD_AUDIT_ACTION,
  holdPatchRestartForFailedSuspend,
  recordPatchRestartNotSent,
  setPatchRestartHoldReason,
} = await import('./patchRestartHold');
const { markRequestAuditWritten } = await import('./auditRequestTracking');

const JOB = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const COMMAND = '44444444-4444-4444-8444-444444444444';

const sqlOf = (fragment: unknown) => new PgDialect().sqlToQuery(fragment as never);
const auditInserts = () => state.inserts.filter((i) => (i.table as { __name?: string }).__name === 'audit_logs');
const resultInserts = () => state.inserts.filter((i) => (i.table as { __name?: string }).__name === 'patch_job_results');

beforeEach(() => {
  vi.clearAllMocks();
  state.calls = [];
  state.summaryRows = [];
  state.command = [];
  state.job = [];
  state.inserts = [];
  state.updates = [];
  state.selects = [];
});

describe('setPatchRestartHoldReason', () => {
  const input = { patchJobId: JOB, deviceId: DEVICE, reason: 'bitlocker_agent_too_old' as const };

  it('serialises on the job and device, then locks the summary rows before deciding', async () => {
    await setPatchRestartHoldReason(input);
    expect(state.calls.slice(0, 2)).toEqual(['advisory-lock', 'lock-rows']);
    const where = sqlOf(state.selects[0]!.where).sql;
    expect(where).toContain('"patch_job_results"."patch_id" is null');
  });

  it('creates the summary row with the reason when the device has none', async () => {
    await expect(setPatchRestartHoldReason(input)).resolves.toBe(true);
    expect(resultInserts()).toHaveLength(1);
    expect(resultInserts()[0]!.values).toMatchObject({
      jobId: JOB, deviceId: DEVICE, patchId: null, restartHoldReason: 'bitlocker_agent_too_old',
    });
    expect(state.updates).toHaveLength(0);
  });

  it('sets the reason on an existing summary row that has none', async () => {
    state.summaryRows = [{ id: 'row-1', restartHoldReason: null }];
    await expect(setPatchRestartHoldReason(input)).resolves.toBe(true);
    expect(state.updates).toEqual([expect.objectContaining({ values: { restartHoldReason: 'bitlocker_agent_too_old' } })]);
    expect(resultInserts()).toHaveLength(0);
  });

  it('keeps a reason already recorded and reports that it set nothing', async () => {
    state.summaryRows = [{ id: 'row-1', restartHoldReason: 'bitlocker_suspend_failed' }];
    await expect(setPatchRestartHoldReason(input)).resolves.toBe(false);
    expect(state.updates).toHaveLength(0);
    expect(resultInserts()).toHaveLength(0);
  });
});

describe('recordPatchRestartNotSent', () => {
  const input = { patchJobId: JOB, deviceId: DEVICE, orgId: ORG, agentVersion: '0.130.0', minAgentVersion: '0.140.0' };

  it('writes one audit entry beside the reason, and marks the request only after the transaction', async () => {
    await expect(recordPatchRestartNotSent(input)).resolves.toBe(true);
    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.values).toMatchObject({
      orgId: ORG,
      action: BITLOCKER_AGENT_TOO_OLD_AUDIT_ACTION,
      actorType: 'system',
      resourceType: 'device',
      resourceId: DEVICE,
      result: 'failure',
      details: { patchJobId: JOB, agentVersion: '0.130.0', minAgentVersion: '0.140.0' },
    });
    expect(audits[0]!.values).not.toHaveProperty('partnerId');
    expect(state.calls.indexOf('mark')).toBeGreaterThan(state.calls.indexOf('commit'));
  });

  it('writes no audit entry when the reason was already recorded (a second finalize)', async () => {
    state.summaryRows = [{ id: 'row-1', restartHoldReason: 'bitlocker_agent_too_old' }];
    await expect(recordPatchRestartNotSent(input)).resolves.toBe(false);
    expect(auditInserts()).toHaveLength(0);
    expect(markRequestAuditWritten).not.toHaveBeenCalled();
  });

  it('records a missing agent version as null', async () => {
    await recordPatchRestartNotSent({ ...input, agentVersion: null });
    expect(auditInserts()[0]!.values.details).toMatchObject({ agentVersion: null });
  });
});

describe('holdPatchRestartForFailedSuspend', () => {
  const ctx = { deviceId: DEVICE, orgId: ORG };

  it('sets bitlocker_suspend_failed for the reporting device\'s patch restart', async () => {
    state.command = [{ payload: { patchJobId: JOB, delayMinutes: 15 } }];
    state.job = [{ id: JOB }];
    await expect(holdPatchRestartForFailedSuspend(ctx, COMMAND)).resolves.toBe(true);
    expect(resultInserts()[0]!.values).toMatchObject({ jobId: JOB, deviceId: DEVICE, restartHoldReason: 'bitlocker_suspend_failed' });
  });

  it('matches the command by id, reporting device and type schedule_reboot', async () => {
    state.command = [];
    await expect(holdPatchRestartForFailedSuspend(ctx, COMMAND)).resolves.toBe(false);
    const q = sqlOf(state.selects[0]!.where);
    expect(q.sql).toContain('"device_commands"."id" = $1');
    expect(q.sql).toContain('"device_commands"."device_id" = $2');
    expect(q.sql).toContain('"device_commands"."type" = $3');
    expect(q.params).toEqual([COMMAND, DEVICE, 'schedule_reboot']);
    expect(state.calls).not.toContain('advisory-lock');
  });

  it('ignores a restart that names no patch job (OEM, maintenance, console)', async () => {
    state.command = [{ payload: { delayMinutes: 15, source: 'oem_updates' } }];
    await expect(holdPatchRestartForFailedSuspend(ctx, COMMAND)).resolves.toBe(false);
    expect(state.calls).not.toContain('advisory-lock');
  });

  it('ignores a patch job id that is not a job of the reporting device\'s organization', async () => {
    state.command = [{ payload: { patchJobId: JOB } }];
    state.job = [];
    await expect(holdPatchRestartForFailedSuspend(ctx, COMMAND)).resolves.toBe(false);
    const q = sqlOf(state.selects[1]!.where);
    expect(q.params).toEqual([JOB, ORG]);
    expect(state.calls).not.toContain('advisory-lock');
  });

  it.each([
    ['an owner that is not a uuid', 'not-a-command', { patchJobId: JOB }],
    ['a patch job id that is not a uuid', COMMAND, { patchJobId: 'job-7' }],
  ])('reads nothing it would have to cast for %s', async (_name, owner, payload) => {
    state.command = [{ payload }];
    state.job = [{ id: JOB }];
    await expect(holdPatchRestartForFailedSuspend(ctx, owner)).resolves.toBe(false);
    expect(state.calls).not.toContain('advisory-lock');
  });
});

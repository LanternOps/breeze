/**
 * AI-run helpdesk loop W04 (#4176, sub-issue #12387) — `ticket_work`
 * admission: the kind/profile/ticket/device pairing, the forced-shadow start
 * with no `ticketAutonomousWrites` lift, the per-ticket advisory lock taken
 * after the (agent, org) lock, and the binding active-run, ceiling and
 * device-changed checks inside it.
 *
 * Harness copied from runService.troubleshoot.test.ts: `../../db` is a
 * chainable stub driven by FIFO row queues keyed by table name; `execute`
 * records every statement so the lock order can be read back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AI_AGENT_LIMIT_DEFAULTS,
  type AiAgentPolicy,
  type AiAgentPolicySnapshot,
} from '@breeze/shared';

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const PARTNER_ID = '00000000-0000-4000-8000-0000000000a2';
const AGENT_ID = '00000000-0000-4000-8000-0000000000a3';
const RUN_ID = '00000000-0000-4000-8000-0000000000a6';
const DEVICE_ID = '00000000-0000-4000-8000-0000000000a7';
const OTHER_DEVICE_ID = '00000000-0000-4000-8000-0000000000a8';
const TICKET_ID = '00000000-0000-4000-8000-0000000000a9';

const dbMockState = vi.hoisted(() => ({
  rowQueues: {} as Record<string, unknown[][]>,
  insertValues: [] as Record<string, unknown>[],
  insertRows: [] as unknown[],
  updateSets: [] as Record<string, unknown>[],
  updateRows: [] as unknown[],
  executed: [] as SQL[],
}));

function nextRows(table: string): unknown[] {
  const queue = dbMockState.rowQueues[table];
  if (!queue || queue.length === 0) throw new Error(`No queued rows for table ${table}`);
  return queue.shift() as unknown[];
}

vi.mock('../../db', () => {
  const makeSelect = () => ({
    from: vi.fn((table: unknown) => {
      const tableName = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
      const builder: Record<string, unknown> = {
        where: vi.fn(() => builder),
        orderBy: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve().then(() => nextRows(tableName)).then(resolve, reject),
      };
      return builder;
    }),
  });
  return {
    db: {
      select: vi.fn(() => makeSelect()),
      execute: vi.fn(async (s: SQL) => { dbMockState.executed.push(s); return [] as unknown[]; }),
      insert: vi.fn(() => ({
        values: vi.fn((values: Record<string, unknown>) => {
          dbMockState.insertValues.push(values);
          const returning = vi.fn(async () => dbMockState.insertRows);
          return { onConflictDoNothing: vi.fn(() => ({ returning })), returning };
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          dbMockState.updateSets.push(values);
          return { where: vi.fn(() => ({ returning: vi.fn(async () => dbMockState.updateRows) })) };
        }),
      })),
    },
    getCurrentDbAccessContext: vi.fn(() => undefined),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../workspace/workspaceBreaker', () => ({ isWorkspaceBreakerOpen: vi.fn(async () => false) }));
vi.mock('../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env')>();
  return {
    ...actual,
    isHosted: () => true,
    envFlag: (name: string, fallback = false) => (name === 'BREEZE_AI_AGENTS_ENABLED' ? true : fallback),
  };
});
vi.mock('../aiCostTracker', () => ({
  checkBudget: vi.fn(async () => false),
  checkComputeCredits: vi.fn(async () => null),
  reserveComputeCents: vi.fn(async () => {}),
  settleComputeCents: vi.fn(async () => {}),
}));
const resolveModel = vi.hoisted(() => vi.fn());
vi.mock('../aiModels/resolveModel', () => ({ resolveModel }));
vi.mock('../aiModels/candidateLoader', () => ({ readOrgPartnerId: vi.fn(async () => 'partner-1') }));
vi.mock('./modelBlocked', () => ({ notifyModelBlocked: vi.fn(async () => undefined) }));
const resolveEffectiveAgentSystem = vi.hoisted(() => vi.fn());
vi.mock('./effectivePolicy', () => ({ resolveEffectiveAgentSystem }));
vi.mock('../deploymentEngine', () => ({ isDeviceInMaintenanceWindow: vi.fn(async () => false) }));
vi.mock('../eventBus', () => ({ publishEvent: vi.fn(async () => {}) }));
vi.mock('./skipVisibility', () => ({ recordAgentRunSkip: vi.fn(async () => {}) }));
vi.mock('./executionLedger', () => ({
  reconcileHungExecutions: vi.fn(async () => 0),
  closeAgentRunSession: vi.fn(async () => {}),
}));
vi.mock('./agentCircuit', () => ({
  isCircuitOpen: vi.fn(async () => false),
  recordRunTerminal: vi.fn(async () => {}),
  isTerminalRunStatus: (status: string) => status !== 'queued' && status !== 'running',
}));

const resolveGrantCeiling = vi.hoisted(() => vi.fn());
vi.mock('../wisp/grantAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../wisp/grantAuthority')>()),
  resolveGrantCeiling,
}));

import { makeResolvedModel } from '../aiModels/__fixtures__/resolvedModel';
import { createAndEnqueueAgentRun, registerAgentRunEnqueuer, type CreateAgentRunInput } from './runService';
import { TICKET_WORK_MAX_CONCURRENT_RUNS, TICKET_WORK_MAX_RUNS_PER_HOUR } from './ticketWorkProfile';

const dialect = new PgDialect();
const lockKeys = () => dbMockState.executed
  .map((s) => dialect.sqlToQuery(s))
  .filter((q) => /pg_advisory_xact_lock/.test(q.sql))
  .map((q) => q.params.find((p) => typeof p === 'string'));

function snapshot(o: { mode?: 'shadow' | 'act'; ticketAutonomousWrites?: boolean } = {}): AiAgentPolicySnapshot {
  const effective: AiAgentPolicy = {
    enabled: true,
    mode: o.mode ?? 'shadow',
    toolAllowlist: ['execute_command'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: { ...AI_AGENT_LIMIT_DEFAULTS },
    triggers: {
      alertSeverities: ['critical', 'high'],
      respectMaintenanceWindows: false,
      ticketWorkRuns: true,
      ...(o.ticketAutonomousWrites !== undefined ? { ticketAutonomousWrites: o.ticketAutonomousWrites } : {}),
    },
    recipients: { userIds: [], roleIds: [] },
    actAssets: { scriptIds: [] },
    instructions: null,
    cooldownSeconds: 0,
  };
  return {
    schemaVersion: 12, agentId: AGENT_ID, kind: 'helpdesk', effective,
    provenance: {} as AiAgentPolicySnapshot['provenance'], resolvedAt: new Date().toISOString(),
  };
}

/**
 * The queue a ticket_work admission reads: tickets [4b3 link check];
 * ai_agent_runs [4b3 counts, 4c reap, 6b concurrency, 6b rate, 7 daily spend].
 */
function seedAdmission(o: {
  active?: number; total?: number; ticketDeviceId?: string | null; ticketMissing?: boolean; concurrent?: number; perWindow?: number;
} = {}): void {
  dbMockState.rowQueues.organizations = [[{ id: ORG_ID, partnerId: PARTNER_ID }]];
  dbMockState.rowQueues.tickets = [o.ticketMissing ? [] : [{ deviceId: o.ticketDeviceId === undefined ? DEVICE_ID : o.ticketDeviceId }]];
  dbMockState.rowQueues.ai_agent_runs = [
    [{ active: o.active ?? 0, total: o.total ?? 0 }], [], [{ value: o.concurrent ?? 0 }], [{ value: o.perWindow ?? 0 }], [{ totalCostCents: 0 }],
  ];
  dbMockState.rowQueues.ai_agents = [[{ id: AGENT_ID, orgId: ORG_ID, partnerId: null, name: 'Helpdesk', kind: 'helpdesk' }]];
  dbMockState.rowQueues.devices = [[{ id: DEVICE_ID, orgId: ORG_ID, siteId: null }], [{ id: DEVICE_ID, orgId: ORG_ID, siteId: null }]];
  dbMockState.insertRows = [{ id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, status: 'queued' }];
}

function input(over: Partial<CreateAgentRunInput> = {}): CreateAgentRunInput {
  return {
    orgId: ORG_ID, kind: 'helpdesk', triggerKind: 'ticket', ticketId: TICKET_ID, deviceId: DEVICE_ID,
    dedupeKey: 'ticket-work:tech:1', profile: 'ticket_work', triggerRef: {}, ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMockState.rowQueues = {};
  dbMockState.insertValues = [];
  dbMockState.insertRows = [];
  dbMockState.updateSets = [];
  dbMockState.updateRows = [];
  dbMockState.executed = [];
  resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'ai_agents' }));
  resolveEffectiveAgentSystem.mockResolvedValue(snapshot());
  registerAgentRunEnqueuer(vi.fn(async () => ({ enqueued: true, jobId: 'job-1' })));
  seedAdmission();
});

describe('ticket_work admission (#4176 W04)', () => {
  it('admits the helpdesk agent on a ticket and its device, recording profile, ticket and device', async () => {
    await expect(createAndEnqueueAgentRun(input())).resolves.toMatchObject({ created: true });
    expect(dbMockState.insertValues[0]).toMatchObject({ profile: 'ticket_work', ticketId: TICKET_ID, deviceId: DEVICE_ID, modeAtStart: 'shadow' });
  });

  it('act agent + ticketAutonomousWrites still starts ticket_work in shadow', async () => {
    resolveEffectiveAgentSystem.mockResolvedValue(snapshot({ mode: 'act', ticketAutonomousWrites: true }));
    await expect(createAndEnqueueAgentRun(input())).resolves.toMatchObject({ created: true });
    expect(dbMockState.insertValues[0]).toMatchObject({ modeAtStart: 'shadow' });
  });

  it('the same agent on a triage run keeps the lift (unchanged behaviour), with no per-ticket lock', async () => {
    resolveEffectiveAgentSystem.mockResolvedValue(snapshot({ mode: 'act', ticketAutonomousWrites: true }));
    dbMockState.rowQueues.ai_agent_runs = [[], [{ value: 0 }], [{ value: 0 }], [{ totalCostCents: 0 }]];
    await expect(createAndEnqueueAgentRun(input({ deviceId: null, profile: 'triage', dedupeKey: 'ticket:t1' })))
      .resolves.toMatchObject({ created: true });
    expect(dbMockState.insertValues[0]).toMatchObject({ profile: 'triage', modeAtStart: 'act' });
    expect(lockKeys()).toEqual([`${AGENT_ID}:${ORG_ID}`]);
  });

  it.each([
    ['no device', { deviceId: null }, 'ticket_work_requires_ticket_device'],
    ['no ticket on a manual trigger', { ticketId: undefined, triggerKind: 'manual' as const }, 'ticket_work_requires_ticket_device'],
    ['troubleshoot kind', { kind: 'troubleshoot' as const }, 'ownership_mismatch'],
    ['triage kind', { kind: 'triage' as const }, 'ownership_mismatch'],
  ])('refuses %s', async (_n, over, reason) => {
    expect(await createAndEnqueueAgentRun(input(over))).toEqual({ created: false, skipped: reason });
    expect(dbMockState.insertValues).toEqual([]);
  });

  it('takes the per-ticket lock after the (agent, org) lock', async () => {
    await createAndEnqueueAgentRun(input());
    expect(lockKeys()).toEqual([`${AGENT_ID}:${ORG_ID}`, `ticket-work:${TICKET_ID}`]);
  });

  it('refuses a second active run, then the fourth run on a ticket; the third still admits', async () => {
    seedAdmission({ active: 1, total: 1 });
    expect(await createAndEnqueueAgentRun(input())).toEqual({ created: false, skipped: 'ticket_work_run_active' });
    seedAdmission({ active: 0, total: 3 });
    expect(await createAndEnqueueAgentRun(input())).toEqual({ created: false, skipped: 'ticket_work_ceiling' });
    seedAdmission({ active: 0, total: 2 });
    await expect(createAndEnqueueAgentRun(input())).resolves.toMatchObject({ created: true });
  });

  it('refuses when the ticket is now linked to another device, has none, or is gone', async () => {
    for (const o of [{ ticketDeviceId: OTHER_DEVICE_ID }, { ticketDeviceId: null }, { ticketMissing: true }]) {
      seedAdmission(o);
      expect(await createAndEnqueueAgentRun(input()), JSON.stringify(o)).toEqual({ created: false, skipped: 'ticket_work_device_changed' });
    }
    expect(dbMockState.insertValues).toEqual([]);
  });

  it('per-(agent, org) caps from the module constants', async () => {
    seedAdmission({ concurrent: TICKET_WORK_MAX_CONCURRENT_RUNS });
    expect(await createAndEnqueueAgentRun(input())).toEqual({ created: false, skipped: 'max_concurrent_ticket_work_runs' });
    seedAdmission({ perWindow: TICKET_WORK_MAX_RUNS_PER_HOUR });
    expect(await createAndEnqueueAgentRun(input())).toEqual({ created: false, skipped: 'ticket_work_rate' });
  });

  it("step 8a: ownership_mismatch when the ai_agents row's kind is not helpdesk", async () => {
    dbMockState.rowQueues.ai_agents = [[{ id: AGENT_ID, orgId: ORG_ID, partnerId: null, name: 'Triage', kind: 'triage' }]];
    expect(await createAndEnqueueAgentRun(input())).toEqual({ created: false, skipped: 'ownership_mismatch' });
    expect(dbMockState.insertValues).toEqual([]);
  });
  // analysisAdmission.ts and automationRuntime.ts map every AgentRunSkipReason
  // through `satisfies Record<…>` / `Record<…>`: a missing new reason is a
  // compile error, so tsc (not this suite) pins those two maps.
});

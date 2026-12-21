import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DelayedError } from 'bullmq';

/**
 * Tool catalog W04 (#5219), plan Task A8 — the flow runner state machine.
 *
 * The SQL boundary (services/flows/runStore.ts) is replaced by an in-memory
 * model that enforces the flow_runs / flow_run_steps CHECKs the runner must
 * respect (terminal ⇔ finished_at, waiting ⇔ wake_at, awaiting ⇒ cursor, the
 * lease fence, the attempt unique key) and rolls back on a throw like the
 * real transaction. runLease.ts and runAdmission.ts run FOR REAL on top of it,
 * so a slot/lease/resume interaction bug shows up here, not only in the
 * integration suite. The step executor, the delegator check, pauseFlow,
 * events and notifications are mocked.
 */
type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const state = {
    run: null as Row | null,
    steps: [] as Row[],
    intents: new Map<string, Row>(),
    publication: null as Row | null,
    flow: null as Row | null,
    orgPartnerId: 'dddddddd-0000-4000-8000-000000000001' as string | null,
    otherRunning: false,
    ownerRunning: 0,
  };
  return {
    state,
    log: [] as string[],
    execute: vi.fn(),
    assertDelegatorAuthority: vi.fn(async () => true),
    pauseFlow: vi.fn(async () => {}),
    publishEvent: vi.fn(async () => 'evt'),
    createNotification: vi.fn(async () => 'n1'),
    enqueueFlowRunSlice: vi.fn(async () => 'job'),
    flowsEnabled: vi.fn(() => true),
    maxRunning: 20,
    uuidSeq: 0,
    /** W5: every flow_runs patch the fenced update applied, in order. */
    patches: [] as Row[],
    forEachMaxParallel: 5,
  };
});

const TERMINAL = ['completed', 'failed', 'cancelled', 'expired'];
const STEP_TERMINAL = ['completed', 'failed', 'skipped', 'unknown_outcome', 'cancelled'];

function clone<T>(v: T): T {
  return structuredClone(v);
}
function newUuid(): string {
  h.uuidSeq += 1;
  return `99999999-0000-4000-8000-${String(h.uuidSeq).padStart(12, '0')}`;
}
function assertRunChecks(run: Row): void {
  if ((run.status === 'waiting') !== (run.wakeAt != null)) throw new Error(`flow_runs_waiting_chk (${run.status})`);
  if (TERMINAL.includes(run.status) !== (run.finishedAt != null)) throw new Error(`flow_runs_finished_chk (${run.status})`);
  if (run.status === 'awaiting_approval' && run.currentStepId == null) throw new Error('flow_runs_awaiting_chk');
  if ((run.leaseToken == null) !== (run.leaseExpiresAt == null)) throw new Error('flow_runs_lease_pair_chk');
}
function assertStepChecks(step: Row): void {
  if ((step.approvalMode === 'intent') !== (step.actionIntentId != null)) throw new Error('flow_run_steps_intent_pair_chk');
  if (step.status === 'awaiting_approval' && step.approvalMode !== 'intent') throw new Error('flow_run_steps_awaiting_chk');
  if (STEP_TERMINAL.includes(step.status) !== (step.finishedAt != null)) throw new Error(`flow_run_steps_finished_chk (${step.status})`);
}

vi.mock('../db', () => ({
  db: {},
  getCurrentDbAccessContext: () => undefined,
  withSystemDbAccessContext: async (fn: () => unknown) => {
    const snapshot = clone({ run: h.state.run, steps: h.state.steps });
    try {
      const out = await fn();
      h.log.push('tx:commit');
      return out;
    } catch (err) {
      h.state.run = snapshot.run;
      h.state.steps = snapshot.steps;
      h.log.push('tx:rollback');
      throw err;
    }
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  runAfterDbContextCommit: (_label: string, fn: () => unknown) => { void fn(); },
}));

vi.mock('../services/flows/runStore', () => {
  const now = () => Date.now();
  const lease = () => new Date(now() + 360_000);
  return {
    TERMINAL_FLOW_RUN_STATUSES: ['completed', 'failed', 'cancelled', 'expired'],
    ACTIVE_FLOW_RUN_STATUSES: ['queued', 'running', 'waiting', 'awaiting_approval'],
    flowOwnerKey: (o: { orgId: string | null; partnerId: string }) => (o.orgId ? `org:${o.orgId}` : `partner:${o.partnerId}`),
    loadSliceSnapshot: async () => {
      const run = h.state.run;
      if (!run) return null;
      return {
        run: structuredClone(run),
        publication: structuredClone(h.state.publication),
        flow: structuredClone(h.state.flow),
        orgPartnerId: h.state.orgPartnerId,
        wakePending: run.wakeAt != null && run.wakeAt.getTime() > now(),
      };
    },
    loadStepRows: async () => structuredClone(h.state.steps)
      .sort((a: Row, b: Row) => a.attempt - b.attempt),
    loadParkedIntent: async (_runId: string, id: string) => structuredClone(h.state.intents.get(id) ?? null),
    readRunControl: async () => {
      const run = h.state.run;
      return run ? { status: run.status, cancelRequestedAt: run.cancelRequestedAt ?? null, leaseToken: run.leaseToken ?? null } : null;
    },
    casAcquireLease: async (_runId: string, expect: string[]) => {
      const run = h.state.run;
      if (!run || !expect.includes(run.status)) return null;
      if (run.leaseToken && run.leaseExpiresAt.getTime() >= now()) return null;
      run.leaseToken = `aaaaaaaa-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`;
      run.leaseExpiresAt = lease();
      h.log.push('lease:acquire');
      return structuredClone(run);
    },
    fencedRunUpdate: async (_runId: string, token: string, patch: Row, mode: 'renew' | 'release') => {
      const run = h.state.run;
      if (!run || run.leaseToken !== token || TERMINAL.includes(run.status)) return false;
      h.patches.push({ ...patch });
      Object.assign(run, patch);
      if (mode === 'release') { run.leaseToken = null; run.leaseExpiresAt = null; } else { run.leaseExpiresAt = lease(); }
      assertRunChecks(run);
      h.log.push(`run:${run.status}`);
      return true;
    },
    renewLease: async (_runId: string, token: string) => {
      const run = h.state.run;
      if (!run || run.leaseToken !== token || TERMINAL.includes(run.status)) return false;
      run.leaseExpiresAt = lease();
      run.lastHeartbeatAt = new Date(now());
      return true;
    },
    releaseLease: async (_runId: string, token: string) => {
      const run = h.state.run;
      if (run && run.leaseToken === token) { run.leaseToken = null; run.leaseExpiresAt = null; }
      h.log.push('lease:release');
    },
    insertStepRow: async (values: Row) => {
      const key = (r: Row) => `${r.runId}|${r.stepId}|${r.itemIndex ?? -1}|${r.attempt ?? 1}`;
      const row: Row = { approvalMode: 'none', attempt: 1, itemIndex: null, actionIntentId: null, output: null, renderedInput: null,
        errorCode: null, error: null, finishedAt: null, outputTruncated: false, approvedByUserId: null, startedAt: new Date(now()), ...values };
      if (h.state.steps.some((s) => key(s) === key(row))) throw Object.assign(new Error('duplicate key flow_run_steps_attempt_uq'), { code: '23505' });
      assertStepChecks(row);
      h.state.steps.push(row);
      h.log.push(`step+:${row.stepId}${row.itemIndex === null ? '' : `[${row.itemIndex}]`}#${row.attempt}:${row.status}`);
    },
    updateStepRow: async (_runId: string, id: string, values: Row) => {
      const row = h.state.steps.find((s) => s.id === id);
      if (!row) return;
      Object.assign(row, values);
      assertStepChecks(row);
      h.log.push(`step=:${row.stepId}${row.itemIndex === null ? '' : `[${row.itemIndex}]`}#${row.attempt}:${row.status}`);
    },
    lockOwnerSlots: async () => {},
    loadSlotSnapshot: async () => {
      const run = h.state.run;
      return {
        self: run ? { status: run.status, leaseToken: run.leaseToken ?? null } : null,
        otherRunningForFlowOrg: h.state.otherRunning,
        ownerRunning: h.state.ownerRunning,
      };
    },
    casRunToRunning: async (_runId: string, token: string) => {
      const run = h.state.run;
      if (!run || run.leaseToken !== token || !['queued', 'waiting', 'awaiting_approval'].includes(run.status)) return false;
      run.status = 'running';
      run.wakeAt = null;
      run.startedAt = run.startedAt ?? new Date(now());
      run.leaseExpiresAt = lease();
      assertRunChecks(run);
      h.log.push('run:running(slot)');
      return true;
    },
    countActiveRunsForOwner: async () => 0,
  };
});

vi.mock('../services/flows/stepExecutor', () => ({ executeFlowStep: (...args: unknown[]) => h.execute(...args) }));
vi.mock('../services/flows/versions', () => ({
  assertDelegatorAuthority: (...args: unknown[]) => (h.assertDelegatorAuthority as (...a: unknown[]) => Promise<boolean>)(...args),
  pauseFlow: (...args: unknown[]) => { h.log.push(`pause:${String(args[1])}`); return (h.pauseFlow as (...a: unknown[]) => Promise<void>)(...args); },
}));
vi.mock('../services/eventBus', () => ({
  publishEvent: (...args: unknown[]) => { h.log.push(`publish:${String(args[0])}`); return (h.publishEvent as (...a: unknown[]) => Promise<string>)(...args); },
}));
vi.mock('../services/userNotifications', () => ({ createNotification: (...a: unknown[]) => (h.createNotification as (...x: unknown[]) => Promise<string>)(...a) }));
vi.mock('./flowRunQueue', () => ({
  FLOW_RUNS_QUEUE: 'flow-runs',
  FLOW_RUN_SLICE_JOB_NAME: 'flow-run-slice',
  enqueueFlowRunSlice: (...a: unknown[]) => (h.enqueueFlowRunSlice as (...x: unknown[]) => Promise<string>)(...a),
  getFlowRunQueue: vi.fn(),
  closeFlowRunQueue: vi.fn(async () => {}),
}));
vi.mock('../config/env', () => ({
  flowsEnabled: () => h.flowsEnabled(),
  flowMaxRunningPerOwner: () => h.maxRunning,
  flowForEachMaxParallel: () => h.forEachMaxParallel,
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/flowValidator', async () => {
  const { z } = await import('zod');
  const tier = z.union([z.literal(1), z.literal(2), z.literal(3)]);
  const stepId = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
  return {
    flowStepPinSchema: z.union([
      z.object({
        stepId, tool: z.string(), source: z.literal('tenant'), tier,
        approvalScope: z.literal('supervised').nullable(), tenantToolId: z.string(), tenantRevision: z.string(),
      }).strict(),
      z.object({
        stepId, tool: z.string(), source: z.enum(['core', 'builtin']), tier,
        approvalScope: z.enum(['supervised', 'four_eyes']).nullable(),
      }).strict(),
    ]),
    flowPreApprovalBindingSchema: z.object({
      stepId, lane: z.literal('act_asset'), assetKind: z.literal('script'), scriptId: z.string().uuid(),
      contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict(),
  };
});

import { compileFlowForm, evaluateExpr, isTruthy, parseExpr, renderTemplates, type FlowDocumentV1, type FlowFormDocument, type FlowScope } from '@breeze/shared';

/** The stored id of the form-compiled documents' schedule trigger (a stored v2 trigger always has one). */
const FORM_TRIGGER_ID = '99999999-9999-4999-8999-999999999901';
import { processFlowRunJob } from './flowRunner';

const RUN_ID = 'bbbbbbbb-0000-4000-8000-000000000001';
const ORG_ID = 'cccccccc-0000-4000-8000-000000000001';
const PARTNER_ID = 'dddddddd-0000-4000-8000-000000000001';
const FLOW_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const PUB_ID = 'ffffffff-0000-4000-8000-000000000001';
const DELEGATOR = '11111111-0000-4000-8000-000000000001';
const APPROVER = '22222222-0000-4000-8000-000000000001';
const INTENT_1 = '33333333-0000-4000-8000-000000000001';
const INTENT_2 = '33333333-0000-4000-8000-000000000002';

interface StepDef {
  id: string;
  tool?: string;
  input?: Record<string, unknown>;
  onFailure?: 'stop' | 'continue';
  forEach?: { items: string; maxItems?: number; concurrency?: number };
  timeoutSec?: number;
  when?: string;
}

function seed(opts: {
  steps: StepDef[];
  tiers?: Record<string, 1 | 2 | 3>;
  run?: Row;
  flow?: Row;
  publication?: Row;
  inputs?: Record<string, unknown>;
}): void {
  const steps = opts.steps.map((s) => ({
    id: s.id,
    tool: s.tool ?? `tool_${s.id}`,
    input: s.input ?? {},
    ...(s.onFailure ? { onFailure: s.onFailure } : {}),
    ...(s.when ? { when: s.when } : {}),
    ...(s.forEach ? { forEach: {
      items: s.forEach.items,
      ...(s.forEach.maxItems ? { maxItems: s.forEach.maxItems } : {}),
      ...(s.forEach.concurrency ? { concurrency: s.forEach.concurrency } : {}),
    } } : {}),
    ...(s.timeoutSec ? { timeoutSec: s.timeoutSec } : {}),
  }));
  const definition = {
    version: 1,
    name: 'Disk cleanup',
    trigger: { type: 'manual' },
    inputs: [{ name: 'hosts', type: 'string' }],
    steps,
  };
  const pins = steps.map((s) => (s.tool === 'wait' || s.tool === 'set'
    ? { stepId: s.id, tool: s.tool, source: 'builtin', tier: 1, approvalScope: null }
    : {
      stepId: s.id, tool: s.tool, source: 'core', tier: opts.tiers?.[s.id] ?? 1,
      approvalScope: (opts.tiers?.[s.id] ?? 1) === 3 ? 'supervised' : null,
    }));
  h.state.publication = {
    id: PUB_ID, flowId: FLOW_ID, orgId: ORG_ID, partnerId: null, publicationSeq: 1, definitionVersion: 1,
    definition, effectiveTier: 1, stepPins: pins, preApprovals: [], enabledByUserId: DELEGATOR, createdAt: new Date(),
    ...opts.publication,
  };
  h.state.flow = { id: FLOW_ID, orgId: ORG_ID, partnerId: null, status: 'enabled', name: 'Disk cleanup', enabledPublicationSeq: 1, ...opts.flow };
  h.state.run = {
    id: RUN_ID, orgId: ORG_ID, flowId: FLOW_ID, flowVersionId: PUB_ID, definitionVersion: 1,
    triggerKind: 'manual', triggeredVia: 'ui', triggerPayload: { kind: 'manual', orgId: ORG_ID, firedAt: '2026-10-25T00:00:00.000Z' },
    inputs: opts.inputs ?? {}, status: 'queued', preApprovalsHonored: false, currentStepId: null, currentItemIndex: null,
    resumeSeq: 0, leaseToken: null, leaseExpiresAt: null, wakeAt: null, dedupeKey: 'manual:x', chainDepth: 1,
    causedByRunId: 'bbbbbbbb-0000-4000-8000-0000000000ff', triggeredByUserId: null, aiSessionId: null, activeMs: 0,
    lastHeartbeatAt: null, cancelRequestedAt: null, bodiesPrunedAt: null, errorCode: null, error: null,
    startedAt: null, finishedAt: null, createdAt: new Date(), updatedAt: new Date(),
    ...opts.run,
  };
}

/** A ledger row as the runner (or the claim) would have written it. */
function ledger(row: Row): void {
  h.state.steps.push({
    id: newUuid(), runId: RUN_ID, orgId: ORG_ID, itemIndex: null, attempt: 1, toolSource: 'core', tier: 1,
    approvalMode: 'none', renderedInput: {}, output: null, outputTruncated: false, errorCode: null, error: null,
    actionIntentId: null, approvedByUserId: null, startedAt: new Date(), finishedAt: null, durationMs: null,
    tool: `tool_${row.stepId}`,
    ...row,
  });
}

function makeJob() {
  return {
    id: `flow-run-${RUN_ID}-0`,
    name: 'flow-run-slice',
    data: { runId: RUN_ID },
    token: 'job-lock-token',
    moveToDelayed: vi.fn(async (_ts: number, _token?: string) => { h.log.push('job:moveToDelayed'); }),
  };
}

async function run(job = makeJob()) {
  await processFlowRunJob(job as never, job.token);
  return job;
}

const completed = (output: unknown = { ok: true }) => ({ kind: 'completed', output, truncated: false, renderedInput: {} });
const execOrder = () => h.execute.mock.calls.map(([i]) => {
  const input = i as { step: { id: string }; itemIndex: number | null };
  return input.itemIndex === null ? input.step.id : `${input.step.id}[${input.itemIndex}]`;
});
const stepRow = (stepId: string, itemIndex: number | null = null, attempt?: number) => {
  const rows = h.state.steps.filter((s) => s.stepId === stepId && (s.itemIndex ?? null) === itemIndex);
  return attempt === undefined ? rows.sort((a, b) => b.attempt - a.attempt)[0] : rows.find((r) => r.attempt === attempt);
};

beforeEach(() => {
  vi.clearAllMocks();
  h.log.length = 0;
  h.state.steps = [];
  h.state.intents = new Map();
  h.state.otherRunning = false;
  h.state.ownerRunning = 0;
  h.state.orgPartnerId = PARTNER_ID;
  h.maxRunning = 20;
  h.patches.length = 0;
  h.forEachMaxParallel = 5;
  h.flowsEnabled.mockReturnValue(true);
  h.assertDelegatorAuthority.mockResolvedValue(true);
  h.execute.mockImplementation(async (i: { step: { id: string } }) => completed({ from: i.step.id }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('processFlowRunJob — the happy path', () => {
  it('three tier-1 steps complete in order', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    await run();
    expect(execOrder()).toEqual(['a', 'b', 'c']);
    // each step sees the earlier outputs in scope
    const bInput = h.execute.mock.calls[1]![0] as { scope: { steps: Record<string, unknown> } };
    expect(bInput.scope.steps).toEqual({ a: { output: { from: 'a' }, status: 'completed' } });
    expect(h.state.run!.status).toBe('completed');
    expect(h.state.run!.finishedAt).toBeInstanceOf(Date);
    expect(h.state.run!.leaseToken).toBeNull();
    expect(h.state.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'completed'], ['b', 'completed'], ['c', 'completed']]);
    expect(h.state.steps.every((s) => s.output !== null && s.finishedAt instanceof Date)).toBe(true);
  });

  it('skipped step leaves status skipped and output null', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }] });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (i.step.id === 'a' ? { kind: 'skipped' } : completed()));
    await run();
    expect(stepRow('a')).toMatchObject({ status: 'skipped', output: null });
    expect(h.state.run!.status).toBe('completed');
  });

  it('completion publishes flow.run.completed after commit', async () => {
    seed({ steps: [{ id: 'a' }] });
    await run();
    expect(h.publishEvent).toHaveBeenCalledTimes(1);
    expect(h.publishEvent).toHaveBeenCalledWith(
      'flow.run.completed',
      ORG_ID,
      { flowId: FLOW_ID, runId: RUN_ID, chainDepth: 1, status: 'completed' },
      'flow-runner',
      { flowRunId: RUN_ID, flowChainDepth: 1 },
    );
    const commit = h.log.lastIndexOf('run:completed');
    expect(h.log.indexOf('tx:commit', commit)).toBeGreaterThan(commit);
    expect(h.log.indexOf('publish:flow.run.completed')).toBeGreaterThan(h.log.indexOf('tx:commit', commit));
  });
});

describe('processFlowRunJob — approvals', () => {
  it('tier-3 step parks and job returns', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], tiers: { b: 3 } });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (
      i.step.id === 'b' ? { kind: 'park_approval', intentId: INTENT_1, renderedInput: { scriptId: 'x' } } : completed()));
    await run();
    expect(execOrder()).toEqual(['a', 'b']);
    expect(stepRow('b')).toMatchObject({ status: 'awaiting_approval', approvalMode: 'intent', actionIntentId: INTENT_1, finishedAt: null });
    expect(h.state.run).toMatchObject({ status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1, leaseToken: null, finishedAt: null });
    expect(h.publishEvent).not.toHaveBeenCalled();
  });

  it('approve wake copies intent result and continues', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1, startedAt: new Date() } });
    ledger({ stepId: 'a', status: 'completed', output: { from: 'a' }, finishedAt: new Date() });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { cleaned: 12 }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(execOrder()).toEqual(['c']);
    expect(stepRow('b')).toMatchObject({ status: 'completed', output: { cleaned: 12 }, approvedByUserId: APPROVER });
    const cInput = h.execute.mock.calls[0]![0] as { scope: { steps: Record<string, { output: unknown }> } };
    expect(cInput.scope.steps.b!.output).toEqual({ cleaned: 12 });
    expect(h.state.run!.status).toBe('completed');
  });

  it('approved wake from awaiting_approval reaches running and completes (runAdmission NOT mocked)', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 }, run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1 } });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: {}, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(h.log).toContain('run:running(slot)');
    expect(h.log.indexOf('run:running(slot)')).toBeLessThan(h.log.indexOf('step=:a#1:completed'));
    expect(h.state.run!.status).toBe('completed');
  });

  it('deny fails the run rejected', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'a', status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'rejected', result: null, errorCode: null, executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'rejected' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'rejected' });
    expect(h.publishEvent).toHaveBeenCalledWith('flow.run.failed', ORG_ID, expect.objectContaining({ status: 'failed' }), 'flow-runner', expect.anything());
  });

  it('expired intent expires the run', async () => {
    seed({ steps: [{ id: 'b' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'expired', result: null, errorCode: null, executedAt: null, decidedByUserId: null });
    await run();
    expect(h.state.run!.status).toBe('expired');
    expect(h.state.run!.finishedAt).toBeInstanceOf(Date);
    expect(stepRow('b')!.status).toBe('cancelled');
  });

  it('an intent cancelled no_eligible_approvers fails the run with that code', async () => {
    seed({ steps: [{ id: 'b' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'cancelled', result: null, errorCode: 'no_eligible_approvers', executedAt: null, decidedByUserId: null });
    await run();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'no_eligible_approvers' });
  });

  it('release execution_lost becomes unknown_outcome despite onFailure continue', async () => {
    seed({ steps: [{ id: 'b', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'failed', result: null, errorCode: 'execution_lost', executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')!.status).toBe('unknown_outcome');
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: DELEGATOR, orgId: ORG_ID }));
  });

  it('release execution_error with executed: true is unknown_outcome; without it the step fails and onFailure applies', async () => {
    seed({ steps: [{ id: 'b', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'failed', result: null, errorCode: 'revalidation_failed', executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
    expect(execOrder()).toEqual(['c']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  // Review finding 4: a COMPLETED intent whose result reports an error (the
  // release worker exempts `{ success: false, error }`) is not a completed step.
  it('a completed intent whose result is { success: false, error } fails the step (onFailure stop)', async () => {
    seed({ steps: [{ id: 'b' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { success: false, error: 'Service not found' }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'step_failed', approvedByUserId: APPROVER });
    expect(stepRow('b')!.error).toContain('Service not found');
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a completed intent whose result is an error continues under onFailure continue', async () => {
    seed({ steps: [{ id: 'b', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { success: false, error: 'nope' }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
    expect(execOrder()).toEqual(['c']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a completed TENANT-tool intent is not re-classified (its own isError already decided it)', async () => {
    seed({ steps: [{ id: 'b', tool: 'acme__restart' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', tool: 'acme__restart', toolSource: 'tenant', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { error: 'partial', restarted: 2 }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(stepRow('b')).toMatchObject({ status: 'completed', output: { error: 'partial', restarted: 2 } });
    expect(h.state.run!.status).toBe('completed');
  });

  it('a completed run_script intent whose device the server timed out is unknown_outcome', async () => {
    seed({ steps: [{ id: 'b', tool: 'run_script', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', tool: 'run_script', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, {
      id: INTENT_1, status: 'completed', errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER,
      result: { results: { d1: { status: 'timeout', error: 'Command timed out', timedOutBy: 'server' } } },
    });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')).toMatchObject({ status: 'unknown_outcome', errorCode: 'unknown_outcome' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: DELEGATOR }));
  });

  // Round-2 review: the release worker stores a result over MAX_RESULT_BYTES
  // as `{ truncated: true }` — the per-device verdict is gone, so fail closed.
  it('a completed run_script intent whose stored result was truncated is unknown_outcome (cannot be verified)', async () => {
    seed({ steps: [{ id: 'b', tool: 'run_script', onFailure: 'continue' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', tool: 'run_script', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { truncated: true }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')).toMatchObject({ status: 'unknown_outcome', errorCode: 'unknown_outcome', approvedByUserId: APPROVER });
    expect(stepRow('b')!.error).toMatch(/too large/i);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
  });

  it('a truncated result of a tool without per-device results stays completed', async () => {
    seed({ steps: [{ id: 'b' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { truncated: true }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(stepRow('b')!.status).toBe('completed');
    expect(h.state.run!.status).toBe('completed');
  });

  it('a completed run_script intent where every device sat in a maintenance window fails the step', async () => {
    seed({ steps: [{ id: 'b', tool: 'run_script' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', tool: 'run_script', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, {
      id: INTENT_1, status: 'completed', errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER,
      result: { results: { d1: { status: 'suppressed', suppressedBy: 'maintenance_window', message: 'window open' } } },
    });
    await run();
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
    expect(stepRow('b')!.error).toMatch(/maintenance window/i);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a spurious wake (intent still pending) releases the lease and returns', async () => {
    seed({ steps: [{ id: 'b' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'pending_approval', result: null, errorCode: null, executedAt: null, decidedByUserId: null });
    await run();
    expect(h.state.run).toMatchObject({ status: 'awaiting_approval', leaseToken: null });
    expect(h.log).not.toContain('run:running(slot)');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('approval wake on for-each item 1 of 3 continues at item 2 (one intent per item, item 0 executed once)', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }],
      tiers: { fix: 3 },
      inputs: { hosts: ['h1', 'h2', 'h3'] },
      run: { status: 'awaiting_approval', currentStepId: 'fix', currentItemIndex: 1, resumeSeq: 2 },
    });
    ledger({ stepId: 'fix', itemIndex: 0, tier: 3, status: 'completed', approvalMode: 'intent', actionIntentId: INTENT_1, output: { host: 'h1' }, finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 1, tier: 3, status: 'awaiting_approval', approvalMode: 'intent', actionIntentId: INTENT_2 });
    h.state.intents.set(INTENT_2, { id: INTENT_2, status: 'completed', result: { host: 'h2' }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    h.execute.mockImplementation(async () => completed({ host: 'h3' }));
    await run();
    expect(execOrder()).toEqual(['fix[2]']);
    expect((h.execute.mock.calls[0]![0] as { item: unknown }).item).toBe('h3');
    expect(stepRow('fix', 1)).toMatchObject({ status: 'completed', output: { host: 'h2' } });
    expect(h.state.run!.status).toBe('completed');
  });
});

describe('processFlowRunJob — worker death', () => {
  it('stalled tier-3 step becomes unknown_outcome', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], tiers: { b: 3 }, run: {
      status: 'running', currentStepId: 'b', startedAt: new Date(),
      leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1000),
    } });
    ledger({ stepId: 'a', status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'b', status: 'running', tier: 3, approvalMode: 'pre_approved' });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('b')).toMatchObject({ status: 'unknown_outcome', errorCode: 'unknown_outcome' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: DELEGATOR }));
    expect(h.publishEvent).toHaveBeenCalledWith('flow.run.failed', ORG_ID, expect.objectContaining({ runId: RUN_ID }), 'flow-runner', expect.anything());
  });

  it('stalled tier-1 step retries', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }], run: {
      status: 'running', currentStepId: 'b', startedAt: new Date(),
      leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1000),
    } });
    ledger({ stepId: 'a', status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'b', status: 'running', tier: 1 });
    await run();
    expect(execOrder()).toEqual(['b']);
    expect(stepRow('b', null, 1)).toMatchObject({ status: 'failed', errorCode: 'worker_lost' });
    expect(stepRow('b', null, 2)).toMatchObject({ status: 'completed' });
    expect(h.state.run!.status).toBe('completed');
  });

  it('a live lease is never taken over (another slice owns the run)', async () => {
    seed({ steps: [{ id: 'a' }], run: { status: 'running', leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() + 60_000) } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run!.leaseToken).toBe('aaaaaaaa-0000-4000-8000-0000000000dd');
  });

  it('stalled run is re-claimed by its own slot and not delayed forever', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }], run: {
      status: 'running', currentStepId: 'a', startedAt: new Date(),
      leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1000),
    } });
    ledger({ stepId: 'a', status: 'completed', finishedAt: new Date() });
    h.state.ownerRunning = 20; // the owner is at its cap; the stalled run IS one of those
    const job = await run();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(execOrder()).toEqual(['b']);
    expect(h.state.run!.status).toBe('completed');
  });

  it('stalled redelivery on item 2 only retries item 2 (tier 1)', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }], inputs: { hosts: ['h1', 'h2', 'h3'] },
      run: { status: 'running', currentStepId: 'fix', currentItemIndex: 2, leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 1, status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 2, status: 'running' });
    await run();
    expect(execOrder()).toEqual(['fix[2]']);
    expect(stepRow('fix', 2, 1)).toMatchObject({ status: 'failed', errorCode: 'worker_lost' });
    expect(stepRow('fix', 2, 2)!.status).toBe('completed');
    expect(h.state.run!.status).toBe('completed');
  });

  it('stalled redelivery on item 2 only unknowns item 2 (tier 3)', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }], tiers: { fix: 3 }, inputs: { hosts: ['h1', 'h2', 'h3'] },
      run: { status: 'running', currentStepId: 'fix', currentItemIndex: 2, leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, tier: 3, status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 1, tier: 3, status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 2, tier: 3, status: 'running', approvalMode: 'pre_approved' });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('fix', 0)!.status).toBe('completed');
    expect(stepRow('fix', 1)!.status).toBe('completed');
    expect(stepRow('fix', 2)!.status).toBe('unknown_outcome');
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
  });

  it('a 900 s step keeps its lease (fake timers) and reconciler (c) does not enqueue', async () => {
    vi.useFakeTimers();
    seed({ steps: [{ id: 'slow', timeoutSec: 3600 }] });
    let leaseHeldThroughout = true;
    h.execute.mockImplementation(async () => {
      for (let t = 0; t < 900; t += 30) {
        await new Promise((r) => setTimeout(r, 30_000));
        // reconciler clause (c): status = 'running' AND lease_expires_at < now()
        const run = h.state.run!;
        if (run.status === 'running' && run.leaseExpiresAt.getTime() < Date.now()) leaseHeldThroughout = false;
      }
      return completed();
    });
    const job = makeJob();
    const done = processFlowRunJob(job as never, job.token);
    await vi.advanceTimersByTimeAsync(901_000);
    await done;
    expect(leaseHeldThroughout).toBe(true);
    expect(h.state.run!.status).toBe('completed');
    expect(h.state.run!.activeMs).toBeGreaterThanOrEqual(900_000);
  });
});

describe('processFlowRunJob — failures', () => {
  it('onFailure continue proceeds and run ends failed', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b', onFailure: 'continue' }, { id: 'c' }] });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (
      i.step.id === 'b' ? { kind: 'failed', code: 'step_failed', message: 'boom', policy: false, renderedInput: {} } : completed()));
    await run();
    expect(execOrder()).toEqual(['a', 'b', 'c']);
    expect(stepRow('b')).toMatchObject({ status: 'failed', errorCode: 'step_failed', error: 'boom' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
    expect(h.publishEvent).toHaveBeenCalledWith('flow.run.failed', ORG_ID, expect.objectContaining({ status: 'failed' }), 'flow-runner', expect.anything());
  });

  it('onFailure stop fails the run', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (
      i.step.id === 'b' ? { kind: 'failed', code: 'step_timeout', message: 'slow', policy: false } : completed()));
    await run();
    expect(execOrder()).toEqual(['a', 'b']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_timeout' });
  });

  it('policy failure ignores onFailure continue', async () => {
    seed({ steps: [{ id: 'a', onFailure: 'continue' }, { id: 'b' }] });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (
      i.step.id === 'a' ? { kind: 'failed', code: 'reference_not_owned', message: 'nope', policy: true } : completed()));
    await run();
    expect(execOrder()).toEqual(['a']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'reference_not_owned' });
    expect(h.pauseFlow).not.toHaveBeenCalled();
  });

  // #12418 W02 (E4): an over-limit fleet step's refusal record is stored on its step row.
  it('a policy failure with an output stores the output on the failed step row', async () => {
    seed({ steps: [{ id: 'a' }] });
    const output = { resolvedCount: 11, ceiling: 10, selectorKind: 'fleetFilter' };
    h.execute.mockResolvedValue({ kind: 'failed', code: 'targets_over_cap', message: 'too many', policy: true, output, renderedInput: {} });
    await run();
    expect(stepRow('a')).toMatchObject({ status: 'failed', errorCode: 'targets_over_cap', output });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'targets_over_cap' });
  });

  it('binding_drift pauses the flow', async () => {
    seed({ steps: [{ id: 'a' }], tiers: { a: 3 } });
    h.execute.mockResolvedValue({ kind: 'failed', code: 'binding_drift', message: 'changed', policy: true, approvalMode: 'pre_approved' });
    await run();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'binding_drift', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'binding_drift' });
    expect(stepRow('a')).toMatchObject({ status: 'failed', approvalMode: 'pre_approved' });
  });

  it.each(['drift', 'tool_unavailable', 'tool_blocked'] as const)('tool revision drift pauses the flow (%s)', async (code) => {
    seed({ steps: [{ id: 'a' }] });
    h.execute.mockResolvedValue({ kind: 'failed', code, message: 'moved', policy: true });
    await run();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'drift', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: code });
    expect(h.createNotification).not.toHaveBeenCalled(); // pauseFlow notifies; the runner does not double up
  });

  it('a tier ≥ 2 unknown_outcome from the executor fails the run and notifies', async () => {
    seed({ steps: [{ id: 'a', onFailure: 'continue' }, { id: 'b' }], tiers: { a: 2 } });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => (
      i.step.id === 'a' ? { kind: 'unknown_outcome', message: 'timed out', renderedInput: {} } : completed()));
    await run();
    expect(execOrder()).toEqual(['a']);
    expect(stepRow('a')!.status).toBe('unknown_outcome');
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.createNotification).toHaveBeenCalledTimes(1);
  });

  it('run_timeout after 3600 s active', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    seed({ steps: [{ id: 'a' }, { id: 'b' }] });
    h.execute.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 3_600_001);
      return completed();
    });
    await run();
    expect(execOrder()).toEqual(['a']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'run_timeout' });
  });

  it('for-each items over maxItems fails too_many_items', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', maxItems: 2 } }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('fix')).toMatchObject({ status: 'failed', errorCode: 'too_many_items', itemIndex: null });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'too_many_items' });
  });

  it('non-array items fails', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }], inputs: { hosts: 'h1,h2' } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('fix')!.status).toBe('failed');
    expect(h.state.run!.status).toBe('failed');
  });

  it('a for-each item failing under continue runs the rest and fails the step', async () => {
    seed({ steps: [{ id: 'fix', onFailure: 'continue', forEach: { items: 'inputs.hosts' } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => (
      i.itemIndex === 1 ? { kind: 'failed', code: 'step_failed', message: 'x', policy: false } : completed()));
    await run();
    expect(execOrder()).toEqual(['fix[0]', 'fix[1]', 'fix[2]', 'after']);
    const afterScope = (h.execute.mock.calls[3]![0] as { scope: { steps: Record<string, { status: string; output: unknown }> } }).scope.steps.fix!;
    expect(afterScope.status).toBe('failed');
    expect(afterScope.output).toEqual([{ ok: true }, null, { ok: true }]);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a for-each item failing under stop ends the step there', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => (
      i.itemIndex === 1 ? { kind: 'failed', code: 'step_failed', message: 'x', policy: false } : completed()));
    await run();
    expect(execOrder()).toEqual(['fix[0]', 'fix[1]']);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });
});

describe('processFlowRunJob — W5 parallel for-each (#5220 A7)', () => {
  /** Items that each wait for an explicit release, to observe overlap and finish order. */
  function gated() {
    let inFlight = 0;
    let max = 0;
    const gates = new Map<number, () => void>();
    h.execute.mockImplementation(async (i: { itemIndex: number | null; step: { id: string } }) => {
      if (i.itemIndex === null) return completed({ from: i.step.id });
      inFlight += 1;
      max = Math.max(max, inFlight);
      await new Promise<void>((resolve) => gates.set(i.itemIndex!, resolve));
      inFlight -= 1;
      return completed({ item: i.itemIndex });
    });
    const open = async (i: number) => {
      for (let n = 0; n < 50 && !gates.has(i); n++) await new Promise((r) => setTimeout(r, 0));
      gates.get(i)!();
      await new Promise((r) => setTimeout(r, 0));
    };
    return { open, get max() { return max; } };
  }

  it('a tier-1 step with concurrency 3 overlaps its items and keeps their outputs in order', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    const g = gated();
    const job = run();
    await g.open(2);
    await g.open(0);
    await g.open(3);
    await g.open(1);
    await job;
    expect(g.max).toBe(3);
    const afterScope = (h.execute.mock.calls.find(([i]) => (i as { step: { id: string } }).step.id === 'after')![0] as {
      scope: { steps: Record<string, { status: string; output: unknown }> };
    }).scope.steps.fix!;
    expect(afterScope).toEqual({ status: 'completed', output: [{ item: 0 }, { item: 1 }, { item: 2 }, { item: 3 }] });
    expect(h.state.run!.status).toBe('completed');
    for (const i of [0, 1, 2, 3]) expect(stepRow('fix', i)).toMatchObject({ status: 'completed', attempt: 1 });
  });

  it('concurrency is capped by FLOW_FOREACH_MAX_PARALLEL', async () => {
    h.forEachMaxParallel = 2;
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 5 } }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    const g = gated();
    const job = run();
    for (const i of [0, 1, 2, 3]) await g.open(i);
    await job;
    expect(g.max).toBe(2);
    expect(h.state.run!.status).toBe('completed');
  });

  it('item checkpoints never patch activeMs or the cursor; one batch checkpoint does', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    await run();
    const itemPatches = h.patches.filter((p) => Object.keys(p).length === 0);
    // insert + outcome per item, all empty run patches
    expect(itemPatches.length).toBe(6);
    const batch = h.patches.filter((p) => p.currentStepId === 'after' && p.currentItemIndex === null && 'activeMs' in p);
    expect(batch.length).toBeGreaterThanOrEqual(1);
    // No item-level patch ever names an item cursor.
    expect(h.patches.some((p) => p.currentStepId === 'fix' && typeof p.currentItemIndex === 'number')).toBe(false);
    expect(h.state.run!.status).toBe('completed');
  });

  it('stop: the first failure launches nothing more, awaits in-flight items and fails the run', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 2 } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => (
      i.itemIndex === 0 ? { kind: 'failed', code: 'step_failed', message: 'boom', policy: false } : completed({ item: i.itemIndex })));
    await run();
    expect(execOrder().filter((x) => x.startsWith('fix['))).toEqual(['fix[0]', 'fix[1]']);
    expect(execOrder()).not.toContain('after');
    expect(stepRow('fix', 1)!.status).toBe('completed');
    expect(stepRow('fix', 2)).toBeUndefined();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('continue: every item runs, the step fails and the run ends failed', async () => {
    seed({ steps: [{ id: 'fix', onFailure: 'continue', forEach: { items: 'inputs.hosts', concurrency: 3 } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null; step: { id: string } }) => (
      i.itemIndex === 1 ? { kind: 'failed', code: 'step_failed', message: 'x', policy: false } : completed({ from: i.step.id, item: i.itemIndex })));
    await run();
    expect(execOrder().filter((x) => x.startsWith('fix[')).sort()).toEqual(['fix[0]', 'fix[1]', 'fix[2]']);
    const afterScope = (h.execute.mock.calls.find(([i]) => (i as { step: { id: string } }).step.id === 'after')![0] as {
      scope: { steps: Record<string, { status: string; output: unknown }> };
    }).scope.steps.fix!;
    expect(afterScope.status).toBe('failed');
    expect((afterScope.output as unknown[])[1]).toBeNull();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a tier-2 unknown outcome in the batch ends the run unknown_outcome', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 2 } }], tiers: { fix: 2 }, inputs: { hosts: ['h1', 'h2'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => (
      i.itemIndex === 1 ? { kind: 'unknown_outcome', message: 'timed out', renderedInput: {} } : completed()));
    await run();
    expect(stepRow('fix', 1)!.status).toBe('unknown_outcome');
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
  });

  it('cancel between launches stops new items', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 2 } }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => {
      if (i.itemIndex === 0) h.state.run!.cancelRequestedAt = new Date();
      return completed();
    });
    await run();
    expect(execOrder().length).toBeLessThan(4);
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
  });

  it('resume skips items with settled rows (no re-execution)', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }], inputs: { hosts: ['h1', 'h2', 'h3'] },
      run: { status: 'running', currentStepId: 'fix', currentItemIndex: null, leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, status: 'completed', output: { prev: 0 }, finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 2, status: 'completed', output: { prev: 2 }, finishedAt: new Date() });
    await run();
    expect(execOrder()).toEqual(['fix[1]']);
    expect(h.state.run!.status).toBe('completed');
  });

  it('two stalled running tier-1 rows both retry', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }], inputs: { hosts: ['h1', 'h2', 'h3'] },
      run: { status: 'running', currentStepId: 'fix', leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, status: 'running' });
    ledger({ stepId: 'fix', itemIndex: 1, status: 'completed', finishedAt: new Date() });
    ledger({ stepId: 'fix', itemIndex: 2, status: 'running' });
    await run();
    expect(execOrder().sort()).toEqual(['fix[0]', 'fix[2]']);
    for (const i of [0, 2]) {
      expect(stepRow('fix', i, 1)).toMatchObject({ status: 'failed', errorCode: 'worker_lost' });
      expect(stepRow('fix', i, 2)!.status).toBe('completed');
    }
    expect(h.state.run!.status).toBe('completed');
  });

  it('a stalled running tier-2 row is unknown_outcome', async () => {
    seed({
      steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }], tiers: { fix: 2 }, inputs: { hosts: ['h1', 'h2'] },
      run: { status: 'running', currentStepId: 'fix', leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, tier: 2, status: 'running' });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
  });

  it('a drift failure finishing while a cancel halts the batch still pauses the flow (PR review)', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 2 } }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => {
      if (i.itemIndex === 0) { h.state.run!.cancelRequestedAt = new Date(); return completed(); }
      await new Promise((r) => setTimeout(r, 5));
      return { kind: 'failed', code: 'tool_unavailable', message: 'gone', policy: true, renderedInput: {} };
    });
    await run();
    expect(h.state.run).toMatchObject({ status: 'cancelled' });
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'drift', expect.anything());
  });

  it('lost lease mid-batch launches nothing more and writes nothing', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 2 } }], inputs: { hosts: ['h1', 'h2', 'h3', 'h4'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => {
      // Another slice took the run over while item 0 ran.
      if (i.itemIndex === 0) h.state.run!.leaseToken = 'aaaaaaaa-0000-4000-8000-0000000000ee';
      return completed();
    });
    await run();
    expect(execOrder().length).toBeLessThanOrEqual(2);
    expect(h.state.run!.status).toBe('running');
    expect(stepRow('fix', 2)).toBeUndefined();
  });

  it('a tier-3 step with concurrency still runs its items one at a time (sequential W04 path)', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts', concurrency: 3 } }], tiers: { fix: 3 }, inputs: { hosts: ['h1', 'h2'] } });
    const g = gated();
    const job = run();
    await g.open(0);
    await g.open(1);
    await job;
    expect(g.max).toBe(1);
  });
});

describe('processFlowRunJob — waits', () => {
  it('wait re-enqueues with delay and excludes waited time from active_ms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-25T10:00:00.000Z'));
    seed({ steps: [{ id: 'pause', tool: 'wait', input: { minutes: 10 } }, { id: 'b' }] });
    h.execute.mockImplementation(async (i: { step: { id: string } }) => {
      if (i.step.id === 'pause') {
        const resumeAt = new Date(Date.now() + 600_000);
        return { kind: 'park_wait', resumeAt, output: { waitUntil: resumeAt.toISOString() }, renderedInput: { minutes: 10 } };
      }
      vi.setSystemTime(Date.now() + 2_000);
      return completed();
    });
    await run();
    expect(h.state.run).toMatchObject({ status: 'waiting', resumeSeq: 1, leaseToken: null });
    expect(h.state.run!.wakeAt.toISOString()).toBe('2026-10-25T10:10:00.000Z');
    expect(stepRow('pause')).toMatchObject({ status: 'completed', output: { waitUntil: '2026-10-25T10:10:00.000Z' } });
    expect(h.enqueueFlowRunSlice).toHaveBeenCalledWith(RUN_ID, { delayMs: 600_000 });

    vi.setSystemTime(new Date('2026-10-25T10:10:00.500Z'));
    await run();
    expect(execOrder()).toEqual(['pause', 'b']);
    expect(h.state.run!.status).toBe('completed');
    expect(h.state.run!.wakeAt).toBeNull();
    expect(h.state.run!.activeMs).toBeLessThan(10_000);
  });

  it('wait step is completed at park and resume starts at the next step', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'pause', tool: 'wait', input: { minutes: 1 } }, { id: 'c' }], run: {
      status: 'waiting', wakeAt: new Date(Date.now() - 1000), currentStepId: 'pause', resumeSeq: 1, startedAt: new Date(),
    } });
    ledger({ stepId: 'a', status: 'completed', output: { from: 'a' }, finishedAt: new Date() });
    ledger({ stepId: 'pause', tool: 'wait', toolSource: 'builtin', status: 'completed', output: { waitUntil: 'x' }, finishedAt: new Date() });
    await run();
    expect(execOrder()).toEqual(['c']);
    expect(h.state.run!.status).toBe('completed');
  });

  it('early wake of a waiting run returns without work', async () => {
    seed({ steps: [{ id: 'a' }], run: { status: 'waiting', wakeAt: new Date(Date.now() + 60_000), currentStepId: 'a', resumeSeq: 1 } });
    await run();
    expect(h.log).not.toContain('lease:acquire');
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run!.status).toBe('waiting');
  });
});

describe('processFlowRunJob — slice preconditions', () => {
  it('flag off fails the run flows_disabled without executing', async () => {
    h.flowsEnabled.mockReturnValue(false);
    seed({ steps: [{ id: 'a' }] });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'flows_disabled' });
  });

  it('inactive delegator pauses the flow', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'a' }] });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'delegator_inactive', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'delegator_inactive' });
  });

  it('delegator removed from the org pauses the flow (re-resolved in the owner scope)', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'a' }] });
    await run();
    expect(h.assertDelegatorAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ enabledByUserId: DELEGATOR }),
      { orgId: ORG_ID, partnerId: PARTNER_ID },
      expect.anything(),
    );
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'delegator_inactive', { expectedPublicationSeq: 1 });
  });

  it('a partner-wide flow checks the delegator in the partner scope', async () => {
    seed({ steps: [{ id: 'a' }], flow: { orgId: null, partnerId: PARTNER_ID }, publication: { orgId: null, partnerId: PARTNER_ID } });
    await run();
    expect(h.assertDelegatorAuthority).toHaveBeenCalledWith(expect.anything(), { orgId: null, partnerId: PARTNER_ID }, expect.anything());
    expect(h.state.run!.status).toBe('completed');
  });

  it('inactive delegator on resume pauses the flow', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'b' }, { id: 'c' }], tiers: { b: 3 }, run: { status: 'awaiting_approval', currentStepId: 'b', resumeSeq: 1 } });
    ledger({ stepId: 'b', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { cleaned: 3 }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'delegator_inactive', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'delegator_inactive' });
    expect(h.execute).not.toHaveBeenCalled();
    // Review finding 3: the approved step EXECUTED - its row records that
    // (result + approver), never `cancelled`.
    expect(stepRow('b')).toMatchObject({ status: 'completed', output: { cleaned: 3 }, approvedByUserId: APPROVER });
    expect(stepRow('c')).toBeUndefined();
  });

  // Review finding 6: the slice hands the PARSED publication to the delegator
  // check so rule 7 (still holds every step's permissions) is re-applied.
  it('the delegator check receives the parsed publication (rule 7); a demoted delegator pauses the flow', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'a' }] });
    await run();
    expect(h.assertDelegatorAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ enabledByUserId: DELEGATOR }),
      { orgId: ORG_ID, partnerId: PARTNER_ID },
      {
        doc: expect.objectContaining({ steps: [expect.objectContaining({ id: 'a', tool: 'tool_a' })] }),
        pins: [expect.objectContaining({ stepId: 'a', tool: 'tool_a' })],
      },
    );
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'delegator_inactive', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'delegator_inactive' });
  });

  // Review finding 3: an early end (cancel, flag, drift, delegator) must not
  // overwrite what a TERMINAL parked intent says happened.
  it('cancel requested + a completed parked intent: step completed with output and approver, run cancelled', async () => {
    seed({
      steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 },
      run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1, cancelRequestedAt: new Date() },
    });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { cleaned: 12 }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('a')).toMatchObject({ status: 'completed', output: { cleaned: 12 }, approvedByUserId: APPROVER });
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it('cancel requested + execution_lost parked intent: step unknown_outcome, run failed unknown_outcome with the notification', async () => {
    seed({
      steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 },
      run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1, cancelRequestedAt: new Date() },
    });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'failed', result: null, errorCode: 'execution_lost', executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(stepRow('a')).toMatchObject({ status: 'unknown_outcome', errorCode: 'unknown_outcome', approvedByUserId: APPROVER });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: DELEGATOR, orgId: ORG_ID }));
  });

  it('an inactive delegator + a may-have-run parked intent: unknown_outcome outranks delegator_inactive (the flow still pauses)', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'a' }], tiers: { a: 3 }, run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1 } });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'failed', result: null, errorCode: 'execution_error', executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(stepRow('a')).toMatchObject({ status: 'unknown_outcome' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'unknown_outcome' });
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'delegator_inactive', { expectedPublicationSeq: 1 });
  });

  it('flag off + a completed parked intent: step completed, run failed flows_disabled', async () => {
    h.flowsEnabled.mockReturnValue(false);
    seed({ steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 }, run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1 } });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'completed', result: { ok: 1 }, errorCode: null, executedAt: new Date(), decidedByUserId: APPROVER });
    await run();
    expect(stepRow('a')).toMatchObject({ status: 'completed', output: { ok: 1 } });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'flows_disabled' });
  });

  it('flag off never ends a run whose parked intent is still executing (the release worker owns it)', async () => {
    h.flowsEnabled.mockReturnValue(false);
    seed({ steps: [{ id: 'a' }], tiers: { a: 3 }, run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1 } });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'executing', result: null, errorCode: null, executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(stepRow('a')!.status).toBe('awaiting_approval');
    expect(h.state.run).toMatchObject({ status: 'awaiting_approval', leaseToken: null });
  });

  it('cancel requested + a pending (never-run) parked intent: step cancelled, run cancelled', async () => {
    seed({
      steps: [{ id: 'a' }], tiers: { a: 3 },
      run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1, cancelRequestedAt: new Date() },
    });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'pending_approval', result: null, errorCode: null, executedAt: null, decidedByUserId: null });
    await run();
    expect(stepRow('a')).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
  });

  // Round-2 review: Alice (delegator of publication 1) is demoted, F pauses;
  // Bob re-enables F on publication 2. A leftover publication-1 run wakes —
  // it must end as drift WITHOUT re-checking Alice or pausing Bob's flow.
  it('a run on a stale publication with a demoted delegator ends drift and never pauses the re-enabled flow', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({
      steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 },
      flow: { enabledPublicationSeq: 2 },
      run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1 },
    });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'rejected', result: null, errorCode: null, executedAt: null, decidedByUserId: APPROVER });
    await run();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'drift' });
    expect(h.pauseFlow).not.toHaveBeenCalled();
    expect(h.assertDelegatorAuthority).not.toHaveBeenCalled();
    expect(h.state.flow).toMatchObject({ status: 'enabled', enabledPublicationSeq: 2 });
  });

  it('a run on a disabled flow ends flow_disabled without a delegator check or a pause', async () => {
    h.assertDelegatorAuthority.mockResolvedValue(false);
    seed({ steps: [{ id: 'a' }], flow: { status: 'disabled', enabledPublicationSeq: null } });
    await run();
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'flow_disabled' });
    expect(h.assertDelegatorAuthority).not.toHaveBeenCalled();
    expect(h.pauseFlow).not.toHaveBeenCalled();
  });

  it('disabled flow cancels a queued run', async () => {
    seed({ steps: [{ id: 'a' }], flow: { status: 'disabled', enabledPublicationSeq: null } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'flow_disabled' });
    expect(h.publishEvent).not.toHaveBeenCalled();
  });

  it('version moved fails drift', async () => {
    seed({ steps: [{ id: 'a' }], flow: { enabledPublicationSeq: 2 } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'drift' });
  });

  it('an unparseable pin fails drift and pauses the flow', async () => {
    seed({ steps: [{ id: 'a' }], publication: { stepPins: [{ stepId: 'a', tool: 'tool_a', source: 'core', tier: 9 }] } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'drift', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'drift' });
  });

  it('an unparseable pre-approval binding fails drift and pauses the flow', async () => {
    seed({ steps: [{ id: 'a' }], publication: { preApprovals: [{ stepId: 'a', lane: 'other' }] } });
    await run();
    expect(h.pauseFlow).toHaveBeenCalledWith(FLOW_ID, 'drift', { expectedPublicationSeq: 1 });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'drift' });
  });

  it('cancel_requested_at cancels the run before any step', async () => {
    seed({ steps: [{ id: 'a' }], run: { cancelRequestedAt: new Date() } });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
  });

  it('a parked run cancelled by the user ends cancelled, never drift', async () => {
    // cancelFlowRun (Task A9): cancel_requested_at first, then the intent is
    // cancelled and its terminal outbox row wakes the run.
    seed({
      steps: [{ id: 'a' }, { id: 'b' }], tiers: { a: 3 },
      run: { status: 'awaiting_approval', currentStepId: 'a', resumeSeq: 1, cancelRequestedAt: new Date() },
    });
    ledger({ stepId: 'a', status: 'awaiting_approval', tier: 3, approvalMode: 'intent', actionIntentId: INTENT_1 });
    h.state.intents.set(INTENT_1, { id: INTENT_1, status: 'cancelled', result: null, errorCode: null, executedAt: null, decidedByUserId: null });
    await run();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
    expect(stepRow('a')!.status).toBe('cancelled');
    expect(h.pauseFlow).not.toHaveBeenCalled();
  });

  it('a terminal run is left alone', async () => {
    seed({ steps: [{ id: 'a' }], run: { status: 'cancelled', finishedAt: new Date() } });
    await run();
    expect(h.log).not.toContain('lease:acquire');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('rejects a malformed payload without touching the run', async () => {
    seed({ steps: [{ id: 'a' }] });
    const job = { ...makeJob(), data: { runId: 'not-a-uuid' } };
    await expect(processFlowRunJob(job as never, job.token)).rejects.toThrow(/Malformed flow-runs job payload/);
    expect(h.log).not.toContain('lease:acquire');
  });
});

describe('processFlowRunJob — slots', () => {
  it('no slot delays without consuming an attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-25T10:00:00.000Z'));
    seed({ steps: [{ id: 'a' }] });
    h.state.otherRunning = true;
    const job = makeJob();
    await expect(processFlowRunJob(job as never, job.token)).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(Date.parse('2026-10-25T10:00:15.000Z'), 'job-lock-token');
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.state.run).toMatchObject({ status: 'queued', leaseToken: null });
  });

  it('slot refusal releases the lease before delaying', async () => {
    seed({ steps: [{ id: 'a' }] });
    h.state.ownerRunning = 20;
    const job = makeJob();
    await expect(processFlowRunJob(job as never, job.token)).rejects.toBeInstanceOf(DelayedError);
    expect(h.log.indexOf('lease:release')).toBeGreaterThan(-1);
    expect(h.log.indexOf('lease:release')).toBeLessThan(h.log.indexOf('job:moveToDelayed'));
  });
});

describe('processFlowRunJob — cancellation and fencing', () => {
  it('cancel between for-each items', async () => {
    seed({ steps: [{ id: 'fix', forEach: { items: 'inputs.hosts' } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    h.execute.mockImplementation(async (i: { itemIndex: number | null }) => {
      if (i.itemIndex === 0) h.state.run!.cancelRequestedAt = new Date(); // an outside cancel lands mid-item
      return completed();
    });
    await run();
    expect(execOrder()).toEqual(['fix[0]']);
    expect(stepRow('fix', 0)!.status).toBe('completed');
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
  });

  it('outside cancel of a running run stops the slice at its next checkpoint', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }] });
    h.execute.mockImplementation(async () => {
      // An outside writer (org merge, disable) terminalizes the run while the step runs.
      Object.assign(h.state.run!, { status: 'cancelled', errorCode: 'org_merged', finishedAt: new Date(), leaseToken: null, leaseExpiresAt: null });
      return completed({ late: true });
    });
    await run();
    expect(execOrder()).toEqual(['a']);
    // the late result is never written: the fenced checkpoint matched zero rows
    expect(stepRow('a')).toMatchObject({ status: 'running', output: null });
    expect(h.state.run).toMatchObject({ status: 'cancelled', errorCode: 'org_merged' });
    expect(h.publishEvent).not.toHaveBeenCalled();
  });

  // Review finding 7: a result dropped because the heartbeat lost the lease is
  // logged with the run and step, never discarded silently.
  it('a heartbeat that loses the lease mid-step drops the result and logs the run and step', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    seed({ steps: [{ id: 'slow', timeoutSec: 600 }, { id: 'next' }] });
    h.execute.mockImplementation(async () => {
      h.state.run!.leaseToken = 'aaaaaaaa-0000-4000-8000-0000000000ee'; // another slice took over
      await new Promise((r) => setTimeout(r, 61_000)); // one renewal tick: it finds the lease gone
      return completed({ late: true });
    });
    const job = makeJob();
    const done = processFlowRunJob(job as never, job.token);
    await vi.advanceTimersByTimeAsync(62_000);
    await done;
    expect(execOrder()).toEqual(['slow']);
    expect(stepRow('slow')).toMatchObject({ status: 'running', output: null });
    const dropped = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('dropped'));
    expect(dropped).toContain(RUN_ID);
    expect(dropped).toContain('step=slow');
    warn.mockRestore();
  });

  it('a superseded lease discards the late result', async () => {
    seed({ steps: [{ id: 'a' }, { id: 'b' }] });
    h.execute.mockImplementation(async () => {
      h.state.run!.leaseToken = 'aaaaaaaa-0000-4000-8000-0000000000ee'; // another slice took over
      return completed({ late: true });
    });
    await run();
    expect(execOrder()).toEqual(['a']);
    expect(stepRow('a')).toMatchObject({ status: 'running', output: null });
    expect(h.state.run!.status).toBe('running');
  });
});

/**
 * #12481 — a for-each step whose step-level `when` is false never fails the
 * run because its items are not a list. The form's on-failure Notify block
 * (emitFailureNoticeSteps) is `a<i>_failed` (resolve_targets) and one notify
 * per channel looping over `steps.a<i>_failed.output.devices`, all under the
 * same `when`; on a run where nothing failed `a<i>_failed` is skipped, its
 * output is null, and the items are not a list.
 */
describe('processFlowRunJob — a for-each step whose when is false (#12481)', () => {
  const SCRIPT_ID = '33333333-3333-4333-8333-333333333333';
  const GROUP_ID = '44444444-4444-4444-8444-444444444444';
  const CHANNEL_A = '55555555-5555-4555-8555-555555555555';
  const CHANNEL_B = '55555555-5555-4555-8555-5555555555bd';

  type ExecInput = {
    step: { id: string; tool: string; when?: string; input: Record<string, unknown> };
    itemIndex: number | null;
    item?: unknown;
    scope: Record<string, unknown>;
  };

  /** Units whose tool body ran (their `when` let them through). */
  let ran: string[];
  /** Notices the notify steps sent: [channelId, item]. */
  let sent: Array<[string, unknown]>;

  const unitName = (i: ExecInput) => (i.itemIndex === null ? i.step.id : `${i.step.id}[${i.itemIndex}]`);

  /** The real executor's step 1 (`when` in the unit scope, `item` bound for a for-each item), then `body`. */
  function whenAware(body: (i: ExecInput) => unknown) {
    h.execute.mockImplementation(async (i: ExecInput) => {
      if (i.step.when !== undefined) {
        const scope = i.itemIndex !== null ? { ...i.scope, item: i.item ?? null } : i.scope;
        const parsed = parseExpr(i.step.when);
        if (!parsed.ok) return { kind: 'failed', code: 'render_failed', message: `when: ${parsed.error}`, policy: false };
        const evaluated = evaluateExpr(parsed.ast, scope as FlowScope);
        if (!evaluated.ok) return { kind: 'failed', code: 'render_failed', message: `when: ${evaluated.error}`, policy: false };
        if (!isTruthy(evaluated.value)) return { kind: 'skipped' };
      }
      ran.push(unitName(i));
      return body(i);
    });
  }

  /** A fleet script, a resolve of its failed set and notify steps, answering as the built-ins would. */
  function formTools(failedDeviceIds: string[]) {
    whenAware((i) => {
      switch (i.step.tool) {
        case 'run_script_on_targets':
          return completed({
            dispatchedDeviceIds: ['d1', 'd2'],
            succeededDeviceIds: ['d1', 'd2'].filter((d) => !failedDeviceIds.includes(d)),
            failedDeviceIds,
            succeededCount: 2 - failedDeviceIds.length,
            failedCount: failedDeviceIds.length,
          });
        case 'resolve_targets':
          return completed({ devices: failedDeviceIds.map((id) => ({ id, hostname: `host-${id}`, failureReason: 'exit 1' })) });
        case 'notify':
          sent.push([String(i.step.input.channelId), i.item ?? null]);
          return completed({ sent: true });
        default:
          return completed({ from: i.step.id });
      }
    });
  }

  /** One script action, on-failure Notify per device (a flow moved from a Job) to two channels, then a second action — compiled by the form. */
  function formDoc(): FlowFormDocument {
    return compileFlowForm({
      name: 'Nightly',
      triggers: [{ id: FORM_TRIGGER_ID, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
      quietPeriodMinutes: 0,
      target: { kind: 'target', target: { type: 'groups', groupIds: [GROUP_ID] } },
      actions: [
        { type: 'run_script', scriptId: SCRIPT_ID, whenOffline: 'queue' },
        { type: 'notify', channelId: CHANNEL_A, title: 'Done', message: 'Cleanup finished', severity: 'info' },
      ],
      onFailure: { mode: 'notify', channelIds: [CHANNEL_A, CHANNEL_B], notice: 'perDevice' },
    });
  }

  function seedDoc(doc: FlowFormDocument, runOverrides?: Row): void {
    seed({ steps: [], run: runOverrides });
    h.state.publication!.definition = structuredClone(doc);
    h.state.publication!.stepPins = doc.steps.map((st) => ({ stepId: st.id, tool: st.tool, source: 'builtin', tier: 1, approvalScope: null }));
  }

  const rowsOf = (stepId: string) => h.state.steps.filter((r) => r.stepId === stepId);
  const scopeSeenBy = (stepId: string) => (h.execute.mock.calls.map(([i]) => i as ExecInput).find((i) => i.step.id === stepId)!)
    .scope.steps as Record<string, { status: string; output: unknown }>;

  beforeEach(() => {
    ran = [];
    sent = [];
  });

  it('the compiled form document has the shape this block covers (guards the fixture)', () => {
    expect(formDoc().steps.map((st) => [st.id, st.tool, st.when !== undefined, st.forEach?.items ?? null])).toEqual([
      ['a0_run_script', 'run_script_on_targets', false, null],
      ['a0_failed', 'resolve_targets', true, null],
      ['a0_failnotice_0', 'notify', true, 'steps.a0_failed.output.devices'],
      ['a0_failnotice_1', 'notify', true, 'steps.a0_failed.output.devices'],
      ['a1_notify', 'notify', false, null],
    ]);
  });

  it('form on-failure Notify, no device failed: the run completes, both notices are skipped, none is sent, the next action runs', async () => {
    seedDoc(formDoc());
    formTools([]);
    await run();
    expect(h.state.run).toMatchObject({ status: 'completed', errorCode: null, error: null });
    expect(ran).toEqual(['a0_run_script', 'a1_notify']);
    expect(sent).toEqual([[CHANNEL_A, null]]); // the second action's own notice only
    expect(stepRow('a0_failed')).toMatchObject({ status: 'skipped', output: null });
    for (const id of ['a0_failnotice_0', 'a0_failnotice_1']) {
      expect(rowsOf(id)).toHaveLength(1);
      expect(stepRow(id)).toMatchObject({ itemIndex: null, attempt: 1, status: 'skipped', output: null, errorCode: null, error: null });
      expect(stepRow(id)!.finishedAt).toBeInstanceOf(Date);
    }
    expect(scopeSeenBy('a1_notify').a0_failnotice_0).toEqual({ status: 'skipped', output: null });
    expect(h.log).toContain('publish:flow.run.completed');
    expect(h.log).not.toContain('publish:flow.run.failed');
    expect(h.pauseFlow).not.toHaveBeenCalled();
  });

  it('form on-failure Notify, one device failed: one notice per channel for that device, as before', async () => {
    seedDoc(formDoc());
    formTools(['d2']);
    await run();
    const d2 = { id: 'd2', hostname: 'host-d2', failureReason: 'exit 1' };
    expect(ran).toEqual(['a0_run_script', 'a0_failed', 'a0_failnotice_0[0]', 'a0_failnotice_1[0]', 'a1_notify']);
    expect(sent).toEqual([[CHANNEL_A, d2], [CHANNEL_B, d2], [CHANNEL_A, null]]);
    for (const id of ['a0_failnotice_0', 'a0_failnotice_1']) {
      expect(rowsOf(id).map((r) => [r.itemIndex, r.status])).toEqual([[0, 'completed']]);
    }
    expect(h.state.run!.status).toBe('completed');
  });

  it('a resumed run never re-decides a notice step already recorded skipped', async () => {
    seedDoc(formDoc(), {
      status: 'running', currentStepId: 'a0_failnotice_1', currentItemIndex: null,
      leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1),
    });
    const at = new Date();
    ledger({ stepId: 'a0_run_script', status: 'completed', finishedAt: at, output: { dispatchedDeviceIds: ['d1'], succeededDeviceIds: ['d1'], failedDeviceIds: [] } });
    ledger({ stepId: 'a0_failed', status: 'skipped', finishedAt: at });
    ledger({ stepId: 'a0_failnotice_0', status: 'skipped', finishedAt: at });
    formTools([]);
    await run();
    expect(rowsOf('a0_failnotice_0')).toHaveLength(1);
    expect(stepRow('a0_failnotice_1')).toMatchObject({ itemIndex: null, status: 'skipped' });
    expect(ran).toEqual(['a1_notify']);
    expect(scopeSeenBy('a1_notify').a0_failnotice_0).toEqual({ status: 'skipped', output: null });
    expect(h.state.run!.status).toBe('completed');
  });

  it.each([
    ['sequential', 1],
    ['concurrent', 3],
  ] as const)('false when, items not a list (%s): the step is skipped and the run completes', async (_label, concurrency) => {
    seed({
      steps: [{ id: 'fix', when: 'inputs.go', onFailure: 'continue', forEach: { items: 'inputs.hosts', concurrency } }, { id: 'after' }],
      inputs: { go: false, hosts: null },
    });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(rowsOf('fix')).toHaveLength(1);
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'skipped', output: null, errorCode: null });
    expect(ran).toEqual(['after']);
    expect(scopeSeenBy('after').fix).toEqual({ status: 'skipped', output: null });
    expect(h.state.run).toMatchObject({ status: 'completed', errorCode: null });
  });

  it.each([
    ['null', { go: null, hosts: null }],
    ['a missing path', { hosts: null }],
    ['a non-boolean', { go: 'yes', hosts: null }],
    ['zero', { go: 0, hosts: null }],
  ])('a when that evaluates to %s is not true, like the executor: the step is skipped', async (_label, inputs) => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', onFailure: 'continue', forEach: { items: 'inputs.hosts' } }, { id: 'after' }], inputs });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'skipped' });
    expect(h.state.run!.status).toBe('completed');
  });

  it('the rescued step is the last step: the run completes with the cursor left on it', async () => {
    seed({ steps: [{ id: 'first' }, { id: 'fix', when: 'inputs.go', forEach: { items: 'inputs.hosts' } }], inputs: { go: false, hosts: null } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'skipped' });
    expect(h.state.run).toMatchObject({ status: 'completed', currentStepId: 'fix', currentItemIndex: null });
  });

  it('false when, items not a list, onFailure stop: skipped too (the step does not run, so nothing failed)', async () => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', forEach: { items: 'inputs.hosts' } }, { id: 'after' }], inputs: { go: false, hosts: 'h1,h2' } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'skipped' });
    expect(ran).toEqual(['after']);
    expect(h.state.run!.status).toBe('completed');
  });

  it.each([
    ['continue', 'step_failed'],
    ['stop', 'input_invalid'],
  ] as const)('a TRUE when with items not a list still fails input_invalid (onFailure %s)', async (onFailure, runCode) => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', onFailure, forEach: { items: 'inputs.hosts' } }, { id: 'after' }], inputs: { go: true, hosts: 'h1,h2' } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'failed', errorCode: 'input_invalid', error: 'forEach.items did not evaluate to a list.' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: runCode });
  });

  it.each([
    ['references the item variable', 'item != null'],
    ['references the item variable beside a false step-level term', 'inputs.go && exists(item.name)'],
    ['does not parse', 'inputs.go &&'],
  ])('a when that %s never rescues items that are not a list: input_invalid as before', async (_label, when) => {
    seed({ steps: [{ id: 'fix', when, onFailure: 'continue', forEach: { items: 'inputs.hosts' } }], inputs: { go: false, hosts: null } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'failed', errorCode: 'input_invalid' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a false when does not rescue an items expression that does not parse', async () => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', onFailure: 'continue', forEach: { items: 'inputs.hosts &&' } }], inputs: { go: false } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'failed', errorCode: 'input_invalid' });
    expect(stepRow('fix')!.error).toMatch(/^forEach\.items: /);
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it('a false when does not rescue too_many_items (a listable list over maxItems still fails)', async () => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', forEach: { items: 'inputs.hosts', maxItems: 2 } }], inputs: { go: false, hosts: ['h1', 'h2', 'h3'] } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'failed', errorCode: 'too_many_items' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'too_many_items' });
  });

  it('item rows already written for the step: a false when never turns the step into a skip', async () => {
    seed({
      steps: [{ id: 'fix', when: 'inputs.go', onFailure: 'continue', forEach: { items: 'inputs.hosts' } }],
      inputs: { go: false, hosts: null },
      run: { status: 'running', currentStepId: 'fix', currentItemIndex: 1, leaseToken: 'aaaaaaaa-0000-4000-8000-0000000000dd', leaseExpiresAt: new Date(Date.now() - 1) },
    });
    ledger({ stepId: 'fix', itemIndex: 0, status: 'completed', output: { prev: 0 }, finishedAt: new Date() });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(stepRow('fix')).toMatchObject({ itemIndex: null, status: 'failed', errorCode: 'input_invalid' });
    expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
  });

  it.each([
    ['sequential', 1],
    ['concurrent', 3],
  ] as const)('a when that references the item keeps its per-item behaviour (%s)', async (_label, concurrency) => {
    seed({ steps: [{ id: 'fix', when: 'item != "h2"', forEach: { items: 'inputs.hosts', concurrency } }, { id: 'after' }], inputs: { hosts: ['h1', 'h2', 'h3'] } });
    whenAware((i) => completed({ item: i.item ?? null }));
    await run();
    expect([...ran].sort()).toEqual(['after', 'fix[0]', 'fix[2]']);
    expect(rowsOf('fix').map((r) => [r.itemIndex, r.status]).sort()).toEqual([[0, 'completed'], [1, 'skipped'], [2, 'completed']]);
    expect(scopeSeenBy('after').fix).toEqual({ status: 'completed', output: [{ item: 'h1' }, null, { item: 'h3' }] });
    expect(h.state.run!.status).toBe('completed');
  });

  it.each([
    ['sequential', 1],
    ['concurrent', 3],
  ] as const)('pinned: a false when with LISTABLE items still walks every item and records completed with nulls (%s)', async (_label, concurrency) => {
    seed({ steps: [{ id: 'fix', when: 'inputs.go', forEach: { items: 'inputs.hosts', concurrency } }, { id: 'after' }], inputs: { go: false, hosts: ['h1', 'h2'] } });
    whenAware((i) => completed({ from: i.step.id }));
    await run();
    expect(rowsOf('fix').map((r) => [r.itemIndex, r.status]).sort()).toEqual([[0, 'skipped'], [1, 'skipped']]);
    expect(ran).toEqual(['after']);
    expect(scopeSeenBy('after').fix).toEqual({ status: 'completed', output: [null, null] });
    expect(h.state.run!.status).toBe('completed');
  });

  describe("the editor's on-failure summary: one notice per channel per failing script (#12596)", () => {
    /** Notices sent: [channelId, rendered title, rendered message]. */
    let notices: Array<[string, string, string]>;

    beforeEach(() => {
      notices = [];
    });

    /** Two script actions with on-failure Notify as a summary to two channels — compiled by the form. */
    function summaryDoc(): FlowFormDocument {
      return compileFlowForm({
        name: 'Nightly',
        triggers: [{ id: FORM_TRIGGER_ID, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
        quietPeriodMinutes: 0,
        target: { kind: 'target', target: { type: 'groups', groupIds: [GROUP_ID] } },
        actions: [
          { type: 'run_script', scriptId: SCRIPT_ID, whenOffline: 'queue' },
          { type: 'run_script', scriptId: SCRIPT_ID, whenOffline: 'queue' },
        ],
        onFailure: { mode: 'notify', channelIds: [CHANNEL_A, CHANNEL_B], notice: 'summary' },
      });
    }

    /**
     * Fleet steps answer from `failed[stepId]` over devices d1–d4. Notify renders
     * its input with the real template renderer in the unit scope (the executor's
     * step 2), so the counts asserted are the counts the channel would receive.
     */
    function summaryTools(failed: Record<string, string[]>) {
      const all = ['d1', 'd2', 'd3', 'd4'];
      whenAware((i) => {
        if (i.step.tool === 'run_script_on_targets') {
          const failedIds = failed[i.step.id] ?? [];
          const succeeded = all.filter((d) => !failedIds.includes(d));
          return completed({
            dispatchedDeviceIds: all, succeededDeviceIds: succeeded, failedDeviceIds: failedIds,
            count: all.length, succeededCount: succeeded.length, failedCount: failedIds.length, warnings: [],
          });
        }
        if (i.step.tool === 'notify') {
          const r = renderTemplates(i.step.input, i.scope as FlowScope);
          if (!r.ok) throw new Error(`render failed: ${r.error}`);
          const input = r.value as { channelId: string; title: string; message: string };
          notices.push([input.channelId, input.title, input.message]);
          return completed({ sent: true });
        }
        return completed({ from: i.step.id });
      });
    }

    it('the compiled form document has the summary shape (guards the fixture)', () => {
      expect(summaryDoc().steps.map((st) => [st.id, st.tool, st.when !== undefined, st.forEach ?? null])).toEqual([
        ['a0_run_script', 'run_script_on_targets', false, null],
        ['a0_failsummary_0', 'notify', true, null],
        ['a0_failsummary_1', 'notify', true, null],
        ['a1_run_script', 'run_script_on_targets', false, null],
        ['a1_failsummary_0', 'notify', true, null],
        ['a1_failsummary_1', 'notify', true, null],
      ]);
    });

    it('a clean run completes and every summary notice is recorded skipped, none sent', async () => {
      seedDoc(summaryDoc());
      summaryTools({});
      await run();
      expect(h.state.run).toMatchObject({ status: 'completed', errorCode: null, error: null });
      expect(ran).toEqual(['a0_run_script', 'a1_run_script']);
      expect(notices).toEqual([]);
      for (const id of ['a0_failsummary_0', 'a0_failsummary_1', 'a1_failsummary_0', 'a1_failsummary_1']) {
        expect(rowsOf(id)).toHaveLength(1);
        expect(stepRow(id)).toMatchObject({ itemIndex: null, status: 'skipped', output: null, errorCode: null, error: null });
      }
      expect(h.log).toContain('publish:flow.run.completed');
    });

    it('a run with failed devices sends exactly one notice per channel for the failing script, with its counts', async () => {
      seedDoc(summaryDoc());
      summaryTools({ a0_run_script: ['d2', 'd3', 'd4'] });
      await run();
      expect(h.state.run!.status).toBe('completed');
      expect(ran).toEqual(['a0_run_script', 'a0_failsummary_0', 'a0_failsummary_1', 'a1_run_script']);
      const message = 'Automation Nightly action 1 could not be sent to every device.\n\nDevices: 1 succeeded, 3 failed.';
      expect(notices).toEqual([
        [CHANNEL_A, 'Nightly action failed', message],
        [CHANNEL_B, 'Nightly action failed', message],
      ]);
      for (const id of ['a0_failsummary_0', 'a0_failsummary_1']) {
        expect(rowsOf(id).map((r) => [r.itemIndex, r.status])).toEqual([[null, 'completed']]);
      }
      for (const id of ['a1_failsummary_0', 'a1_failsummary_1']) expect(stepRow(id)).toMatchObject({ status: 'skipped' });
    });

    it('two failing scripts each send their own summary; the count of notices does not grow with failed devices', async () => {
      seedDoc(summaryDoc());
      summaryTools({ a0_run_script: ['d4'], a1_run_script: ['d1', 'd2'] });
      await run();
      expect(h.state.run!.status).toBe('completed');
      expect(notices.map(([c, , m]) => [c, m])).toEqual([
        [CHANNEL_A, 'Automation Nightly action 1 could not be sent to every device.\n\nDevices: 3 succeeded, 1 failed.'],
        [CHANNEL_B, 'Automation Nightly action 1 could not be sent to every device.\n\nDevices: 3 succeeded, 1 failed.'],
        [CHANNEL_A, 'Automation Nightly action 2 could not be sent to every device.\n\nDevices: 2 succeeded, 2 failed.'],
        [CHANNEL_B, 'Automation Nightly action 2 could not be sent to every device.\n\nDevices: 2 succeeded, 2 failed.'],
      ]);
    });

    it('every device failed: one notice per channel says 0 succeeded', async () => {
      seedDoc(summaryDoc());
      summaryTools({ a0_run_script: ['d1', 'd2', 'd3', 'd4'] });
      await run();
      expect(notices.map(([c, , m]) => [c, m])).toEqual([
        [CHANNEL_A, 'Automation Nightly action 1 could not be sent to every device.\n\nDevices: 0 succeeded, 4 failed.'],
        [CHANNEL_B, 'Automation Nightly action 1 could not be sent to every device.\n\nDevices: 0 succeeded, 4 failed.'],
      ]);
    });

    it('a notice that cannot be sent does not stop the other channel or the next action (onFailure continue)', async () => {
      seedDoc(summaryDoc());
      summaryTools({ a0_run_script: ['d2'] });
      const sendAware = h.execute.getMockImplementation()!;
      h.execute.mockImplementation(async (i: ExecInput) => (i.step.id === 'a0_failsummary_0'
        ? { kind: 'failed', code: 'step_failed', message: 'channel down', policy: false, renderedInput: {} }
        : sendAware(i)));
      await run();
      expect(stepRow('a0_failsummary_0')).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
      expect(notices.map(([c]) => c)).toEqual([CHANNEL_B]);
      expect(ran).toContain('a1_run_script');
      // The engine's continue rule: later steps run, and the run reports the failed step.
      expect(h.state.run).toMatchObject({ status: 'failed', errorCode: 'step_failed' });
    });
  });
});

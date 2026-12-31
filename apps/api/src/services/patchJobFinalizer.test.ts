import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => {
  const db: Record<string, unknown> = {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  };
  // The finalizer wraps its own writes in a transaction when the caller did not
  // supply one; run the callback against the same doubles.
  db.transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(db));
  // Reached only by a delivery the transport has started after its commit.
  return { db, runAfterDbContextCommit: (_label: string, work: () => unknown) => { void work(); } };
});

vi.mock('../db/schema', () => ({
  patchJobs: {
    id: 'patchJobs.id',
    orgId: 'patchJobs.orgId',
    targets: 'patchJobs.targets',
    status: 'patchJobs.status',
    devicesCompleted: 'patchJobs.devicesCompleted',
    devicesFailed: 'patchJobs.devicesFailed',
    devicesPending: 'patchJobs.devicesPending',
    devicesQueued: 'patchJobs.devicesQueued',
  },
  patchJobResults: {
    id: 'patchJobResults.id',
    jobId: 'patchJobResults.jobId',
    deviceId: 'patchJobResults.deviceId',
    patchId: 'patchJobResults.patchId',
    status: 'patchJobResults.status',
    rebootRequired: 'patchJobResults.rebootRequired',
  },
  patches: { id: 'patches.id', externalId: 'patches.externalId' },
  deviceCommands: { id: 'deviceCommands.id', createdAt: 'deviceCommands.createdAt', deviceId: 'deviceCommands.deviceId', type: 'deviceCommands.type' },
}));

vi.mock('./patchInstallRedelivery', () => ({ patchesOfInstall: vi.fn(async () => []) }));

vi.mock('./patchRebootHandler', () => ({
  evaluateRebootPolicy: vi.fn(),
  executeReboot: vi.fn(),
}));

vi.mock('./featureConfigResolver', () => ({
  checkDeviceMaintenanceWindow: vi.fn(),
}));

vi.mock('./patchRestartHold', () => ({
  recordPatchRestartNotSent: vi.fn().mockResolvedValue(true),
}));

// Accumulates across the whole file: the registration happens ONCE at module
// load, long before any beforeEach could clear a vi.fn().
const holdRegistry = vi.hoisted(() => ({ calls: [] as Array<[string, unknown]> }));
vi.mock('./commandClaimEligibility', () => ({
  registerTypeHold: (type: string, hold: unknown) => {
    holdRegistry.calls.push([type, hold]);
  },
}));

vi.mock('./sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('./patchAlerts', () => ({
  emitPatchJobFailureAlert: vi.fn().mockResolvedValue('alert-1'),
}));

import { db } from '../db';
import { patchJobResults, patchJobs } from '../db/schema';
import { evaluateRebootPolicy, executeReboot } from './patchRebootHandler';
import { captureException } from './sentry';
import { checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { emitPatchJobFailureAlert } from './patchAlerts';
import { recordPatchRestartNotSent } from './patchRestartHold';
import {
  SUPERSEDED_ERROR_MESSAGE,
  checkAndFinalizeJob,
  finalizePatchDeviceForCommand,
  finalizePatchJobDevice,
  handleInstallPatchesResult,
  installPatchesClaimHold,
  patchJobIdFromPayload,
} from './patchJobFinalizer';

// --------------------------------------------------------------------------
// Drizzle chain doubles. `.where()` is terminal for the multi-row reads and
// `.limit()` for the single-row ones, matching the real query shapes.
// --------------------------------------------------------------------------

function whereChain(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function limitChain(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  return chain;
}

type Recorded = { table: unknown; values: Record<string, unknown> };

let inserts: Recorded[];
let updates: Recorded[];
/** Rows the `patch_job_results` CAS reports as affected; 0 = this call lost. */
let casAffectedRows = 1;

function primeWrites() {
  inserts = [];
  updates = [];
  vi.mocked(db.insert).mockImplementation(
    (table: unknown) =>
      ({
        values: vi.fn((values: Record<string, unknown>) => {
          inserts.push({ table, values });
          return Promise.resolve();
        }),
      }) as any,
  );
  vi.mocked(db.update).mockImplementation(
    (table: unknown) =>
      ({
        set: vi.fn((values: Record<string, unknown>) => {
          updates.push({ table, values });
          const where = vi.fn(() => {
            // `patch_job_results` writes are compare-and-swapped and the caller
            // gates its counter move on the affected-row count, so the double
            // must model both: one row by default, or none when the test is
            // simulating a lost race.
            const affected = table === patchJobResults ? casAffectedRows : 1;
            const rows = Array.from({ length: affected }, (_, i) => ({ id: `w${i}` }));
            return Object.assign(Promise.resolve(rows), {
              returning: vi.fn(() => Promise.resolve(rows)),
            });
          });
          return { where };
        }),
      }) as any,
  );
}

const JOB = 'job-1';
const DEVICE = 'device-1';
const COMMAND = 'cmd-1';

const CONTEXT = {
  orgId: 'org-1',
  rebootPolicy: 'never',
  approvedPatches: [
    { patchId: 'patch-1', externalId: 'KB1', requiresReboot: true },
    { patchId: 'patch-2', externalId: 'KB2', requiresReboot: false },
  ],
};

function successResult() {
  return {
    kind: 'result' as const,
    commandResult: {
      status: 'completed' as const,
      exitCode: 0,
      stdout: JSON.stringify({
        success: true,
        installedCount: 2,
        failedCount: 0,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'KB1', status: 'installed' },
          { id: 'patch-2', externalId: 'KB2', status: 'installed' },
        ],
      }),
    },
  };
}

/** The two `queued` rows the executor writes when it defers an install. */
function queuedRows() {
  return [
    { id: 'r1', patchId: 'patch-1', status: 'queued', rebootRequired: true },
    { id: 'r2', patchId: 'patch-2', status: 'queued', rebootRequired: false },
  ];
}

const jobCounterUpdate = () => updates.find((u) => u.table === patchJobs)?.values;

/**
 * Flattens a drizzle `sql` fragment to its literal chunks.
 *
 * Asserting only that a counter KEY was present is vacuous: flipping `- 1` to
 * `+ 1`, or `+ 1` to `+ 2`, keeps the key and passes. The mocked schema columns
 * are plain strings, so neither operand is wrapped in a Param and the operator
 * text survives in `queryChunks` where a test can read it.
 */
function sqlText(fragment: unknown): string {
  const out: string[] = [];
  const walk = (node: unknown, seen = new Set<unknown>()): void => {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, seen);
      return;
    }
    const chunks = (node as { queryChunks?: unknown[]; value?: unknown[] }).queryChunks;
    if (Array.isArray(chunks)) for (const item of chunks) walk(item, seen);
    const value = (node as { value?: unknown[] }).value;
    if (Array.isArray(value)) for (const item of value) walk(item, seen);
  };
  walk(fragment);
  return out.join('').replace(/\s+/g, ' ').trim();
}

/** Asserts a counter moved by exactly `delta`, operator and literal included. */
function expectCounterDelta(
  values: Record<string, unknown> | undefined,
  key: string,
  delta: '+ 1' | '- 1',
): void {
  expect(values, `expected a counter update carrying ${key}`).toBeDefined();
  expect(Object.keys(values!)).toContain(key);
  expect(sqlText(values![key])).toContain(`patchJobs.${key} ${delta}`);
}
const resultRowWrites = () => updates.filter((u) => u.table === patchJobResults);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  casAffectedRows = 1;
  primeWrites();
  vi.mocked(evaluateRebootPolicy).mockResolvedValue({
    shouldReboot: false,
    reason: 'policy never',
    deferred: false,
    windowEndsAt: null,
  } as any);
  vi.mocked(executeReboot).mockResolvedValue({ success: true, delayMinutes: 15 } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('installPatchesClaimHold (#5128 §E predicate 3)', () => {
  const HOLD_ROW = { id: 'cmd-1', deviceId: DEVICE, type: 'install_patches', payload: null, createdBy: null };

  it('registers itself as the install_patches claim-time hold at module load', () => {
    // Load-bearing: without this registration a queued install is delivered
    // straight into an active suppression window, and nothing reports it.
    expect(holdRegistry.calls).toContainEqual(['install_patches', installPatchesClaimHold]);
  });

  it('holds delivery while a suppressPatching window is active', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({
      active: true,
      suppressPatching: true,
    } as any);
    await expect(installPatchesClaimHold(HOLD_ROW)).resolves.toBe(true);
    expect(checkDeviceMaintenanceWindow).toHaveBeenLastCalledWith(DEVICE);
  });

  it('does not hold when the window is open but does not suppress patching', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({
      active: true,
      suppressPatching: false,
    } as any);
    await expect(installPatchesClaimHold(HOLD_ROW)).resolves.toBe(false);
  });

  it('does not hold outside a maintenance window', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({
      active: false,
      suppressPatching: true,
    } as any);
    await expect(installPatchesClaimHold(HOLD_ROW)).resolves.toBe(false);
  });
});

describe('patches a claim left out for a later decision', () => {
  const left = (reasons: Record<string, string>) => ({ patchJobId: JOB, leftOutByDecision: reasons });
  const waiting = (id: string, patchId: string | null) => ({ id, patchId, status: 'queued', rebootRequired: false });
  const run = (existing: unknown[], commandPayload: unknown, over: Partial<Parameters<typeof finalizePatchJobDevice>[0]> = {}) => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(existing) as any)
      .mockImplementationOnce(() => limitChain([]) as any);
    return finalizePatchJobDevice({
      patchJobId: JOB, deviceId: DEVICE, commandId: COMMAND, commandPayload,
      terminal: successResult(), completedAt: new Date('2026-10-14T00:00:00.000Z'),
      source: { kind: 'synchronous', context: CONTEXT },
      ...over,
    });
  };
  const written = () => inserts.filter((i) => i.table === patchJobResults)
    .map(({ values }) => [values.patchId, values.status, values.errorMessage]);

  it('a job still polling writes them skipped with their reason, and the rest with the outcome', async () => {
    expect(await run([], left({ 'patch-1': 'declined' }))).toEqual({ applied: true });
    expect(written()).toEqual([['patch-2', 'completed', null], ['patch-1', 'skipped', 'declined']]);
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
  });

  it('an install that then fails does not mark them failed', async () => {
    await run([], left({ 'patch-1': 'deferred_by_decision' }), { terminal: { kind: 'timeout', message: 'Command timed out' } });
    expect(written().map(([id, status]) => [id, status])).toEqual([['patch-2', 'failed'], ['patch-1', 'skipped']]);
  });

  it('with all of them left out the device is done, not failed, and has no row beside theirs', async () => {
    const result = await run([], left({ 'patch-1': 'declined', 'patch-2': 'deferred_by_decision' }), {
      terminal: { kind: 'cancelled', reason: 'all_patches_left_out_by_decision' },
    });
    expect(result).toEqual({ applied: true });
    expect(written()).toEqual([['patch-1', 'skipped', 'declined'], ['patch-2', 'skipped', 'deferred_by_decision']]);
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesPending', '- 1');
  });

  it('a row handed off as waiting is closed with the reason', async () => {
    await run([waiting('r1', 'patch-1'), waiting('r2', 'patch-2')], left({ 'patch-1': 'declined' }));
    expect(resultRowWrites().map(({ values }) => [values.status, values.errorMessage])).toEqual([
      ['completed', null], ['skipped', 'declined'],
    ]);
    expectCounterDelta(jobCounterUpdate(), 'devicesQueued', '- 1');
  });

  // After the 30-minute hand-off a patch left out can have a waiting row again;
  // only the command then says that the install's outcome is not its own.
  const lateDoor = (terminal: () => Promise<unknown>, { readsPatches = true } = {}) => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([waiting('r1', 'patch-1'), waiting('r2', 'patch-2')]) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any);
    // Only an agent's answer is matched to the catalog.
    if (readsPatches) vi.mocked(db.select).mockImplementationOnce(() => whereChain([]) as any);
    vi.mocked(db.select).mockImplementationOnce(() => limitChain([]) as any);
    return terminal();
  };
  const closedAs = () => resultRowWrites().map(({ values }) => [values.status, values.errorMessage]);

  it("the agent's own answer does not count for them", async () => {
    await lateDoor(() => handleInstallPatchesResult({
      agentId: 'agent-1', command: { id: COMMAND, payload: left({ 'patch-1': 'declined' }) } as any, commandId: COMMAND,
      result: { status: 'completed', exitCode: 0 } as any, resolvedDeviceId: DEVICE,
      stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, results: [] }),
    }));
    expect(closedAs()).toHaveLength(2);
    expect(closedAs()).toContainEqual(['skipped', 'declined']);
    expect(closedAs()).toContainEqual(['completed', null]);
  });

  it('a timeout does not count for them', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => limitChain([{ deviceId: DEVICE, type: 'install_patches' }]) as any);
    await lateDoor(() => finalizePatchDeviceForCommand({
      commandId: COMMAND, payload: left({ 'patch-1': 'declined' }),
      terminal: { kind: 'timeout', message: 'Command timed out' }, completedAt: new Date(),
    }), { readsPatches: false });
    expect(closedAs().map(([status]) => status).sort()).toEqual(['failed', 'skipped']);
  });

  it('a payload that is not one, or an unknown reason, leaves nothing out', async () => {
    await run([], { leftOutByDecision: { 'patch-1': 'something else' } });
    expect(written().map(([id, status]) => [id, status])).toEqual([['patch-1', 'completed'], ['patch-2', 'completed']]);
  });
});

describe('finalizePatchJobDevice idempotency', () => {
  it('applies the first agent result and writes exactly one counter move', async () => {
    vi.mocked(db.select)
      // existing rows for (job, device): none yet — the synchronous first write
      .mockImplementationOnce(() => whereChain([]) as any)
      // checkAndFinalizeJob
      .mockImplementationOnce(() => limitChain([]) as any);

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date('2026-10-14T00:00:00.000Z'),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: true });
    expect(inserts).toHaveLength(2);
    expect(inserts.every((i) => i.values.status === 'completed')).toBe(true);
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesPending', '- 1');
  });

  // The completion check zeroes devices_pending when it times a job out. A
  // result that lands after that still moves the device out of pending, and an
  // unfloored decrement would take the counter below zero.
  it('never takes devicesPending below zero for a result that lands after the timeout', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date('2026-10-14T00:00:00.000Z'),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(sqlText(jobCounterUpdate()!.devicesPending)).toContain('GREATEST(patchJobs.devicesPending - 1, 0)');
  });

  it('is a no-op the second time — every row is already terminal', async () => {
    vi.mocked(db.select).mockImplementationOnce(
      () =>
        whereChain([
          { id: 'r1', patchId: 'patch-1', status: 'completed', rebootRequired: true },
          { id: 'r2', patchId: 'patch-2', status: 'completed', rebootRequired: false },
        ]) as any,
    );

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: false });
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('moves no counter when the row CAS lost the race to another door', async () => {
    // Two doors can both READ the same non-terminal rows before either commits
    // (the reaper on the worker process, a reconnecting agent's result on the
    // API process). The row UPDATE is fenced on `status IN (pending, running,
    // queued)`, so the loser matches zero rows — and must not then decrement
    // devices_queued anyway, or a job can reach 0/0 and report `completed`
    // while another device is still genuinely waiting (OD-9).
    casAffectedRows = 0;
    vi.mocked(db.select).mockImplementationOnce(() => whereChain(queuedRows()) as any);

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: false });
    expect(jobCounterUpdate()).toBeUndefined();
    // The reboot must not fire off the back of a write that did not happen.
    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
  });

  it('takes a queued device out of devicesQueued, not devicesPending', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    const counters = jobCounterUpdate()!;
    expectCounterDelta(counters, 'devicesQueued', '- 1');
    expect(counters).not.toHaveProperty('devicesPending');
    // The queued rows are UPDATED in place, never duplicated by a second insert.
    expect(inserts).toHaveLength(0);
    expect(resultRowWrites()).toHaveLength(2);
  });
});

describe('finalizePatchJobDevice deferred terminals', () => {
  it('fails a device whose delivery deadline passed, with the reconnect reason', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      // loadDeviceContext: the job row (no patches join — not a result terminal)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'expired', message: 'Device did not reconnect before 2026-10-20' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    expect(result).toEqual({ applied: true });
    const rowWrites = resultRowWrites();
    expect(rowWrites).toHaveLength(2);
    expect(rowWrites.every((u) => u.values.status === 'failed')).toBe(true);
    expect(rowWrites[0]!.values.errorMessage).toBe(
      'Device did not reconnect before 2026-10-20',
    );
    expectCounterDelta(jobCounterUpdate(), 'devicesFailed', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesQueued', '- 1');
    // Never evaluated: an expired device installed nothing.
    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
  });

  it('skips a cancelled device and counts it as completed, like markDeviceSkipped', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'cancelled', reason: 'cancelled' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    const rowWrites = resultRowWrites();
    expect(rowWrites.every((u) => u.values.status === 'skipped')).toBe(true);
    expect(rowWrites[0]!.values.errorMessage).toBe('cancelled');
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesQueued', '- 1');
  });

  it('marks a superseded device skipped with the supersession reason', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'superseded', byJobId: 'job-2' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    const rowWrites = resultRowWrites();
    expect(rowWrites.every((u) => u.values.status === 'skipped')).toBe(true);
    expect(rowWrites[0]!.values.errorMessage).toBe(SUPERSEDED_ERROR_MESSAGE);
    expect(SUPERSEDED_ERROR_MESSAGE).toBe('superseded_by_next_occurrence');
    // Skipped counts toward completed, exactly like markDeviceSkipped.
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesQueued', '- 1');
  });

  it('leaves a device with no rows alone — the synchronous poll still owns it', async () => {
    // An ONLINE device's install has no patch_job_results rows until
    // recordDeviceExecution writes them. A deferred door that counted it here
    // would move devices_pending a second time when that poll finally records
    // the same result.
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([{ taskOwns: true }]) as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'cancelled', reason: 'cancelled' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    expect(result).toEqual({ applied: false });
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  describe('a final command that closes no row is logged (#15406)', () => {
    const cancelled = () => finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'cancelled', reason: 'cancelled' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });
    const closedRows = () => queuedRows().map((row) => ({ ...row, status: 'completed' }));

    it.each([
      ['already_closed', () => [whereChain(closedRows())]],
      ['no_rows', () => [whereChain([]), limitChain([{ taskOwns: false }])]],
      ['job_not_found', () => [whereChain([]), limitChain([])]],
      ['job_not_found', () => [whereChain(queuedRows()), limitChain([])]],
    ])('%s', async (reason, reads) => {
      for (const read of reads()) vi.mocked(db.select).mockImplementationOnce(() => read as any);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await cancelled()).toEqual({ applied: false });
      expect(updates).toHaveLength(0);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[PatchJobFinalizer] a final install command closed no patch result row',
        { patchJobId: JOB, deviceId: DEVICE, commandId: COMMAND, terminal: 'cancelled', reason },
      );
      warn.mockRestore();
    });

    it('but not when the periodic pass finds that another door was first', async () => {
      vi.mocked(db.select).mockImplementationOnce(() => whereChain(closedRows()) as any);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await finalizePatchJobDevice({
        patchJobId: JOB, deviceId: DEVICE, commandId: COMMAND, commandPayload: null,
        terminal: { kind: 'cancelled', reason: 'cancelled' }, completedAt: new Date(),
        source: { kind: 'deferred' }, recordOnly: { jobEndedAt: new Date() },
      })).toEqual({ applied: false });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it('rebuilds the approved set from the queued rows when the agent finally answers', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      // loadDeviceContext: job row, then the patches join for externalId
      .mockImplementationOnce(
        () => limitChain([{ orgId: 'org-1', targets: { deployment: { rebootPolicy: 'always' } } }]) as any,
      )
      .mockImplementationOnce(
        () =>
          whereChain([
            { id: 'patch-1', externalId: 'KB1' },
            { id: 'patch-2', externalId: 'KB2' },
          ]) as any,
      )
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: {
        kind: 'result',
        commandResult: {
          status: 'failed',
          exitCode: 1,
          stdout: JSON.stringify({
            success: false,
            installedCount: 1,
            failedCount: 1,
            rebootRequired: true,
            results: [
              { id: 'patch-1', externalId: 'KB1', status: 'installed', rebootRequired: true },
              { id: 'patch-2', externalId: 'KB2', status: 'failed', error: 'boom' },
            ],
          }),
        },
      },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    const byPatch = Object.fromEntries(
      resultRowWrites().map((u, i) => [queuedRows()[i]!.patchId, u.values]),
    );
    // #4267 — per-patch status, not the batch aggregate.
    expect(byPatch['patch-1']!.status).toBe('completed');
    expect(byPatch['patch-2']!.status).toBe('failed');
    expect(byPatch['patch-2']!.errorMessage).toBe('boom');
    // #4228 — the reboot policy is still evaluated on a partially failed run.
    expect(evaluateRebootPolicy).toHaveBeenCalledWith(DEVICE, 'always', true);
    expectCounterDelta(jobCounterUpdate(), 'devicesFailed', '+ 1');
  });
});

describe('finalizePatchJobDevice — the poll exhausted with no result', () => {
  it("records 'Command timed out' and counts the device failed, without the result path", async () => {
    // The synchronous poll giving up is the SAME fact the reaper's execution
    // clock reports, so it takes the same `timeout` terminal — not a `result`
    // carrying nothing, which would run the agent-result parsing path and log
    // "no patch installed successfully" for a run that never reported at all.
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'timeout', message: 'Command timed out' },
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: true });
    expect(inserts).toHaveLength(2);
    expect(inserts.every((i) => i.values.status === 'failed')).toBe(true);
    expect(inserts.every((i) => i.values.errorMessage === 'Command timed out')).toBe(true);
    expectCounterDelta(jobCounterUpdate(), 'devicesFailed', '+ 1');
    expectCounterDelta(jobCounterUpdate(), 'devicesPending', '- 1');
    // A device that never reported installed nothing.
    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
  });
});

describe('finalizePatchJobDevice — patch job failure alert (#5750 W04)', () => {
  it('fires the failure alert once for a genuine install failure', async () => {
    const errorMessage = 'winget install failed: ' + 'x'.repeat(200) + '\nInstaller technology differs.';
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any) // no existing rows — first write
      .mockImplementationOnce(() => limitChain([]) as any); // checkAndFinalizeJob

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: {
        kind: 'result',
        commandResult: {
          status: 'failed',
          exitCode: 1,
          stdout: JSON.stringify({
            success: false,
            installedCount: 1,
            failedCount: 1,
            rebootRequired: false,
            results: [
              { id: 'patch-1', externalId: 'KB1', status: 'installed' },
              { id: 'patch-2', externalId: 'KB2', status: 'failed', error: errorMessage },
            ],
          }),
        },
      },
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: true });
    expect(emitPatchJobFailureAlert).toHaveBeenCalledTimes(1);
    expect(emitPatchJobFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: CONTEXT.orgId,
        patchJobId: JOB,
        deviceId: DEVICE,
        failedCount: 1,
        errorMessage,
      }),
    );
  });

  it('fires the failure alert for a timeout terminal (execution clock ran out)', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'timeout', message: 'Command timed out' },
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(emitPatchJobFailureAlert).toHaveBeenCalledTimes(1);
    expect(emitPatchJobFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: CONTEXT.orgId,
        deviceId: DEVICE,
        patchJobId: JOB,
        errorMessage: 'Command timed out',
      }),
    );
  });

  it('does NOT fire the failure alert for a successful install that still requires a reboot (#4228)', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: {
        kind: 'result',
        commandResult: {
          status: 'completed',
          exitCode: 0,
          stdout: JSON.stringify({
            success: true,
            installedCount: 2,
            failedCount: 0,
            rebootRequired: true,
            results: [
              { id: 'patch-1', externalId: 'KB1', status: 'installed', rebootRequired: true },
              { id: 'patch-2', externalId: 'KB2', status: 'installed' },
            ],
          }),
        },
      },
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
  });

  // #13202: a restart the BitLocker policy kept from being sent (the agent is
  // too old to suspend) is an expected outcome, not a fault: no exception, no
  // tracker event. Any other refusal is still reported.
  describe('#13202: a restart the BitLocker policy did not send', () => {
    const rebootNeeded = () => {
      vi.mocked(db.select)
        .mockImplementationOnce(() => whereChain([]) as any)
        .mockImplementationOnce(() => limitChain([]) as any);
      vi.mocked(evaluateRebootPolicy).mockResolvedValue({
        shouldReboot: true, reason: 'policy always', deferred: false, windowEndsAt: null,
      } as any);
    };
    const finalize = () => finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    it('bitlocker_agent_too_old: finalises without throwing and reports nothing to the tracker', async () => {
      rebootNeeded();
      vi.mocked(executeReboot).mockResolvedValue({
        success: false, error: 'agent too old', refusal: 'bitlocker_agent_too_old',
      } as any);
      await expect(finalize()).resolves.toEqual({ applied: true });
      expect(executeReboot).toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it('names the patch job on the restart it sends', async () => {
      rebootNeeded();
      await finalize();
      expect(executeReboot).toHaveBeenCalledWith(DEVICE, 'policy always', expect.objectContaining({
        expectedOrgId: 'org-1', patchJobId: JOB,
      }));
    });

    // #14401: the worker keeps the immediate push.
    it('does not ask for a deferred push for the callers outside a result', async () => {
      rebootNeeded();
      expect(await finalize()).toEqual({ applied: true });
      expect(vi.mocked(executeReboot).mock.calls[0]![2]).not.toHaveProperty('deferDelivery');
    });

    // Task 3b.5: the job records why its restart was not sent.
    it('bitlocker_agent_too_old: records the hold on the job with the versions', async () => {
      rebootNeeded();
      vi.mocked(executeReboot).mockResolvedValue({
        success: false,
        error: 'agent too old',
        refusal: 'bitlocker_agent_too_old',
        bitlockerAgent: { agentVersion: '0.130.0', minAgentVersion: '0.140.0' },
      } as any);
      await finalize();
      expect(recordPatchRestartNotSent).toHaveBeenCalledTimes(1);
      expect(recordPatchRestartNotSent).toHaveBeenCalledWith({
        patchJobId: JOB,
        deviceId: DEVICE,
        orgId: 'org-1',
        agentVersion: '0.130.0',
        minAgentVersion: '0.140.0',
      });
    });

    it('a failure to record the hold does not fail the finalize, and is reported', async () => {
      rebootNeeded();
      vi.mocked(executeReboot).mockResolvedValue({
        success: false, error: 'agent too old', refusal: 'bitlocker_agent_too_old',
      } as any);
      vi.mocked(recordPatchRestartNotSent).mockRejectedValueOnce(new Error('deadlock detected'));
      await expect(finalize()).resolves.toEqual({ applied: true });
      expect(captureException).toHaveBeenCalledTimes(1);
    });

    it('any other refusal is still reported', async () => {
      rebootNeeded();
      vi.mocked(executeReboot).mockResolvedValue({ success: false, error: 'offline', refusal: 'device_offline' } as any);
      await expect(finalize()).resolves.toEqual({ applied: true });
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(recordPatchRestartNotSent).not.toHaveBeenCalled();
    });

    it('a restart that went out records no hold', async () => {
      rebootNeeded();
      await finalize();
      expect(recordPatchRestartNotSent).not.toHaveBeenCalled();
    });
  });

  // #6910: winget "no applicable upgrade" (0x8A15002B) and a WUA update that
  // is no longer offered (superseded Defender definitions, KB2267602) come
  // back from the agent as status 'skipped'. They are not failures — no alert,
  // the device counts as completed — but they stay visible as `skipped` rows
  // carrying the agent's explanation.
  function skippedResult(entries: Array<Record<string, unknown>>, failedCount = 0) {
    return {
      kind: 'result' as const,
      commandResult: {
        status: failedCount > 0 ? ('failed' as const) : ('completed' as const),
        exitCode: failedCount > 0 ? 1 : 0,
        stdout: JSON.stringify({
          success: failedCount === 0,
          installedCount: entries.filter((e) => e.status === 'installed').length,
          skippedCount: entries.filter((e) => e.status === 'skipped').length,
          failedCount,
          rebootRequired: false,
          results: entries,
        }),
      },
    };
  }

  it('does NOT fire the failure alert when items were skipped (#6910) and records them as skipped rows', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: skippedResult([
        { id: 'patch-1', externalId: 'KB1', status: 'installed' },
        {
          id: 'patch-2',
          externalId: 'KB2',
          status: 'skipped',
          skipReason: 'not_offered',
          message: 'update KB2267602 is no longer offered by Windows Update (superseded or expired since the scan); skipped',
        },
      ]),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
    const rows = inserts.filter((i) => i.table === patchJobResults).map((i) => i.values);
    expect(rows.find((r) => r.patchId === 'patch-1')).toMatchObject({ status: 'completed', errorMessage: null });
    expect(rows.find((r) => r.patchId === 'patch-2')).toMatchObject({
      status: 'skipped',
      errorMessage: expect.stringContaining('no longer offered'),
      rebootRequired: false,
    });
    expectCounterDelta(jobCounterUpdate(), 'devicesCompleted', '+ 1');
  });

  it('counts only genuinely failed items in the alert when a batch mixes skipped and failed (#6910)', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: skippedResult(
        [
          { id: 'patch-1', externalId: 'KB1', status: 'failed', error: 'disk full' },
          {
            id: 'patch-2',
            externalId: 'KB2',
            status: 'skipped',
            skipReason: 'already_current',
            message: 'No available upgrade found.',
          },
        ],
        1,
      ),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(emitPatchJobFailureAlert).toHaveBeenCalledTimes(1);
    expect(emitPatchJobFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ failedCount: 1, errorMessage: 'disk full' }),
    );
    const rows = inserts.filter((i) => i.table === patchJobResults).map((i) => i.values);
    expect(rows.find((r) => r.patchId === 'patch-2')).toMatchObject({
      status: 'skipped',
      errorMessage: 'No available upgrade found.',
    });
  });

  it('does NOT fire the failure alert for an expired (queued-offline delivery deadline) terminal', async () => {
    // #5128 W3: the device never got the command — it did not fail an install.
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'expired', message: 'Device did not reconnect before 2026-10-20' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
  });

  it('does NOT fire the failure alert for a cancelled device', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'cancelled', reason: 'cancelled' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
  });

  it('does NOT fire the failure alert for a superseded device', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: { kind: 'superseded', byJobId: 'job-2' },
      completedAt: new Date(),
      source: { kind: 'deferred' },
    });

    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
  });

  it('does NOT fire the failure alert when a second door hits the already-terminal fence (dedupe)', async () => {
    vi.mocked(db.select).mockImplementationOnce(
      () =>
        whereChain([
          { id: 'r1', patchId: 'patch-1', status: 'completed', rebootRequired: true },
          { id: 'r2', patchId: 'patch-2', status: 'completed', rebootRequired: false },
        ]) as any,
    );

    const result = await finalizePatchJobDevice({
      patchJobId: JOB,
      deviceId: DEVICE,
      commandId: COMMAND,
      commandPayload: null,
      terminal: successResult(),
      completedAt: new Date(),
      source: { kind: 'synchronous', context: CONTEXT },
    });

    expect(result).toEqual({ applied: false });
    expect(emitPatchJobFailureAlert).not.toHaveBeenCalled();
  });
});

describe('checkAndFinalizeJob keeps a job open while devices are queued (OD-9)', () => {
  it('does not terminalise while devicesQueued > 0', async () => {
    vi.mocked(db.select).mockImplementationOnce(
      () =>
        limitChain([
          { status: 'running', devicesPending: 0, devicesQueued: 2, devicesFailed: 0 },
        ]) as any,
    );

    await checkAndFinalizeJob(JOB);

    expect(updates).toHaveLength(0);
  });

  it('terminalises once both counters are zero', async () => {
    vi.mocked(db.select).mockImplementationOnce(
      () =>
        limitChain([
          { status: 'running', devicesPending: 0, devicesQueued: 0, devicesFailed: 2 },
        ]) as any,
    );

    await checkAndFinalizeJob(JOB);

    expect(updates).toHaveLength(1);
    expect(updates[0]!.values.status).toBe('failed');
  });

  const NOW = new Date('2026-06-10T12:00:00Z');
  const started = new Date('2026-06-01T00:00:00Z');
  it.each([
    ['the given end', '2026-06-05T00:00:00Z', started, '2026-06-05T00:00:00Z'],
    ['not in the future', '2026-06-11T00:00:00Z', started, NOW],
    ['not before the job started', '2026-05-20T00:00:00Z', started, started],
    ['not before a job without a start time was created', '2026-05-20T00:00:00Z', null, '2026-05-31T00:00:00Z'],
  ])('a job closed after the fact ends at %s (#15406)', async (_name, endedAt, startedAt, expected) => {
    vi.useFakeTimers({ now: NOW });
    try {
      vi.mocked(db.select).mockImplementationOnce(() => limitChain([{
        status: 'running', devicesPending: 0, devicesQueued: 0, devicesFailed: 0,
        startedAt, createdAt: new Date('2026-05-31T00:00:00Z'),
      }]) as any);
      await checkAndFinalizeJob(JOB, undefined, { endedAt: new Date(endedAt) });
      expect(updates[0]!.values.completedAt).toEqual(new Date(expected));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('deferred entry points', () => {
  it('patchJobIdFromPayload reads only a non-blank string', () => {
    expect(patchJobIdFromPayload({ patchJobId: JOB })).toBe(JOB);
    expect(patchJobIdFromPayload({ patchJobId: '  ' })).toBeNull();
    expect(patchJobIdFromPayload({})).toBeNull();
    expect(patchJobIdFromPayload(null)).toBeNull();
    expect(patchJobIdFromPayload([{ patchJobId: JOB }])).toBeNull();
  });

  it('finalizePatchDeviceForCommand resolves the device off the command row', async () => {
    vi.mocked(db.select)
      // deviceCommands lookup
      .mockImplementationOnce(() => limitChain([{ deviceId: DEVICE, type: 'install_patches' }]) as any)
      // existing rows
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(() => limitChain([]) as any);

    const result = await finalizePatchDeviceForCommand({
      commandId: COMMAND,
      payload: { patchJobId: JOB },
      terminal: { kind: 'timeout', message: 'no response from agent' },
      completedAt: new Date(),
    });

    expect(result).toEqual({ applied: true });
  });

  // #13202: a patch job's restart (schedule_reboot) carries the job id too.
  // Its timeout or cancel must never close the device's install out.
  it('finalizePatchDeviceForCommand ignores a command that is not an install', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => limitChain([{ deviceId: DEVICE, type: 'schedule_reboot' }]) as any);

    const result = await finalizePatchDeviceForCommand({
      commandId: COMMAND,
      payload: { patchJobId: JOB },
      terminal: { kind: 'timeout', message: 'no response from agent' },
      completedAt: new Date(),
    });

    expect(result).toEqual({ applied: false });
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('finalizePatchDeviceForCommand is a no-op for a payload with no patchJobId', async () => {
    const result = await finalizePatchDeviceForCommand({
      commandId: COMMAND,
      payload: { executionId: 'exec-1' },
      terminal: { kind: 'cancelled', reason: 'cancelled' },
      completedAt: new Date(),
    });

    expect(result).toEqual({ applied: false });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('handleInstallPatchesResult ignores a pre-W3 command with no patchJobId', async () => {
    await handleInstallPatchesResult({
      agentId: 'agent-1',
      command: { id: COMMAND, payload: { patchIds: ['patch-1'] } } as any,
      commandId: COMMAND,
      result: { status: 'completed' } as any,
      resolvedDeviceId: DEVICE,
      stdout: undefined,
    });

    expect(db.select).not.toHaveBeenCalled();
  });

  it('handleInstallPatchesResult does not double-count an online device the poll still owns', async () => {
    // The synchronous path writes no patch_job_results rows until
    // recordDeviceExecution runs, so an online device's result lands here first
    // with nothing to close. Counting it would decrement devices_pending twice.
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain([]) as any)
      .mockImplementationOnce(() => limitChain([{ taskOwns: true }]) as any);

    await handleInstallPatchesResult({
      agentId: 'agent-1',
      command: { id: COMMAND, payload: { patchJobId: JOB } } as any,
      commandId: COMMAND,
      result: { status: 'completed', exitCode: 0 } as any,
      resolvedDeviceId: DEVICE,
      stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, results: [] }),
    });

    expect(updates).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  describe('the restart a command result queues (#14401)', () => {
    const resultThatOwesARestart = () => {
      vi.mocked(db.select)
        .mockImplementationOnce(() => whereChain(queuedRows()) as any)
        .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
        .mockImplementationOnce(() => whereChain([]) as any)
        .mockImplementationOnce(() => limitChain([]) as any);
      vi.mocked(evaluateRebootPolicy).mockResolvedValue({
        shouldReboot: true, reason: 'policy always', deferred: false, windowEndsAt: null,
      } as any);
      return handleInstallPatchesResult({
        agentId: 'agent-1',
        command: { id: COMMAND, payload: { patchJobId: JOB } } as any,
        commandId: COMMAND,
        result: { status: 'completed', exitCode: 0 } as any,
        resolvedDeviceId: DEVICE,
        stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true, results: [] }),
      });
    };
    const rebootDelivers = (pushed: unknown) => {
      const deliver = vi.fn(async () => pushed);
      vi.mocked(executeReboot).mockResolvedValue({ success: true, delayMinutes: 15, deliver } as any);
      return deliver;
    };

    it('is handed to the transport to push, not pushed here', async () => {
      const deliver = rebootDelivers({ ok: true, delivery: 'delivered' });
      const outcome = await resultThatOwesARestart();
      expect(executeReboot).toHaveBeenCalledWith(DEVICE, 'policy always', expect.objectContaining({ deferDelivery: true }));
      expect(deliver).not.toHaveBeenCalled();
      if (outcome?.kind !== 'afterCommit') throw new Error('no delivery was returned');
      await outcome.run();
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(captureException).not.toHaveBeenCalled();
    });

    it('is reported when the claim refuses it at the push, as when it was pushed here', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      rebootDelivers({ ok: true, delivery: 'cancelled', cancelReason: 'requester_inactive' });
      const outcome = await resultThatOwesARestart();
      if (outcome?.kind !== 'afterCommit') throw new Error('no delivery was returned');
      await outcome.run();
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(1));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`reboot dispatch failed for device ${DEVICE}`));
    });
  });

  it('handleInstallPatchesResult finalises the device the transport resolved', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => whereChain(queuedRows()) as any)
      .mockImplementationOnce(() => limitChain([{ orgId: 'org-1', targets: {} }]) as any)
      .mockImplementationOnce(
        () =>
          whereChain([
            { id: 'patch-1', externalId: 'KB1' },
            { id: 'patch-2', externalId: 'KB2' },
          ]) as any,
      )
      .mockImplementationOnce(() => limitChain([]) as any);

    await handleInstallPatchesResult({
      agentId: 'agent-1',
      command: { id: COMMAND, payload: { patchJobId: JOB } } as any,
      commandId: COMMAND,
      result: { status: 'completed', exitCode: 0 } as any,
      resolvedDeviceId: DEVICE,
      stdout: JSON.stringify({
        success: true,
        installedCount: 2,
        failedCount: 0,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'KB1', status: 'installed' },
          { id: 'patch-2', externalId: 'KB2', status: 'installed' },
        ],
      }),
    });

    const rowWrites = resultRowWrites();
    expect(rowWrites).toHaveLength(2);
    expect(rowWrites.every((u) => u.values.status === 'completed')).toBe(true);
    expect(jobCounterUpdate()).toHaveProperty('devicesCompleted');
  });
});

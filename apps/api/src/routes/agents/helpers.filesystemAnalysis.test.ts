import { PgDialect } from 'drizzle-orm/pg-core';
import { captureException, captureMessage } from '../../services/sentry';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { commandResultSchema } from './schemas';

/**
 * Regression coverage for handleFilesystemAnalysisCommandResult — specifically
 * the baseline-completion logic and orgId threading. The whole function was
 * previously mocked everywhere, so its behavior was unguarded.
 */

const { dbMock, insertValuesMock, selectQueue, whereMock } = vi.hoisted(() => {
  const selectQueue: unknown[][] = [];
  const shift = () => selectQueue.shift() ?? [];
  const insertValuesMock = vi.fn();

  const whereMock = vi.fn();
  const dbMock = {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbMock)),
    select: vi.fn(() => {
      const rows = shift();
      const terminal = Object.assign(Promise.resolve(rows), {
        limit: vi.fn().mockResolvedValue(rows),
        orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
      });
      return { from: vi.fn().mockReturnValue({ where: vi.fn((condition: unknown) => { whereMock(condition); return terminal; }) }) };
    }),
    insert: vi.fn(() => ({
      values: vi.fn((vals: unknown) => {
        insertValuesMock(vals);
        return Object.assign(Promise.resolve(undefined), {
          returning: vi.fn().mockResolvedValue([{ id: 'row-1' }]),
        });
      }),
    })),
  };

  return { dbMock, insertValuesMock, selectQueue, whereMock };
});

// Devices parked in a holding org, by id (the helper's query is proven
// against Postgres in parkedCommandDelivery.integration.test.ts).
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('../../services/unassignedPool/deliveryEligibility', async () => ({
  ...(await vi.importActual<typeof import('../../services/unassignedPool/deliveryEligibility')>(
    '../../services/unassignedPool/deliveryEligibility',
  )),
  isParkedDevice: vi.fn(async (_reader: unknown, deviceId: string) => parkedDeviceIds.has(deviceId)),
}));

vi.mock('../../db', () => ({
  db: dbMock,
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
}));

vi.mock('../../db/schema', () => new Proxy({}, {
  get: (_t, prop: string) => (prop === 'then' ? undefined : { $inferSelect: {}, name: prop }),
  has: () => true,
}));

vi.mock('../../services/redis', () => ({ getRedis: vi.fn(() => null) }));
vi.mock('../../services/eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: vi.fn() }));
vi.mock('../../services/softwarePolicyService', () => ({ recordSoftwarePolicyAudit: vi.fn() }));
vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn().mockResolvedValue({ command: { id: 'resume-1' } }),
}));
vi.mock('../../services/filesystemAnalysis', () => ({
  claimFilesystemScanGeneration: vi.fn(async () => 'claimed'),
  setFilesystemScanGeneration: vi.fn(),
  clearFilesystemScanGeneration: vi.fn(),
  getFilesystemScanState: vi.fn(),
  mergeFilesystemAnalysisPayload: vi.fn(),
  parseFilesystemAnalysisStdout: vi.fn(),
  readCheckpointPendingDirectories: vi.fn(),
  readHotDirectories: vi.fn(() => []),
  saveFilesystemSnapshot: vi.fn(),
  upsertFilesystemScanState: vi.fn(),
}));
// The reads behind the decision and the lock are proven on real Postgres
// (filesystemAutomaticScan.integration.test.ts); the decision itself is real.
vi.mock('../../services/filesystemAutomaticScan', async (importActual) => ({
  ...(await importActual<typeof import('../../services/filesystemAutomaticScan')>()),
  loadAutomaticScanFacts: vi.fn(),
  lockAutomaticScan: vi.fn(),
}));
vi.mock('../../services/cloudflareMtls', () => ({ CloudflareMtlsService: vi.fn() }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../metrics', () => ({ recordSoftwareRemediationDecision: vi.fn() }));
vi.mock('../../services/aiRemoteToolsPolicy', () => ({
  checkDeviceRemoteToolsPolicy: vi.fn(async () => ({ allowed: true })),
}));
const { requesterCheck } = vi.hoisted(() => ({ requesterCheck: vi.fn() }));
vi.mock('../../services/commandAuthorizationSubject', () => ({
  capturedRequesterStillAuthorized: (...a: unknown[]) => requesterCheck(...a),
  capturedSessionScope: (subject: { scope?: string } | null) => subject?.scope,
}));
vi.mock('../../services/filesystemAnalysisPolicyMetrics', () => ({
  recordFilesystemAutoTriggerSkipped: vi.fn(),
}));

import { queueCommandForExecution } from '../../services/commandQueue';
import { checkDeviceRemoteToolsPolicy } from '../../services/aiRemoteToolsPolicy';
import { recordFilesystemAutoTriggerSkipped } from '../../services/filesystemAnalysisPolicyMetrics';

import { filesystemThresholdQuiet, handleFilesystemAnalysisCommandResult, maybeQueueThresholdFilesystemAnalysis } from './helpers';
import {
  claimFilesystemScanGeneration,
  setFilesystemScanGeneration,
  clearFilesystemScanGeneration,
  getFilesystemScanState,
  mergeFilesystemAnalysisPayload,
  parseFilesystemAnalysisStdout,
  readCheckpointPendingDirectories,
  saveFilesystemSnapshot,
  upsertFilesystemScanState,
} from '../../services/filesystemAnalysis';
import {
  loadAutomaticScanFacts, lockAutomaticScan, type AutomaticScanFacts,
} from '../../services/filesystemAutomaticScan';
import { tenantReads, tenantStateByDevice } from '../../__tests__/tenantWorkFixture';

const DEVICE_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-0000000000aa';
const AGENT_ID = 'agent-fs';

function baselineCommand() {
  return {
    id: '00000000-0000-4000-8000-0000000000cc',
    deviceId: DEVICE_ID,
    payload: { scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0 },
    createdBy: null,
  } as never;
}

function result(): z.infer<typeof commandResultSchema> {
  return { commandId: 'c', status: 'completed', exitCode: 0, stdout: '{"x":1}' } as never;
}

const HOUR = 60 * 60 * 1000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

/** A device that never had a scan. */
function scanFacts(over: Partial<AutomaticScanFacts> = {}): AutomaticScanFacts {
  return {
    lastSnapshotAt: null, scanInFlight: false, lastCommandAt: null, lastCommandEndedAt: null, volumeRuns: [], volumeSnapshotAt: null, hasCheckpoint: false,
    lastBaselineCompletedAt: null, lastAppliedCommandId: null, lastDiskUsedPercent: null, disks: [], ...over,
  };
}

/** An automatic scan of C: that ran `hours` ago and stopped at a checkpoint. */
function unfinishedFacts(hours: number, resumeAttempt: unknown): AutomaticScanFacts {
  const at = ago(hours);
  return scanFacts({
    lastSnapshotAt: at, volumeSnapshotAt: at, hasCheckpoint: true, lastAppliedCommandId: 'run',
    lastCommandAt: at, lastCommandEndedAt: at, volumeRuns: [{ id: 'run', resumeAttempt }],
  });
}

const queuedPayload = () => (insertValuesMock.mock.calls[0]![0] as { payload: Record<string, unknown> }).payload;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadAutomaticScanFacts).mockReset().mockResolvedValue(scanFacts());
  vi.mocked(lockAutomaticScan).mockReset().mockResolvedValue(true);
  parkedDeviceIds.clear();
  selectQueue.length = 0;
  dbMock.transaction.mockImplementation(async (fn) => fn(dbMock));
  vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('claimed');
  vi.mocked(parseFilesystemAnalysisStdout).mockReturnValue({ ok: true });
  vi.mocked(getFilesystemScanState).mockResolvedValue(null as never);
  vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValue({ allowed: true });
  requesterCheck.mockResolvedValue(true);
});

describe('handleFilesystemAnalysisCommandResult — baseline completion', () => {
  it('marks a partial (max-depth) baseline complete when no checkpoint dirs remain', async () => {
    // The headline fix: a snapshot flagged partial=true (routine max-depth
    // truncation) must NOT block completion — only pending checkpoint dirs do.
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ partial: true, scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    selectQueue.push([{ osType: 'linux' }]);
    selectQueue.push([{ mountPoint: '/', usedPercent: 42 }]); // deviceDisks read

    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);

    expect(upsertFilesystemScanState).toHaveBeenCalledTimes(1);
    const call = vi.mocked(upsertFilesystemScanState).mock.calls[0];
    expect(call).toBeDefined();
    const [dev, org, , updates] = call!;
    expect(dev).toBe(DEVICE_ID);
    expect(org).toBe(ORG_ID); // threaded, not re-queried
    expect(updates.lastBaselineCompletedAt).toBeInstanceOf(Date);
    expect(updates.aggregate).toEqual({}); // aggregate reset on completion
  });

  it('does NOT mark complete while checkpoint dirs are still pending', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ partial: true, scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: '/a', depth: 1 }]);
    selectQueue.push([{ osType: 'linux' }]);
    selectQueue.push([{ mountPoint: '/', usedPercent: 42 }]); // deviceDisks read
    selectQueue.push([]); // no in-flight resume scan

    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);

    const call = vi.mocked(upsertFilesystemScanState).mock.calls[0];
    expect(call).toBeDefined();
    const updates = call![3];
    expect(updates.lastBaselineCompletedAt).toBeNull();
    expect(updates.aggregate).not.toEqual({}); // aggregate retained for resume
  });

  it('threads the caller orgId into the snapshot write (OS-only device query)', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    selectQueue.push([{ osType: 'linux' }]);
    selectQueue.push([{ mountPoint: '/', usedPercent: 10 }]);

    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).toHaveBeenCalledWith(DEVICE_ID, ORG_ID, 'on_demand', '/', expect.any(Object), dbMock);
  });

  it('drops a non-completed result without writing anything', async () => {
    await handleFilesystemAnalysisCommandResult(
      baselineCommand(),
      { commandId: 'c', status: 'failed', exitCode: 1 } as never,
      ORG_ID,
      AGENT_ID,
    );
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
    expect(clearFilesystemScanGeneration).not.toHaveBeenCalled();
  });

  it('releases the volume generation when the agent refused the scan as scan_in_progress (#8509)', async () => {
    // The refused command was registered as the volume's generation when it
    // was queued. Left there, the RUNNING scan's result would be dropped as
    // superseded. Release it — only if it is still this command's.
    selectQueue.push([{ osType: 'windows' }]);
    const command = {
      id: '00000000-0000-4000-8000-0000000000dd',
      deviceId: DEVICE_ID,
      payload: { scanMode: 'baseline', trigger: 'threshold', path: 'c:/' },
      createdBy: null,
    } as never;

    await handleFilesystemAnalysisCommandResult(
      command,
      { commandId: 'c', status: 'failed', exitCode: 1, error: 'filesystem analysis already in progress', errorCode: 'scan_in_progress' } as never,
      ORG_ID,
      AGENT_ID,
    );

    expect(clearFilesystemScanGeneration).toHaveBeenCalledWith(DEVICE_ID, 'C:\\', '00000000-0000-4000-8000-0000000000dd', dbMock);
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', 'path_not_found'],
    ['failed', undefined],
    ['timeout', undefined],
  ])('releases the generation on a %s result (errorCode %s) so older good results are not superseded (#8945)', async (status, errorCode) => {
    selectQueue.push([{ osType: 'windows' }]);
    const command = {
      id: '00000000-0000-4000-8000-0000000000ee',
      deviceId: DEVICE_ID,
      payload: { scanMode: 'baseline', trigger: 'on_demand', path: 'c:/' },
      createdBy: null,
    } as never;
    await handleFilesystemAnalysisCommandResult(
      command,
      { commandId: 'c', status, exitCode: 1, error: 'boom', errorCode } as never,
      ORG_ID,
      AGENT_ID,
    );
    expect(clearFilesystemScanGeneration).toHaveBeenCalledWith(DEVICE_ID, 'C:\\', '00000000-0000-4000-8000-0000000000ee', dbMock);
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
  });

  it('warns and releases nothing when the refused command\u2019s device row is gone', async () => {
    selectQueue.push([]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleFilesystemAnalysisCommandResult(
      baselineCommand(),
      { commandId: 'c', status: 'failed', exitCode: 1, error: 'busy', errorCode: 'scan_in_progress' } as never,
      ORG_ID,
      AGENT_ID,
    );
    expect(clearFilesystemScanGeneration).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('scan generation not released'));
    warn.mockRestore();
  });
});

describe('handleFilesystemAnalysisCommandResult — scan-path keying (spec §5.1)', () => {
  function windowsCommand(path: unknown, autoContinue = false) {
    return {
      id: '00000000-0000-4000-8000-0000000000cc',
      deviceId: DEVICE_ID,
      payload: { scanMode: 'baseline', trigger: 'on_demand', autoContinue, resumeAttempt: 0, path },
      createdBy: null,
    } as never;
  }

  it('keys the snapshot and the scan state on the normalised command path', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    selectQueue.push([{ osType: 'windows' }]);                       // devices read
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);      // deviceDisks read

    await handleFilesystemAnalysisCommandResult(windowsCommand('d:/'), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).toHaveBeenCalledWith(
      DEVICE_ID, ORG_ID, 'on_demand', 'D:\\', expect.any(Object), dbMock,
    );
    expect(getFilesystemScanState).toHaveBeenCalledWith(DEVICE_ID, 'D:\\', dbMock);
    const [dev, org, scanPath] = vi.mocked(upsertFilesystemScanState).mock.calls[0]!;
    expect(dev).toBe(DEVICE_ID);
    expect(org).toBe(ORG_ID);
    expect(scanPath).toBe('D:\\');
  });

  it('falls back to the OS root when the command carried no path', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'C:\\', usedPercent: 80 }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand(undefined), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).toHaveBeenCalledWith(
      DEVICE_ID, ORG_ID, 'on_demand', 'C:\\', expect.any(Object), dbMock,
    );
  });

  it('takes the disk percent from the disk whose mount point IS the scanned volume (defect 8)', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    selectQueue.push([{ osType: 'windows' }]);
    // C: is listed first and is 80% full. The old code took `LIMIT 1` — an
    // arbitrary row — and recorded 80 as D:'s baseline.
    selectQueue.push([
      { mountPoint: 'C:\\', usedPercent: 80 },
      { mountPoint: 'd:/', usedPercent: 5 },
    ]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\'), result(), ORG_ID, AGENT_ID);

    const updates = vi.mocked(upsertFilesystemScanState).mock.calls[0]![3];
    expect(updates.lastDiskUsedPercent).toBe(5);
  });

  it('records no disk percent when the scanned volume has no matching disk row', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    vi.mocked(getFilesystemScanState).mockResolvedValue(null as never);
    selectQueue.push([{ osType: 'linux' }]);
    selectQueue.push([{ mountPoint: '/', usedPercent: 91 }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('/data'), result(), ORG_ID, AGENT_ID);

    const updates = vi.mocked(upsertFilesystemScanState).mock.calls[0]![3];
    // Never inherit an unrelated disk's figure — null means the next scan
    // takes a baseline, which is the safe answer.
    expect(updates.lastDiskUsedPercent).toBeNull();
  });

  it('drops a result whose command is no longer this volume\u2019s generation', async () => {
    // Amendment 18 / spec §13 #18. A continuation and a user-triggered rescan
    // of the same volume can both be in flight; without this the older result
    // overwrites the newer run's checkpoint with a stale frontier.
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('superseded' as never);
    selectQueue.push([{ osType: 'windows' }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\'), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it('drops a DUPLICATE delivery of the same command (idempotent application)', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('already_applied' as never);
    selectQueue.push([{ osType: 'windows' }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\'), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it('APPLIES a result when no scan-state row exists yet, rather than losing the scan', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('absent' as never);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\'), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).toHaveBeenCalled();
  });

  it('claims the generation for the SCANNED volume, not the device', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('claimed' as never);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);

    await handleFilesystemAnalysisCommandResult(windowsCommand('d:/'), result(), ORG_ID, AGENT_ID);

    expect(claimFilesystemScanGeneration).toHaveBeenCalledWith(
      DEVICE_ID, 'D:\\', '00000000-0000-4000-8000-0000000000cc', dbMock, ORG_ID,
    );
  });

  it('suppresses an auto-resume only on an in-flight scan of the SAME volume', async () => {
    // Found while wiring the generation (amendment 18): the continuation
    // check matched any in-flight filesystem_analysis on the DEVICE, so a
    // running C:\ scan silently cancelled a D:\ baseline's auto-resume and
    // the D:\ baseline never finished.
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\media', depth: 1 }]);
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('claimed' as never);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);
    selectQueue.push([]); // the path-scoped in-flight probe finds nothing for D:\

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\', true), result(), ORG_ID, AGENT_ID);

    expect(queueCommandForExecution).toHaveBeenCalledWith(
      DEVICE_ID,
      'filesystem_analysis',
      expect.objectContaining({ path: 'D:\\', resumeAttempt: 1 }),
      expect.anything(),
    );
    const probe = new PgDialect().sqlToQuery(whereMock.mock.calls[2]![0]);
    expect(probe.sql).toContain("->>'path' =");
    expect(probe.params).toContain('D:\\');
    // And the continuation records its OWN generation, or its result is
    // dropped as superseded the moment it comes back.
    expect(setFilesystemScanGeneration).toHaveBeenCalledWith(DEVICE_ID, ORG_ID, 'D:\\', 'resume-1');
  });

  it('hands the continuation\'s delivery to the transport and pushes nothing itself (#14401)', async () => {
    const deliver = vi.fn(async () => ({}) as never);
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ command: { id: 'resume-1' }, deliver } as never);
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);

    const outcome = await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\', true), result(), ORG_ID, AGENT_ID);

    expect(deliver).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ kind: 'afterCommit' });
    await outcome!.run();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  // #5137: the server continues the scan on the starter's behalf. The next step
  // is re-checked for that person only when the first one was.
  const SUBJECT = { v: 1, kind: 'user', userId: 'u', permission: { resource: 'devices', action: 'execute' } };
  it.each([
    ['captured', SUBJECT, true],
    ['none', null, false],
  ])('a continuation of a scan whose requester was %s is queued the same way', async (_label, subject, expected) => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);
    const command = Object.assign({}, windowsCommand('D:\\', true), { createdBy: 'u', authorizationSubject: subject }) as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    expect(vi.mocked(queueCommandForExecution).mock.calls[0]![3]).toMatchObject({ userId: 'u', requesterSession: expected, preferHeartbeat: false });
  });

  it('stops the chain when the person who started the scan lost their access', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);
    requesterCheck.mockResolvedValue(false);
    const command = Object.assign({}, windowsCommand('D:\\', true), { createdBy: 'u', authorizationSubject: SUBJECT }) as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    expect(requesterCheck).toHaveBeenCalledWith(dbMock, DEVICE_ID, SUBJECT);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(insertValuesMock.mock.calls.filter(([v]) => (v as { type?: string }).type === 'filesystem_analysis')).toEqual([]);
    // What the scan found so far is kept.
    expect(saveFilesystemSnapshot).toHaveBeenCalled();
  });

  it('leaves the answer to the heartbeat claim when it cannot be read: queued, not pushed', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);
    requesterCheck.mockRejectedValue(new Error('connection reset'));
    const command = Object.assign({}, windowsCommand('D:\\', true), { createdBy: 'u', authorizationSubject: SUBJECT }) as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    expect(vi.mocked(queueCommandForExecution).mock.calls[0]![3]).toMatchObject({ requesterSession: true, preferHeartbeat: true });
  });

  it('the raw fallback row keeps the captured requester of the scan it continues', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'refused' } as never);
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);
    const command = Object.assign({}, windowsCommand('D:\\', true), { createdBy: 'u', authorizationSubject: SUBJECT }) as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    const inserted = insertValuesMock.mock.calls.map(([v]) => v as { type?: string }).filter((v) => v.type === 'filesystem_analysis');
    expect(inserted).toEqual([expect.objectContaining({ createdBy: 'u', authorizationSubject: SUBJECT })]);
  });

  it('owes no delivery when the device is not online: the row waits for its heartbeat', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\deep', depth: 3 }]);
    selectQueue.push([{ osType: 'windows' }], [], []);

    expect(await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\', true), result(), ORG_ID, AGENT_ID)).toBeUndefined();
    expect(queueCommandForExecution).toHaveBeenCalledTimes(1);
  });

  it('writes nothing at all when the device row cannot be resolved', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    selectQueue.push([]); // devices read returns nothing

    await handleFilesystemAnalysisCommandResult(windowsCommand('D:\\'), result(), ORG_ID, AGENT_ID);

    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });
});

 describe('result persistence transaction and drop telemetry', () => {
  it('rolls back a failed write and permits redelivery', async () => {
    let applied = false;
    const tx = { marker: 'transaction', select: dbMock.select };
    dbMock.transaction.mockImplementation(async (fn) => {
      const before = applied;
      try { return await fn(tx); } catch (error) { applied = before; throw error; }
    });
    vi.mocked(claimFilesystemScanGeneration).mockImplementation(async () => {
      if (applied) return 'already_applied';
      applied = true;
      return 'claimed';
    });
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ summary: {} });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    vi.mocked(saveFilesystemSnapshot).mockRejectedValueOnce(new Error('write failed')).mockResolvedValue(null);
    selectQueue.push([{ osType: 'linux' }], [], [{ osType: 'linux' }], []);
    await expect(handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID)).rejects.toThrow('write failed');
    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);
    expect(saveFilesystemSnapshot).toHaveBeenCalledTimes(2);
    expect(claimFilesystemScanGeneration).toHaveBeenLastCalledWith(DEVICE_ID, '/', expect.any(String), tx, ORG_ID);
    expect(saveFilesystemSnapshot).toHaveBeenLastCalledWith(DEVICE_ID, ORG_ID, 'on_demand', '/', expect.any(Object), tx);
    expect(upsertFilesystemScanState).toHaveBeenLastCalledWith(DEVICE_ID, ORG_ID, '/', expect.any(Object), tx);
  });

  // #8024 / Sentry BREEZE-39. Every drop used to be captureException(new
  // Error(`... ${command.id} dropped: ...`)). scrubEvent replaces an exception's
  // value with '[redacted]' and these carried no allowlisted tag, so all of
  // them reached Sentry as one contentless "Error: [redacted]" whose culprit is
  // this handler — indistinguishable from a crash, and the expected supersede
  // case was reported as an error on every overlapping scan.
  it('logs a superseded result without reporting it to Sentry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selectQueue.push([{ osType: 'linux' }]);
    vi.mocked(claimFilesystemScanGeneration).mockResolvedValue('superseded');
    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);
    expect(claimFilesystemScanGeneration).toHaveBeenCalledTimes(1);
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(
      /filesystem_analysis command 00000000-0000-4000-8000-0000000000cc .*superseded by a newer scan of \/;/,
    ));
    warn.mockRestore();
  });

  it.each([
    ['already_applied', 'filesystem_analysis_result_duplicate'],
    ['unknown device', 'filesystem_analysis_result_unknown_device'],
    ['unparseable stdout', 'filesystem_analysis_result_unparseable'],
  ] as const)('reports %s under its own event code, never as an exception', async (reason, eventCode) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selectQueue.push(reason === 'unknown device' ? [] : [{ osType: 'linux' }]);
    if (reason === 'unparseable stdout') vi.mocked(parseFilesystemAnalysisStdout).mockReturnValue({});
    if (reason === 'already_applied') vi.mocked(claimFilesystemScanGeneration).mockResolvedValue(reason);
    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith(expect.any(String), { eventCode });
    // The id is unbounded: it belongs in the console line, never in the event.
    expect(JSON.stringify(vi.mocked(captureMessage).mock.calls[0])).not.toContain('00000000-0000-4000-8000-0000000000cc');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('00000000-0000-4000-8000-0000000000cc'));
    warn.mockRestore();
  });
 });

describe('handleFilesystemAnalysisCommandResult — malformed result shapes (#8024)', () => {
  // The real parser, not the mock: these are the shapes a completed result can
  // arrive in (stdout is optional in commandResultSchema; an agent can send
  // truncated or non-object JSON) and none of them may throw or write.
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../services/filesystemAnalysis')>(
      '../../services/filesystemAnalysis',
    );
    vi.mocked(parseFilesystemAnalysisStdout).mockImplementation(actual.parseFilesystemAnalysisStdout);
  });

  it.each([
    ['no stdout', undefined],
    ['empty stdout', ''],
    ['truncated JSON', '{"path":"/","summary":{"filesScanned":12'],
    ['a JSON array', '[{"path":"/"}]'],
    ['JSON null', 'null'],
    ['a JSON string', '"ok"'],
  ])('a completed result with %s is reported as unparseable, not thrown', async (_label, stdout) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const completed = { status: 'completed', exitCode: 0, ...(stdout === undefined ? {} : { stdout }) } as never;
    await expect(handleFilesystemAnalysisCommandResult(baselineCommand(), completed, ORG_ID, AGENT_ID)).resolves.toBeUndefined();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledWith(expect.any(String), { eventCode: 'filesystem_analysis_result_unparseable' });
    warn.mockRestore();
  });

  it.each([
    ['failed with an agent error and no stdout', { status: 'failed', exitCode: 1, error: 'failed to stat path: no such file' }],
    ['timeout with no stdout', { status: 'timeout' }],
  ])('a %s result writes nothing and reports nothing', async (_label, shape) => {
    await expect(handleFilesystemAnalysisCommandResult(baselineCommand(), shape as never, ORG_ID, AGENT_ID)).resolves.toBeUndefined();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(saveFilesystemSnapshot).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });
 });

describe('filesystem analysis for a device whose tenant is not active', () => {
  it('never queues a threshold scan', async () => {
    tenantStateByDevice.set(DEVICE_ID, null);
    const queued = await maybeQueueThresholdFilesystemAnalysis(
      { id: DEVICE_ID, osType: 'windows', orgId: ORG_ID } as never,
      99,
    );
    expect(queued).toEqual({ queued: false });
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('reads the tenant status only for a device past the cooldowns, just before the insert', async () => {
    const recentSnapshotDevice = { id: '00000000-0000-4000-8000-0000000002a1', osType: 'windows', orgId: ORG_ID } as never;
    vi.mocked(loadAutomaticScanFacts).mockResolvedValue(scanFacts({ lastSnapshotAt: ago(1) }));
    await expect(maybeQueueThresholdFilesystemAnalysis(recentSnapshotDevice, 99)).resolves.toEqual({ queued: false });

    const recentCommandDevice = { id: '00000000-0000-4000-8000-0000000002a2', osType: 'windows', orgId: ORG_ID } as never;
    vi.mocked(loadAutomaticScanFacts).mockResolvedValue(scanFacts({
      lastCommandAt: ago(1), lastCommandEndedAt: ago(1), volumeRuns: [{ id: 'command-1', resumeAttempt: 0 }],
    }));
    await expect(maybeQueueThresholdFilesystemAnalysis(recentCommandDevice, 99)).resolves.toEqual({ queued: false });

    expect(tenantReads).toEqual([]);
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('never falls back to a raw continuation insert', async () => {
    tenantStateByDevice.set(DEVICE_ID, null);
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'refused', refusal: 'tenant_inactive' } as never);
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\media', depth: 1 }]);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);
    selectQueue.push([]);

    await handleFilesystemAnalysisCommandResult(
      {
        id: '00000000-0000-4000-8000-0000000000cc',
        deviceId: DEVICE_ID,
        payload: { scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0, path: 'D:\\' },
        createdBy: null,
      } as never,
      result(),
      ORG_ID,
      AGENT_ID,
    );

    const commandInserts = insertValuesMock.mock.calls.filter(
      ([vals]) => (vals as { type?: string }).type === 'filesystem_analysis',
    );
    expect(commandInserts).toEqual([]);
  });
});

describe('disk-threshold scan for a device whose tenant is not active, on repeated heartbeats', () => {
  it('remembers the refusal for the same time as a policy refusal, then evaluates the device again', async () => {
    const device = { id: '00000000-0000-4000-8000-0000000003b1', osType: 'windows', orgId: ORG_ID } as never;
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      tenantStateByDevice.set('00000000-0000-4000-8000-0000000003b1', null);
      await expect(maybeQueueThresholdFilesystemAnalysis(device, 99)).resolves.toEqual({ queued: false });
      expect(tenantReads).toHaveLength(1);

      // A second heartbeat inside the window: no reads at all, no insert.
      now.mockReturnValue(start + 5 * 60 * 1000 - 1);
      await expect(maybeQueueThresholdFilesystemAnalysis(device, 99)).resolves.toEqual({ queued: false });
      expect(tenantReads).toHaveLength(1);
      expect(loadAutomaticScanFacts).toHaveBeenCalledTimes(1);
      expect(checkDeviceRemoteToolsPolicy).toHaveBeenCalledTimes(1);

      // After the window the device is evaluated again; now active, it is scanned.
      tenantStateByDevice.set('00000000-0000-4000-8000-0000000003b1', 'active');
      now.mockReturnValue(start + 5 * 60 * 1000 + 1);
      await expect(maybeQueueThresholdFilesystemAnalysis(device, 99)).resolves.toMatchObject({ queued: true });
      expect(tenantReads).toHaveLength(2);
      expect(insertValuesMock).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('does not hold back a device of an active tenant', async () => {
    const device = { id: '00000000-0000-4000-8000-0000000003b2', osType: 'windows', orgId: ORG_ID } as never;
    await expect(maybeQueueThresholdFilesystemAnalysis(device, 99)).resolves.toMatchObject({ queued: true });
    await expect(maybeQueueThresholdFilesystemAnalysis(device, 99)).resolves.toMatchObject({ queued: true });
    expect(tenantReads).toHaveLength(2);
    expect(insertValuesMock).toHaveBeenCalledTimes(2);
  });
});

describe('filesystem analysis for a device parked in a holding org', () => {
  it('never queues a threshold scan', async () => {
    // Its own id: another test's device could still be inside the remembered answer.
    const id = '00000000-0000-4000-8000-0000000004c1';
    parkedDeviceIds.add(id);
    const queued = await maybeQueueThresholdFilesystemAnalysis({ id, osType: 'windows', orgId: ORG_ID } as never, 99);
    expect(queued).toEqual({ queued: false });
    expect(loadAutomaticScanFacts).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('never falls back to a raw continuation insert', async () => {
    parkedDeviceIds.add(DEVICE_ID);
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'refused' } as never);
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\media', depth: 1 }]);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);
    selectQueue.push([]);

    await handleFilesystemAnalysisCommandResult(
      {
        id: '00000000-0000-4000-8000-0000000000cc',
        deviceId: DEVICE_ID,
        payload: { scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0, path: 'D:\\' },
        createdBy: null,
      } as never,
      result(),
      ORG_ID,
      AGENT_ID,
    );

    const commandInserts = insertValuesMock.mock.calls.filter(
      ([vals]) => (vals as { type?: string }).type === 'filesystem_analysis',
    );
    expect(commandInserts).toEqual([]);
  });
});

// #12321 — the continuation copies the earlier command's payload, which a
// caller supplied. When the queue refuses it, the raw fallback insert must not
// write a row that carries the server-only BitLocker-suspend key.
describe('filesystem analysis continuation and the suspendBitLocker fence (#12321)', () => {
  it('never falls back to a raw insert of a copied payload carrying the key', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'refused' } as never);
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\media', depth: 1 }]);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);
    selectQueue.push([]);

    await handleFilesystemAnalysisCommandResult(
      {
        id: '00000000-0000-4000-8000-0000000000cd',
        deviceId: DEVICE_ID,
        payload: {
          scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0, path: 'D:\\',
          SuspendBitLocker: true,
        },
        createdBy: null,
      } as never,
      result(),
      ORG_ID,
      AGENT_ID,
    );

    const commandInserts = insertValuesMock.mock.calls.filter(
      ([vals]) => (vals as { type?: string }).type === 'filesystem_analysis',
    );
    expect(commandInserts).toEqual([]);
  });
});

describe('automatic filesystem_analysis triggers honour the remote-tools policy (#8509)', () => {
  const DENIED = { allowed: false, reason: 'Remote tools are disabled by configuration policy' } as const;
  // The refusal memo is module-level state: give every test its own device.
  let seq = 0;
  let device: never;
  beforeEach(() => {
    seq += 1;
    device = { id: `00000000-0000-4000-8000-0000000001${String(seq).padStart(2, '0')}`, osType: 'windows', orgId: ORG_ID } as never;
  });

  function pendingBaseline() {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([{ path: 'D:\\media', depth: 1 }]);
    selectQueue.push([{ osType: 'windows' }]);
    selectQueue.push([{ mountPoint: 'D:\\', usedPercent: 5 }]);
    selectQueue.push([]); // no in-flight scan
  }
  const chainCommand = () => ({
    id: '00000000-0000-4000-8000-0000000000cc',
    deviceId: DEVICE_ID,
    payload: { scanMode: 'baseline', trigger: 'threshold', autoContinue: true, resumeAttempt: 3, path: 'D:\\' },
    createdBy: null,
  }) as never;

  it('threshold scan: policy off -> no command row, skip counted', async () => {
    vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValue(DENIED);
    const out = await maybeQueueThresholdFilesystemAnalysis(device, 99);
    expect(out).toEqual({ queued: false });
    expect(insertValuesMock).not.toHaveBeenCalled();
    expect(checkDeviceRemoteToolsPolicy).toHaveBeenCalledWith((device as { id: string }).id);
    expect(recordFilesystemAutoTriggerSkipped).toHaveBeenCalledWith('threshold');
  });

  it('threshold scan: a refused device is not re-looked-up on the next heartbeat', async () => {
    const other = device;
    vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValue(DENIED);
    await maybeQueueThresholdFilesystemAnalysis(other, 99);
    await maybeQueueThresholdFilesystemAnalysis(other, 99);
    expect(checkDeviceRemoteToolsPolicy).toHaveBeenCalledTimes(1);
    expect(recordFilesystemAutoTriggerSkipped).toHaveBeenCalledTimes(1);
  });

  it('threshold scan: policy on -> queues as before', async () => {
    const out = await maybeQueueThresholdFilesystemAnalysis(device, 99);
    expect(out.queued).toBe(true);
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
    expect(recordFilesystemAutoTriggerSkipped).not.toHaveBeenCalled();
  });

  it('threshold scan: below the disk threshold never looks up the policy', async () => {
    await maybeQueueThresholdFilesystemAnalysis(device, 10);
    expect(checkDeviceRemoteToolsPolicy).not.toHaveBeenCalled();
  });

  it('continuation: policy off -> chain stops, no queue and no raw insert', async () => {
    vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValue(DENIED);
    pendingBaseline();
    await handleFilesystemAnalysisCommandResult(chainCommand(), result(), ORG_ID, AGENT_ID);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
    expect(recordFilesystemAutoTriggerSkipped).toHaveBeenCalledWith('auto_resume');
  });

  it('continuation: the in-flight result is still persisted when the policy is off', async () => {
    vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValue(DENIED);
    pendingBaseline();
    await handleFilesystemAnalysisCommandResult(chainCommand(), result(), ORG_ID, AGENT_ID);
    expect(saveFilesystemSnapshot).toHaveBeenCalled();
  });

  it('continuation: policy on -> resumes as before', async () => {
    pendingBaseline();
    await handleFilesystemAnalysisCommandResult(chainCommand(), result(), ORG_ID, AGENT_ID);
    expect(queueCommandForExecution).toHaveBeenCalledWith(
      DEVICE_ID, 'filesystem_analysis', expect.objectContaining({ resumeAttempt: 4 }), expect.anything(),
    );
    expect(recordFilesystemAutoTriggerSkipped).not.toHaveBeenCalled();
  });
});

describe('automatic disk scans hold back while little changes (#15467)', () => {
  let seq = 0;
  let device: { id: string; osType: string; orgId: string };
  beforeEach(() => {
    seq += 1;
    device = { id: `00000000-0000-4000-8000-0000000005${String(seq).padStart(2, '0')}`, osType: 'windows', orgId: ORG_ID };
  });
  const beat = () => maybeQueueThresholdFilesystemAnalysis(device as never, 95);
  const PENDING = [{ path: 'C:\\Users', depth: 1 }];

  it('starts a full scan at the root on two workers, and clears what a dropped checkpoint had counted', async () => {
    await expect(beat()).resolves.toMatchObject({ queued: true, path: 'C:\\' });
    expect(queuedPayload()).toMatchObject({ path: 'C:\\', scanMode: 'baseline', workers: 2, resumeAttempt: 0 });
    expect(queuedPayload()).not.toHaveProperty('checkpoint');
    expect(upsertFilesystemScanState).toHaveBeenCalledWith(device.id, ORG_ID, 'C:\\', { checkpoint: {}, aggregate: {} });
    expect(setFilesystemScanGeneration).toHaveBeenCalledWith(device.id, ORG_ID, 'C:\\', 'row-1');
  });

  it('continues an unfinished scan from its checkpoint and keeps the aggregate, in nobody\'s name', async () => {
    vi.mocked(loadAutomaticScanFacts).mockResolvedValue(unfinishedFacts(3, 4));
    vi.mocked(getFilesystemScanState).mockResolvedValue({ checkpoint: { pendingDirs: PENDING } } as never);
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue(PENDING);
    await expect(beat()).resolves.toMatchObject({ queued: true });
    expect(queuedPayload()).toMatchObject({
      scanMode: 'baseline', trigger: 'threshold', workers: 2, resumeAttempt: 5, checkpoint: { pendingDirs: PENDING },
    });
    const row = insertValuesMock.mock.calls[0]![0];
    expect(row).not.toHaveProperty('createdBy');
    expect(row).not.toHaveProperty('authorizationSubject');
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it('starts at the root when the stored checkpoint names no usable folder', async () => {
    vi.mocked(loadAutomaticScanFacts).mockResolvedValue(unfinishedFacts(3, 4));
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    await expect(beat()).resolves.toMatchObject({ queued: true });
    expect(queuedPayload()).toMatchObject({ resumeAttempt: 0 });
    expect(queuedPayload()).not.toHaveProperty('checkpoint');
    expect(upsertFilesystemScanState).toHaveBeenCalledTimes(1);
  });

  it('remembers "nothing is due" for five minutes, then reads again', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      vi.mocked(loadAutomaticScanFacts).mockResolvedValue(scanFacts({ lastSnapshotAt: ago(1) }));
      await expect(beat()).resolves.toEqual({ queued: false });
      now.mockReturnValue(start + 5 * 60 * 1000 - 1);
      await expect(beat()).resolves.toEqual({ queued: false });
      expect(loadAutomaticScanFacts).toHaveBeenCalledTimes(1);
      now.mockReturnValue(start + 5 * 60 * 1000 + 1);
      await expect(beat()).resolves.toEqual({ queued: false });
      expect(loadAutomaticScanFacts).toHaveBeenCalledTimes(2);
      expect(checkDeviceRemoteToolsPolicy).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('drops the remembered answers of devices that never came back, and holds a bounded number', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const quietBeat = (n: number) => maybeQueueThresholdFilesystemAnalysis({ ...device, id: `quiet-${n}` } as never, 95);
    try {
      filesystemThresholdQuiet.clear();
      vi.mocked(loadAutomaticScanFacts).mockResolvedValue(scanFacts({ scanInFlight: true }));
      for (let n = 0; n < 3; n += 1) await quietBeat(n);
      expect(filesystemThresholdQuiet.size).toBe(3);
      now.mockReturnValue(start + 5 * 60 * 1000 + 1);
      await quietBeat(3);
      expect(filesystemThresholdQuiet.size).toBe(1);

      for (let n = 4; n < 10_050; n += 1) await quietBeat(n);
      expect(filesystemThresholdQuiet.size).toBe(10_000);
      // The newest answers are kept, the oldest made room.
      expect(filesystemThresholdQuiet.has('quiet-10049')).toBe(true);
      expect(filesystemThresholdQuiet.has('quiet-3')).toBe(false);
    } finally {
      now.mockRestore();
      filesystemThresholdQuiet.clear();
    }
  });

  it('writes nothing when another heartbeat of the device is queueing its scan', async () => {
    vi.mocked(lockAutomaticScan).mockResolvedValue(false);
    await expect(beat()).resolves.toEqual({ queued: false });
    expect(insertValuesMock).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it('decides again under the lock: a scan queued in between wins', async () => {
    vi.mocked(loadAutomaticScanFacts).mockResolvedValueOnce(scanFacts()).mockResolvedValueOnce(scanFacts({ scanInFlight: true }));
    await expect(beat()).resolves.toEqual({ queued: false });
    expect(insertValuesMock).not.toHaveBeenCalled();
    expect(upsertFilesystemScanState).not.toHaveBeenCalled();
  });

  it.each([
    ['an automatic scan runs on two workers, also when it started with more', 'threshold', 6, 2],
    ['a scan a person started keeps its number', 'on_demand', 6, 6],
  ])('the continuation of %s', async (_label, trigger, workers, expected) => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue(PENDING);
    selectQueue.push([{ osType: 'windows' }], [], []);
    const command = {
      id: '00000000-0000-4000-8000-0000000000cc', deviceId: DEVICE_ID, createdBy: null,
      payload: { scanMode: 'baseline', trigger, workers, autoContinue: true, resumeAttempt: 0, path: 'C:\\' },
    } as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    expect(vi.mocked(queueCommandForExecution).mock.calls[0]![2]).toMatchObject({ workers: expected });
  });

  it.each([
    ['a short scan', 'incremental', []],
    ['an unfinished full scan', 'baseline', PENDING],
  ])('%s leaves the figure of the last complete scan alone', async (_label, scanMode, pending) => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue(pending);
    vi.mocked(getFilesystemScanState).mockResolvedValue({ lastDiskUsedPercent: 86, lastBaselineCompletedAt: ago(5) } as never);
    selectQueue.push([{ osType: 'linux' }], [{ mountPoint: '/', usedPercent: 88.5 }]);
    const command = {
      id: '00000000-0000-4000-8000-0000000000cc', deviceId: DEVICE_ID, createdBy: null,
      payload: { scanMode, trigger: 'on_demand', autoContinue: false, path: '/' },
    } as never;
    await handleFilesystemAnalysisCommandResult(command, result(), ORG_ID, AGENT_ID);
    expect(vi.mocked(upsertFilesystemScanState).mock.calls[0]![3].lastDiskUsedPercent).toBe(86);
  });

  it('a complete scan without a disk figure does not keep the figure of an older one', async () => {
    vi.mocked(mergeFilesystemAnalysisPayload).mockReturnValue({ scanMode: 'baseline' });
    vi.mocked(readCheckpointPendingDirectories).mockReturnValue([]);
    vi.mocked(getFilesystemScanState).mockResolvedValue({ lastDiskUsedPercent: 88 } as never);
    selectQueue.push([{ osType: 'linux' }], []);
    await handleFilesystemAnalysisCommandResult(baselineCommand(), result(), ORG_ID, AGENT_ID);
    expect(vi.mocked(upsertFilesystemScanState).mock.calls[0]![3].lastDiskUsedPercent).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nudgeConnectionHealth } from '../services/connectionHealth/nudge';
import { PgDialect } from 'drizzle-orm/pg-core';
import { UNINSTALL_REASON_DEVICE_REMOVE } from '../services/deviceUninstallDrain';

const { selectMock, updateMock, executeMock, deviceCommandsTable, restoreJobsTable, backupJobsTable, devicesTable, softwareDeploymentsTable, deploymentResultsTable, scriptExecutionsTable, scriptExecutionBatchesTable, queueBackupStopCommandMock, applyAutomationActionTerminalMock, readRefusalMock } = vi.hoisted(() => ({
  readRefusalMock: vi.fn(),
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  executeMock: vi.fn(),
  deviceCommandsTable: {
    id: 'device_commands.id',
    type: 'device_commands.type',
    status: 'device_commands.status',
    payload: 'device_commands.payload',
    createdAt: 'device_commands.created_at',
    executedAt: 'device_commands.executed_at',
    completedAt: 'device_commands.completed_at',
    result: 'device_commands.result',
    deviceId: 'device_commands.device_id',
    uninstallReasons: 'device_commands.uninstall_reasons',
    deviceRemoveExpiresAt: 'device_commands.device_remove_expires_at',
    deliverBy: 'device_commands.deliver_by',
    submittedOrgId: 'device_commands.submitted_org_id',
  },
  restoreJobsTable: {
    id: 'restore_jobs.id',
    commandId: 'restore_jobs.command_id',
    status: 'restore_jobs.status',
    targetConfig: 'restore_jobs.target_config',
    completedAt: 'restore_jobs.completed_at',
    updatedAt: 'restore_jobs.updated_at',
    createdAt: 'restore_jobs.created_at',
  },
  backupJobsTable: {
    id: 'backup_jobs.id',
    deviceId: 'backup_jobs.device_id',
    status: 'backup_jobs.status',
    seedOrdinal: 'backup_jobs.seed_ordinal',
    seedResult: 'backup_jobs.seed_result',
    verifiedFiles: 'backup_jobs.verified_files',
    verifiedSize: 'backup_jobs.verified_size',
    fileCount: 'backup_jobs.file_count',
    lastProgressAt: 'backup_jobs.last_progress_at',
    lastKeepaliveAt: 'backup_jobs.last_keepalive_at',
    totalSize: 'backup_jobs.total_size',
    transferredSize: 'backup_jobs.transferred_size',
    startedAt: 'backup_jobs.started_at',
    createdAt: 'backup_jobs.created_at',
    completedAt: 'backup_jobs.completed_at',
    updatedAt: 'backup_jobs.updated_at',
    errorLog: 'backup_jobs.error_log',
  },
  devicesTable: {
    id: 'devices.id',
    status: 'devices.status',
    lastSeenAt: 'devices.last_seen_at',
  },
  softwareDeploymentsTable: {
    id: 'software_deployments.id',
    dispatchedAt: 'software_deployments.dispatched_at',
  },
  deploymentResultsTable: {
    id: 'deployment_results.id',
    deploymentId: 'deployment_results.deployment_id',
    status: 'deployment_results.status',
    completedAt: 'deployment_results.completed_at',
    errorMessage: 'deployment_results.error_message',
    deviceCommandId: 'deployment_results.device_command_id',
  },
  scriptExecutionsTable: {
    id: 'script_executions.id',
    status: 'script_executions.status',
    scriptId: 'script_executions.script_id',
    createdAt: 'script_executions.created_at',
    startedAt: 'script_executions.started_at',
    completedAt: 'script_executions.completed_at',
    errorMessage: 'script_executions.error_message',
  },
  scriptExecutionBatchesTable: {
    id: 'script_execution_batches.id',
    devicesTargeted: 'script_execution_batches.devices_targeted',
    devicesCompleted: 'script_execution_batches.devices_completed',
    devicesFailed: 'script_execution_batches.devices_failed',
    status: 'script_execution_batches.status',
    completedAt: 'script_execution_batches.completed_at',
  },
  queueBackupStopCommandMock: vi.fn(),
  applyAutomationActionTerminalMock: vi.fn().mockResolvedValue(true),
}));

// Only the runStaleCommandReaperCycle suite drives the system-context wrapper;
// every other suite calls domain functions directly and never reaches it.
const { withSystemMock } = vi.hoisted(() => ({ withSystemMock: vi.fn() }));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {},
  Job: class {},
}));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    withSystemDbAccessContext: (...args: unknown[]) => withSystemMock(...(args as [])),
    db: {
      ...actual.db,
      select: (...args: unknown[]) => selectMock(...(args as [])),
      update: (...args: unknown[]) => updateMock(...(args as [])),
      execute: (...args: unknown[]) => executeMock(...(args as [])),
    },
  };
});

vi.mock('../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/schema')>();
  return {
    ...actual,
    deviceCommands: deviceCommandsTable,
    restoreJobs: restoreJobsTable,
    backupJobs: backupJobsTable,
    devices: devicesTable,
    softwareDeployments: softwareDeploymentsTable,
    deploymentResults: deploymentResultsTable,
    scriptExecutions: scriptExecutionsTable,
    scriptExecutionBatches: scriptExecutionBatchesTable,
  };
});

// Opens its own system contexts, so the cycle does not wrap it: one call here stands for its pass.
vi.mock('../services/patchSettledInstalls', () => ({
  closeSettledPatchInstalls: () => withSystemMock(async () => 0),
}));

vi.mock('../services/agentSignalRefusals', () => ({ readLastAgentSignalRefusal: async () => (await readRefusalMock()) ?? null }));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

vi.mock('../services/commandQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/commandQueue')>();
  return {
    ...actual,
    queueBackupStopCommand: (...args: unknown[]) => queueBackupStopCommandMock(...(args as [])),
  };
});

import {
  reapStaleDeviceCommands,
  reapStaleBackupJobs,
  reapStaleSoftwareDeploymentResults,
  resolveMaxReapPerRun,
  SOFTWARE_INSTALL_TIMEOUT_MS,
  reapStaleScriptExecutions,
  reapCommandlessPendingRestores,
  backupNoTransferWindowMs,
  BACKUP_NO_TRANSFER_MIN_WINDOW_MS,
  BACKUP_NO_TRANSFER_MAX_WINDOW_MS,
  runStaleCommandReaperCycle,
} from './staleCommandReaper';
import { resetSignalRecordingWindowForTests, signalRecordingWindowStart } from './backupSignalRecording';
import {
  DbAccessContextPrologueAbortedError,
  DbAccessContextPrologueTimeoutError,
  DbPoolAcquireAbortedError,
  DbPoolAcquireTimeoutError,
} from '../db/prologueDeadline';

// #11766: the backup reaper discounts silence from before its signal-recording
// window opened. Every suite below that is not about that window runs with one
// open since the epoch, so nothing is discounted.
beforeEach(() => {
  resetSignalRecordingWindowForTests(0);
});

function selectChain(resolvedValue: unknown) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

function backupUpdateChain(returningValue: unknown) {
  return {
    set: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue(returningValue),
      })),
    })),
  };
}

// The `0 == unlimited` knob is subtle and availability-critical: drizzle's
// `.limit(0)` returns ZERO rows, so a naive pass-through would silently
// disable the reaper entirely rather than uncapping it. #2823 also changed
// what an EMPTY `STALE_REAPER_MAX_PER_RUN` resolves to — it used to reach
// this mapping as 0 (unlimited); it now reaches it as the 5000 default.
describe('resolveMaxReapPerRun', () => {
  it('passes a positive cap through', () => {
    expect(resolveMaxReapPerRun(5000)).toBe(5000);
    expect(resolveMaxReapPerRun(1)).toBe(1);
  });

  it('maps an explicit 0 to unlimited, never to a zero-row limit', () => {
    expect(resolveMaxReapPerRun(0)).toBe(Number.MAX_SAFE_INTEGER);
    expect(resolveMaxReapPerRun(0)).not.toBe(0);
  });

  it('falls back to the default for a negative cap', () => {
    expect(resolveMaxReapPerRun(-1)).toBe(5000);
  });
});

describe('stale command reaper', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('propagates timeout failures into restore jobs for all restore command types', async () => {
    // #6415: the restore family's ceiling is now 24 h, so this fixture has to
    // be older than a day for every row in it to be genuinely due.
    const staleCreatedAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: 'cmd-restore',
        type: 'backup_restore',
        status: 'pending',
        payload: null,
        createdAt: staleCreatedAt,
        executedAt: null,
        // #5128: exercises the LEGACY (created_at + execution timeout) path —
        // no deliver_by deadline set on this row.
        deliverBy: null,
      },
      {
        id: 'cmd-vm',
        type: 'vm_restore_from_backup',
        status: 'sent',
        payload: null,
        createdAt: staleCreatedAt,
        executedAt: staleCreatedAt,
        deliverBy: null,
      },
      {
        id: 'cmd-boot',
        type: 'vm_instant_boot',
        status: 'sent',
        payload: null,
        createdAt: staleCreatedAt,
        executedAt: staleCreatedAt,
        deliverBy: null,
      },
      {
        id: 'cmd-bmr',
        type: 'bmr_recover',
        status: 'pending',
        payload: null,
        createdAt: staleCreatedAt,
        executedAt: null,
        deliverBy: null,
      },
    ]));

    const deviceCommandReturning = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'cmd-restore' }])
      .mockResolvedValueOnce([{ id: 'cmd-vm' }])
      .mockResolvedValueOnce([{ id: 'cmd-boot' }])
      .mockResolvedValueOnce([{ id: 'cmd-bmr' }]);

    const deviceCommandSet = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: deviceCommandReturning,
      })),
    }));

    const restoreWhere = vi.fn().mockResolvedValue([]);
    const restoreSet = vi.fn(() => ({
      where: restoreWhere,
    }));

    // propagateTimedOutDeviceCommand now unconditionally updates
    // deploymentResults too (keyed on device_command_id, guarded on
    // status='pending') before it ever reaches restoreJobs — needs a mock
    // branch even though none of these rows are software-install commands.
    const deploymentResultsSet = vi.fn(() => ({
      where: vi.fn().mockResolvedValue(undefined),
    }));

    updateMock.mockImplementation((table: unknown) => {
      if (table === deviceCommandsTable) {
        return { set: deviceCommandSet };
      }
      if (table === restoreJobsTable) {
        return { set: restoreSet };
      }
      if (table === deploymentResultsTable) {
        return { set: deploymentResultsSet };
      }
      throw new Error(`Unexpected table update: ${String(table)}`);
    });

    const reaped = await reapStaleDeviceCommands();

    expect(reaped).toBe(4);
    expect(deviceCommandReturning).toHaveBeenCalledTimes(4);
    expect(restoreWhere).toHaveBeenCalledTimes(4);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledTimes(4);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      source: 'reaper',
      commandId: 'cmd-restore',
      terminalStatus: 'timed_out',
    }));
  });

  // #6415 — progress does not reset the reaper's clock, so the ONLY thing
  // standing between a healthy 3-hour rebuild and a spurious "failed" is the
  // ceiling. Pin that a restore command three hours in flight is left alone.
  it('leaves a whole-machine restore that is 3 hours in flight alone (#6415)', async () => {
    const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: 'cmd-bmr-live',
        type: 'bare_metal_rebuild',
        status: 'sent',
        payload: null,
        createdAt: executedAt,
        executedAt,
        deliverBy: null,
      },
      {
        id: 'cmd-vm-live',
        type: 'vm_restore_from_backup',
        status: 'sent',
        payload: null,
        createdAt: executedAt,
        executedAt,
        deliverBy: null,
      },
      // The LEGACY branch (`deliver_by` NULL, never flipped to `sent`) clocks
      // from created_at against the same per-type budget, so it regressed
      // identically and has to be pinned separately — the two branches share
      // nothing but `getCommandTimeoutMs`.
      {
        id: 'cmd-bmr-legacy',
        type: 'bmr_recover',
        status: 'pending',
        payload: null,
        createdAt: executedAt,
        executedAt: null,
        deliverBy: null,
      },
    ]));

    updateMock.mockImplementation((table: unknown) => {
      throw new Error(`Unexpected table update: ${String(table)}`);
    });

    const reaped = await reapStaleDeviceCommands();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
    expect(applyAutomationActionTerminalMock).not.toHaveBeenCalled();
  });

  // #7105 item 3 — a timed-out backup command used to fail only its
  // device_commands row; the backup_jobs row it owns stayed `running` until
  // the backup reaper's 24 h absolute cap. mssql_backup / hyperv_backup rows
  // (routes: payload.jobId; AI tools: payload.backupJobId) are the live case.
  describe('backup command timeout → backup_jobs (#7105)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const JOB_ID = '6f1c2b1e-5b0a-4c55-9d7e-2a8f3c1b9e40';

    // Walks a drizzle condition tree for a string — the mocked table columns
    // are plain strings, so a dropped `eq(backupJobs.deviceId, …)` disappears
    // from the tree.
    function conditionMentions(root: unknown, needle: string): boolean {
      const seen = new WeakSet<object>();
      const walk = (value: unknown): boolean => {
        if (typeof value === 'string') return value === needle;
        if (!value || typeof value !== 'object') return false;
        if (seen.has(value as object)) return false;
        seen.add(value as object);
        return Object.values(value as Record<string, unknown>).some(walk);
      };
      return walk(root);
    }

    const backupWhere = vi.fn();

    function wireUpdates(backupReturning: unknown[] = [{ id: JOB_ID }]) {
      backupWhere.mockImplementation(() => ({ returning: vi.fn().mockResolvedValue(backupReturning) }));
      const backupSet = vi.fn(() => ({ where: backupWhere }));
      updateMock.mockImplementation((table: unknown) => {
        if (table === deviceCommandsTable) {
          return { set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'cmd' }]) })) })) };
        }
        if (table === deploymentResultsTable) return { set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) };
        if (table === restoreJobsTable) return { set: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })) };
        if (table === backupJobsTable) return { set: backupSet };
        throw new Error(`Unexpected table update: ${String(table)}`);
      });
      return backupSet;
    }

    it.each([
      ['mssql_backup (route payload.jobId)', 'mssql_backup', { jobId: JOB_ID }, 3 * 60 * 60 * 1000],
      ['hyperv_backup (AI tool payload.backupJobId)', 'hyperv_backup', { backupJobId: JOB_ID }, 3 * 60 * 60 * 1000],
      ['backup_run (24 h tier)', 'backup_run', { jobId: JOB_ID }, DAY + 60_000],
    ])('fails the owning backup job when a %s command times out', async (_label, type, payload, ageMs) => {
      const executedAt = new Date(Date.now() - ageMs);
      selectMock
        .mockReturnValueOnce(selectChain([{
          id: 'cmd', type, status: 'sent', payload, deviceId: 'device-1',
          createdAt: executedAt, executedAt, deliverBy: null,
        }]))
        .mockReturnValueOnce(selectChain([{ errorLog: 'queued on agent' }]));
      const backupSet = wireUpdates();

      expect(await reapStaleDeviceCommands()).toBe(1);

      // Both the lookup and the write are fenced on the COMMAND's device, so a
      // payload naming another device's job can touch nothing.
      const lookupChain = selectMock.mock.results[1]!.value as { where: ReturnType<typeof vi.fn> };
      const lookupWhere = lookupChain.where.mock.calls[0]?.[0];
      expect(conditionMentions(lookupWhere, 'backup_jobs.device_id')).toBe(true);
      expect(conditionMentions(lookupWhere, 'device-1')).toBe(true);
      const updateWhere = backupWhere.mock.calls[0]?.[0];
      expect(conditionMentions(updateWhere, 'backup_jobs.device_id')).toBe(true);
      expect(conditionMentions(updateWhere, 'device-1')).toBe(true);

      expect(backupSet).toHaveBeenCalledTimes(1);
      const set = (backupSet.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(set.status).toBe('failed');
      expect(new PgDialect().sqlToQuery(set.seedResult as never).sql).toContain("- 'seedPhase'");
      // Marker-stamped so a late genuine completion can still flip the row
      // failed→completed (STALE_BACKUP_REAP_MARKER / FIX 7), and appended to
      // the existing log rather than replacing it.
      expect(set.errorLog).toMatch(/^queued on agent\n\[stale-backup-reaper\] Backup command timed out: /);
      expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
    });

    it('contains a backup_jobs failure so the rest of the propagation (DR reconcile) still runs', async () => {
      const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      selectMock
        .mockReturnValueOnce(selectChain([{
          id: 'cmd', type: 'mssql_backup', status: 'sent', payload: { jobId: JOB_ID }, deviceId: 'device-1',
          createdAt: executedAt, executedAt, deliverBy: null,
        }]))
        .mockImplementationOnce(() => { throw new Error('connection reset'); });
      wireUpdates();
      const { captureException } = await import('../services/sentry');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        expect(await reapStaleDeviceCommands()).toBe(1);
        expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'connection reset' }));
        // Contained INSIDE propagation, not by the caller's catch: the caller's
        // catch logs "Failed to propagate stale command", which must not fire.
        expect(errorSpy.mock.calls.some((c) => String(c[0]).includes('Failed to propagate stale command'))).toBe(false);
        expect(errorSpy.mock.calls.some((c) => String(c[0]).includes('Failed to fail backup job'))).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('leaves backup_jobs alone for a non-backup command that happens to carry a jobId', async () => {
      const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      selectMock.mockReturnValueOnce(selectChain([{
        id: 'cmd', type: 'software_install', status: 'sent', payload: { jobId: JOB_ID }, deviceId: 'device-1',
        createdAt: executedAt, executedAt, deliverBy: null,
      }]));
      const backupSet = wireUpdates();

      expect(await reapStaleDeviceCommands()).toBe(1);
      expect(backupSet).not.toHaveBeenCalled();
    });

    it('does not touch a backup job that is no longer in flight (or belongs to another device)', async () => {
      const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      selectMock
        .mockReturnValueOnce(selectChain([{
          id: 'cmd', type: 'mssql_backup', status: 'sent', payload: { jobId: JOB_ID }, deviceId: 'device-1',
          createdAt: executedAt, executedAt, deliverBy: null,
        }]))
        // The lookup is fenced on (id, device_id, status in pending/running).
        .mockReturnValueOnce(selectChain([]));
      const backupSet = wireUpdates();

      expect(await reapStaleDeviceCommands()).toBe(1);
      expect(backupSet).not.toHaveBeenCalled();
    });

    it('skips a job id that is not a uuid instead of aborting the lookup (22P02)', async () => {
      const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      selectMock.mockReturnValueOnce(selectChain([{
        id: 'cmd', type: 'mssql_backup', status: 'sent', payload: { jobId: 'not-a-uuid' }, deviceId: 'device-1',
        createdAt: executedAt, executedAt, deliverBy: null,
      }]));
      const backupSet = wireUpdates();

      expect(await reapStaleDeviceCommands()).toBe(1);
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(backupSet).not.toHaveBeenCalled();
    });

    it('does not time out a backup_run command 3 hours in (the 24 h tier, not the 30 min default)', async () => {
      const executedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      selectMock.mockReturnValueOnce(selectChain([{
        id: 'cmd', type: 'backup_run', status: 'sent', payload: { jobId: JOB_ID }, deviceId: 'device-1',
        createdAt: executedAt, executedAt, deliverBy: null,
      }]));
      wireUpdates();

      expect(await reapStaleDeviceCommands()).toBe(0);
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  // #2774 — a drain-window self_uninstall must outlive the 30-min timeout
  // while (and only while) its tenant is `offboarding`. Pin that the SELECT's
  // WHERE carries the offboarding-scoped exemption so a refactor can't
  // silently drop it and resurrect the silent-expiry bug.
  it('scopes the self_uninstall reap exemption to offboarding tenants', async () => {
    const chain = selectChain([]);
    selectMock.mockReturnValueOnce(chain);

    await reapStaleDeviceCommands();

    const whereArg = chain.where.mock.calls[0]?.[0];
    const containsString = (root: unknown, needle: string): boolean => {
      const seen = new WeakSet<object>();
      const walk = (value: unknown): boolean => {
        if (typeof value === 'string') return value.includes(needle);
        if (!value || typeof value !== 'object') return false;
        if (seen.has(value as object)) return false;
        seen.add(value as object);
        return Object.values(value as Record<string, unknown>).some(walk);
      };
      return walk(root);
    };
    expect(containsString(whereArg, 'self_uninstall')).toBe(true);
    expect(containsString(whereArg, 'offboarding')).toBe(true);
  });

  // #3986 Task 10 — the device-remove drain gets its OWN arm inside the same
  // NOT(...) wrapper, independent of the #2774 offboarding arm above (which
  // stays untouched — see module comment on why it is NOT reused/widened).
  //
  // These compile the actual `.where()` argument to real parameterized SQL
  // via `PgDialect().sqlToQuery(...)` and assert on both `.sql` and
  // `.params` — the documented history here is that a bare `toContain(...)`
  // substring check passes identically whether the code wrote `and()` or
  // `or()`, or whether a clause got dropped, so structure (not just
  // presence) is what's under test. The mocked schema's columns compile to
  // BOUND PARAMETERS rather than real identifiers (they're plain strings,
  // not Drizzle Column instances), which is exactly what lets us assert
  // precise param adjacency below.
  describe('the device_remove drain arm (#3986)', () => {
    function compileWhere() {
      const chain = selectChain([]);
      selectMock.mockReturnValueOnce(chain);
      return reapStaleDeviceCommands().then(() => {
        const whereArg = chain.where.mock.calls[0]?.[0];
        return new PgDialect().sqlToQuery(whereArg as never);
      });
    }

    it('does not reap a device_remove uninstall inside its deadline: the exemption arm is a 3-way AND (self_uninstall type + the device_remove reason + an unexpired deadline), joined to the offboarding arm by OR inside the same NOT(...)', async () => {
      const { sql: sqlText, params } = await compileWhere();

      // The arm itself, verbatim — proves it's a conjunction (a row must
      // satisfy type AND reason AND deadline together to be exempted), and
      // that it sits as an OR-alternative to the offboarding arm rather than
      // replacing/widening it.
      //
      // #5128: the param indices below shifted from $15-$18 to $25-$28 —
      // reapStaleDeviceCommands' WHERE now carries the two-clock OR block
      // (deliver_by vs. legacy created_at) ahead of this exemption, adding
      // params $4-$15 before it.
      expect(sqlText).toContain(
        "OR (\n        $25 = 'self_uninstall'\n        AND $26 @> ARRAY[$27]::text[]\n        AND $28 > now()\n      )",
      );

      // The reason bound to the containment check is the exported constant,
      // never a hardcoded literal re-typed in the reaper — and it sits
      // immediately between the uninstall_reasons column and the deadline
      // column, i.e. it can only be reached via this exact clause shape.
      const reasonIdx = params.indexOf(UNINSTALL_REASON_DEVICE_REMOVE);
      expect(reasonIdx).toBeGreaterThan(0);
      expect(params[reasonIdx - 1]).toBe('device_commands.uninstall_reasons');
      expect(params[reasonIdx + 1]).toBe('device_commands.device_remove_expires_at');
    });

    it('reaps it once device_remove_expires_at has passed: the deadline is compared with a strict `>` against Postgres\'s own now(), never `>=` and never a JS-computed timestamp bound as a param', async () => {
      const { sql: sqlText, params } = await compileWhere();

      // #5128: shifted from $18 — see the param-count note above.
      expect(sqlText).toContain('$28 > now()');
      expect(sqlText).not.toMatch(/>=\s*now\(\)/);

      // now() is evaluated by Postgres itself on every poll — nothing stands
      // in for "now" in the deadline arm itself, which would otherwise
      // freeze it at reaper-start time instead of re-evaluating it fresh on
      // every row, every poll.
      //
      // #5128: the bound Date params grew from 1 to 3 — the two-clock OR
      // block binds `nowDate` once (the deliver_by arm) and the legacy
      // `conservativeCutoff` SQL pre-filter cutoff twice (once per arm that
      // still uses createdAt: the deliver_by-null arm and the sent-status
      // arm). None of the three stand in for the device_remove deadline
      // arm's own `now()`, which stays a live Postgres call.
      const dateParams = params.filter((p) => p instanceof Date);
      expect(dateParams).toHaveLength(3);
    });

    // The regression guard: this is the test that must go RED if the reason
    // clause is ever relaxed (e.g. dropped so the arm keys on
    // self_uninstall + deadline alone, or widened to key on devices.status).
    // routes/admin/abuse.ts queues self_uninstall onto every device under a
    // suspended partner with NO status filter — including already-
    // decommissioned devices — and never sets uninstallReasons or
    // deviceRemoveExpiresAt. Such a row satisfies neither arm here, so it is
    // never excluded from the SELECT and keeps expiring at the normal
    // 30-minute self_uninstall timeout (MEDIUM_TIMEOUT_TYPES in
    // commandTimeouts.ts) — proven behaviorally below, once the structural
    // proof establishes the row survives the WHERE.
    //
    // "Satisfies neither arm" only holds because of the NULL guard pinned by
    // the test that follows this one. Both halves of the device-remove arm
    // evaluate to NULL (not false) for such a row, and an unguarded NULL
    // propagates out through NOT(...) and silently drops the row from the
    // candidate set instead. Nothing in THIS test can see that: the compiled
    // clause shape is identical either way.
    it('still reaps an abuse-queued self_uninstall on an already-decommissioned device at 30 minutes', async () => {
      const { sql: sqlText, params } = await compileWhere();

      // Structural: devices.status never appears anywhere in the compiled
      // predicate — decommissioned status can never itself satisfy either
      // exemption arm. (The offboarding arm keys on organizations/partners
      // status, not devices.status, and this arm doesn't touch devices at
      // all.)
      expect(sqlText).not.toContain('devices.status');
      expect(params).not.toContain('devices.status');

      // Structural: the ONLY appearance of the device_remove literal is
      // paired with uninstall_reasons — there is no second, looser route
      // (e.g. a bare `type = 'self_uninstall'` OR-branch) to the exemption.
      const reasonOccurrences = params.filter((p) => p === UNINSTALL_REASON_DEVICE_REMOVE).length;
      expect(reasonOccurrences).toBe(1);

      // Behavioral: an abuse-queued row that reaches the reaper's JS loop
      // (i.e. survived the WHERE, which the structural proof above
      // establishes for a row with no device_remove reason) on an
      // already-decommissioned device is reaped at the ordinary 30-minute
      // self_uninstall timeout, exactly like any other command.
      const staleCreatedAt = new Date(Date.now() - 31 * 60 * 1000);
      selectMock.mockReturnValueOnce(selectChain([
        {
          id: 'cmd-abuse',
          type: 'self_uninstall',
          status: 'pending',
          payload: null,
          createdAt: staleCreatedAt,
          executedAt: null,
          deliverBy: null,
        },
      ]));
      const returning = vi.fn().mockResolvedValueOnce([{ id: 'cmd-abuse' }]);
      updateMock.mockReturnValueOnce({
        set: vi.fn(() => ({ where: vi.fn(() => ({ returning })) })),
      });

      const reaped = await reapStaleDeviceCommands();

      expect(reaped).toBe(1);
      expect(returning).toHaveBeenCalledTimes(1);
    });

    // Cheap structural backstop for a defect only a live database can
    // actually demonstrate (deviceUninstallDrain.integration.test.ts's
    // incident guard). `NULL @> ARRAY['device_remove']` and `NULL > now()`
    // are both NULL, so for a reason-less row the exemption disjunction is
    // NULL and `NOT NULL` is NULL — which does NOT match, silently dropping
    // every abuse-queued self_uninstall out of the reaper's candidate set and
    // making it immortal. COALESCE(..., FALSE) is what keeps the NOT boolean.
    it('wraps the exemption disjunction in COALESCE(..., FALSE) so a NULL uninstall_reasons / deadline cannot void the whole NOT(...)', async () => {
      const { sql: sqlText } = await compileWhere();

      expect(sqlText).toContain('NOT COALESCE(');
      expect(sqlText).toContain('), FALSE)');
      expect(sqlText).not.toMatch(/NOT \(\n\s+\(\n\s+\$\d+ = 'self_uninstall'/);
    });
  });
});

describe('reapStaleBackupJobs', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60 * 1000);

  beforeEach(() => {
    vi.resetAllMocks();
    queueBackupStopCommandMock.mockResolvedValue({ command: {} });
  });

  // #11772: reaped jobs can change a destination's verdict; one nudge per cycle, not per job.
  it('nudges the backup destination health source once per cycle that reaped, never when nothing was reaped', async () => {
    const stalled = (id: string) => ({
      id, deviceId: `device-${id}`, lastProgressAt: minutesAgo(20), startedAt: minutesAgo(40), errorLog: null,
      deviceStatus: 'offline', deviceLastSeenAt: minutesAgo(20),
    });
    selectMock
      .mockReturnValueOnce(selectChain([stalled('a'), stalled('b')]))
      .mockReturnValueOnce(selectChain([]));
    const returning = vi.fn().mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([{ id: 'b' }]);
    updateMock.mockImplementation(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning })) })) }));

    expect(await reapStaleBackupJobs()).toBe(2);
    expect(nudgeConnectionHealth).toHaveBeenCalledTimes(1);
    expect(nudgeConnectionHealth).toHaveBeenCalledWith('backup_destination');

    vi.mocked(nudgeConnectionHealth).mockClear();
    selectMock.mockReturnValueOnce(selectChain([])).mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(0);
    expect(nudgeConnectionHealth).not.toHaveBeenCalled();
  });

  it('reaps a stalled running job (rule A) on an online device and queues a stop command', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-stall',
          deviceId: 'device-1',
          lastProgressAt: minutesAgo(20),
          startedAt: minutesAgo(40),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-stall' }]),
      })),
    }));
    updateMock.mockImplementation((table: unknown) => {
      if (table !== backupJobsTable) throw new Error(`Unexpected table update: ${String(table)}`);
      return { set: setMock };
    });

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: expect.stringMatching(/^\[stale-backup-reaper\] Backup stalled: no agent signal since \d{4}-\d\d-\d\dT[\d:.]+Z \(limit 15m\)$/),
      })
    );
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-1', { jobId: 'job-stall' });
  });

  it('reaps a running job whose device went offline (rule B) and does NOT queue a stop command', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-offline',
          deviceId: 'device-2',
          lastProgressAt: minutesAgo(12),
          startedAt: minutesAgo(30),
          errorLog: null,
          deviceStatus: 'offline',
          deviceLastSeenAt: minutesAgo(12),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-offline' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: '[stale-backup-reaper] Device went offline during backup',
      })
    );
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('reaps a legacy running job with no progress signal past the absolute cap (rule C)', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-legacy',
          deviceId: 'device-3',
          lastProgressAt: null,
          startedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          errorLog: 'previous warning',
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-legacy' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: 'previous warning\n[stale-backup-reaper] Backup timed out (no completion after 24h)',
      })
    );
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-3', { jobId: 'job-legacy' });
  });

  it('does not reap a healthy running job with recent progress', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-healthy',
          deviceId: 'device-4',
          lastProgressAt: minutesAgo(2),
          startedAt: minutesAgo(30),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('does not reap a recent legacy job (no progress, 2h old, device online)', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-recent-legacy',
          deviceId: 'device-5',
          lastProgressAt: null,
          startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('reaps a pending job stuck past the pending timeout', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-stuck',
          errorLog: null,
          createdAt: minutesAgo(90),
        },
      ]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-pending-stuck' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: '[stale-backup-reaper] Backup dispatch never completed',
      })
    );
  });

  describe('pending missed-schedule catch-ups (#11013)', () => {
    const MISSED = 'Missed: device was offline for the whole catch-up window';
    // createdAt and deviceLastSeenAt share ONE instant: the reason picker compares
    // them strictly, so two separate minutesAgo() calls can straddle a clock tick (#12091).
    const deferredRow = (catchUpUntil: Date, overrides: Record<string, unknown> = {}) => {
      const scheduledAt = minutesAgo(600);
      return {
        id: 'job-catch-up',
        deviceId: 'device-off',
        errorLog: null,
        createdAt: scheduledAt,
        catchUpUntil,
        deviceStatus: 'offline',
        deviceLastSeenAt: scheduledAt,
        ...overrides,
      };
    };
    const wireSet = (id = 'job-catch-up') => {
      const setMock = vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id }]) })),
      }));
      updateMock.mockImplementation(() => ({ set: setMock }));
      return setMock;
    };

    it('leaves a job alone before catch_up_until, however old it is', async () => {
      selectMock
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([deferredRow(new Date(Date.now() + 60_000))]));
      const setMock = wireSet();

      const reaped = await reapStaleBackupJobs();

      expect(reaped).toBe(0);
      expect(setMock).not.toHaveBeenCalled();
    });

    it('settles a lapsed one with the Missed reason, unmarked, and sends the device no stop', async () => {
      selectMock
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([deferredRow(new Date(Date.now() - 60_000))]));
      const setMock = wireSet();

      const reaped = await reapStaleBackupJobs();

      expect(reaped).toBe(1);
      expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', errorLog: MISSED }));
      // Nothing was ever sent: no stop, and no reaper marker for a late result.
      expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
    });

    it('does not call it Missed when the device was seen after the schedule', async () => {
      selectMock
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([deferredRow(new Date(Date.now() - 60_000), {
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(1),
          deviceBackupVersion: '0.200.0',
        })]));
      const setMock = wireSet();

      await reapStaleBackupJobs();

      expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed',
        errorLog: expect.stringMatching(/^Catch-up did not start:/),
      }));
      expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
    });

    it('measures a claimed catch-up from its dispatch, not from the schedule', async () => {
      selectMock
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([{
          id: 'job-claimed',
          deviceId: 'device-on',
          errorLog: null,
          createdAt: minutesAgo(600),
          startedAt: minutesAgo(1),
          catchUpUntil: null,
        }]));
      const setMock = wireSet('job-claimed');

      const reaped = await reapStaleBackupJobs();

      expect(reaped).toBe(0);
      expect(setMock).not.toHaveBeenCalled();
    });
  });

  it('does not reap a pending job under an hour old', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-fresh',
          errorLog: null,
          createdAt: minutesAgo(30),
        },
      ]));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('queues a stop command only for the online device among multiple reaped jobs', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-online',
          deviceId: 'device-online',
          lastProgressAt: minutesAgo(20),
          startedAt: minutesAgo(40),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
        {
          id: 'job-offline-2',
          deviceId: 'device-offline',
          lastProgressAt: minutesAgo(20),
          startedAt: minutesAgo(40),
          errorLog: null,
          deviceStatus: 'offline',
          deviceLastSeenAt: minutesAgo(20),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'reaped' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(2);
    expect(queueBackupStopCommandMock).toHaveBeenCalledTimes(1);
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-online', { jobId: 'job-online' });
  });

  it('does not double-count or queue a stop command when a concurrent completion wins (terminal-status guard)', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-race',
          deviceId: 'device-6',
          lastProgressAt: minutesAgo(20),
          startedAt: minutesAgo(40),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        // Simulates the job already having transitioned to a terminal status
        // (e.g. 'completed') between the select and this guarded update.
        returning: vi.fn().mockResolvedValue([]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(0);
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('reaps an unreapable zombie: running job with BOTH lastProgressAt and startedAt NULL, old createdAt (COALESCE createdAt fallback)', async () => {
    // Before the fix, progressRef = lastProgressAt ?? startedAt was NULL, the
    // `if (!progressRef) continue` skipped the row, and COALESCE(null, null) in
    // SQL never matched — a permanent zombie. createdAt (NOT NULL) now backstops
    // both, so the absolute-cap rule can reap it.
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-zombie',
          deviceId: 'device-z',
          lastProgressAt: null,
          startedAt: null,
          createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(0.1),
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-zombie' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: '[stale-backup-reaper] Backup timed out (no completion after 24h)',
      })
    );
  });

  it('reaps a running job on an "online" device that is actually silent (lastSeenAt stale > 5min) via the offline rule, without queueing a stop', async () => {
    // isDeviceOfflineForReap staleness arm: status 'online'/'updating' but no
    // heartbeat for >5min counts as offline, so a WS-silent-but-HTTP-"online"
    // device is reaped by the offline grace rule (12min > 10min) and gets NO
    // backup_stop (it can't receive it).
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-silent-online',
          deviceId: 'device-silent',
          lastProgressAt: minutesAgo(12),
          startedAt: minutesAgo(30),
          createdAt: minutesAgo(35),
          errorLog: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(6), // stale > 5min → offline-for-reap
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-silent-online' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorLog: '[stale-backup-reaper] Device went offline during backup',
      })
    );
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('does NOT reap a pending job that is still receiving progress pings (recent lastProgressAt), even past the pending timeout', async () => {
    // applyBackupStartedAck/applyBackupProgress bump lastProgressAt on a pending
    // job without promoting it to running. A pending job stuck 90min but with a
    // 2-min-old progress ping is alive and must be spared.
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-alive',
          errorLog: null,
          createdAt: minutesAgo(90),
          lastProgressAt: minutesAgo(2),
        },
      ]));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('reaps a pending job past the pending timeout whose lastProgressAt is also stale', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-dead',
          deviceId: 'device-queued',
          errorLog: null,
          createdAt: minutesAgo(90),
          lastProgressAt: minutesAgo(20), // > 15min stall window → not "alive"
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(1),
          deviceBackupVersion: '0.110.0',
        },
      ]));

    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: 'job-pending-dead' }]),
      })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));

    const reaped = await reapStaleBackupJobs();

    expect(reaped).toBe(1);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({ errorLog: '[stale-backup-reaper] Backup dispatch never completed' })
    );
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-queued', { jobId: 'job-pending-dead' });
  });

  // The queued admission ack can be lost on the agent WS after the helper has
  // already parked the ticket. last_progress_at stays NULL, but the helper
  // still holds the job and would run it after the row is failed. A
  // queue-capable helper must get the targeted stop regardless.
  it('cancels a reaped pending job on a queue-capable helper even when no admission ack was persisted', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-lost-ack',
          deviceId: 'device-queued',
          errorLog: null,
          createdAt: minutesAgo(90),
          lastProgressAt: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(1),
          deviceBackupVersion: '0.110.0',
        },
      ]));
    updateMock.mockImplementation(() => backupUpdateChain([{ id: 'job-pending-lost-ack' }]));

    expect(await reapStaleBackupJobs()).toBe(1);
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-queued', { jobId: 'job-pending-lost-ack' });
  });

  // A pre-queue helper ignores jobId and treats backup_stop as device-wide,
  // so a stop for a never-delivered pending row would kill whatever backup is
  // actually running on that device. Only a persisted ack (which proves the
  // helper speaks the queue protocol) may trigger a stop there.
  it('does NOT send backup_stop for a reaped pending job on an older helper with no persisted ack', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-legacy',
          deviceId: 'device-legacy',
          errorLog: null,
          createdAt: minutesAgo(90),
          lastProgressAt: null,
          deviceStatus: 'online',
          deviceLastSeenAt: minutesAgo(1),
          deviceBackupVersion: '0.109.0',
        },
      ]));
    updateMock.mockImplementation(() => backupUpdateChain([{ id: 'job-pending-legacy' }]));

    expect(await reapStaleBackupJobs()).toBe(1);
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('does NOT queue a backup_stop for a reaped pending job whose device is offline', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([
        {
          id: 'job-pending-offline',
          deviceId: 'device-offline',
          errorLog: null,
          createdAt: minutesAgo(90),
          lastProgressAt: minutesAgo(20),
          deviceStatus: 'offline',
          deviceLastSeenAt: minutesAgo(30),
          deviceBackupVersion: '0.110.0',
        },
      ]));
    updateMock.mockImplementation(() => backupUpdateChain([{ id: 'job-pending-offline' }]));

    expect(await reapStaleBackupJobs()).toBe(1);
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });
});

describe('reapStaleBackupJobs — boundary pins (frozen clock, N±1ms)', () => {
  const STALL_MS = 15 * 60 * 1000;
  const OFFLINE_GRACE_MS = 10 * 60 * 1000;
  const ABSOLUTE_MS = 24 * 60 * 60 * 1000;
  const PENDING_MS = 60 * 60 * 1000;
  const T = new Date('2026-07-17T00:00:00.000Z').getTime();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(T);
    queueBackupStopCommandMock.mockResolvedValue({ command: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function runningRow(over: boolean, field: 'lastProgressAt' | 'startedAt', thresholdMs: number, extra: Record<string, unknown> = {}) {
    const ageMs = over ? thresholdMs + 1 : thresholdMs - 1;
    return {
      id: 'job-b',
      deviceId: 'device-b',
      lastProgressAt: null as Date | null,
      startedAt: null as Date | null,
      createdAt: new Date(T - ABSOLUTE_MS - 1),
      errorLog: null,
      deviceStatus: 'online',
      deviceLastSeenAt: new Date(T - 1000),
      [field]: new Date(T - ageMs),
      ...extra,
    };
  }

  function expectReaped(reaped: number, count: number) {
    expect(reaped).toBe(count);
  }

  function setUpUpdateReturning() {
    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-b' }]) })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));
  }

  it('stall rule: lastProgressAt STALL+1ms is reaped, STALL-1ms is not', async () => {
    setUpUpdateReturning();
    selectMock.mockReturnValueOnce(selectChain([runningRow(true, 'lastProgressAt', STALL_MS)])).mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 1);

    vi.resetAllMocks();
    vi.setSystemTime(T);
    selectMock.mockReturnValueOnce(selectChain([runningRow(false, 'lastProgressAt', STALL_MS)])).mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 0);
  });

  it('offline-grace rule: offline device progressRef OFFLINE_GRACE+1ms is reaped, -1ms is not', async () => {
    setUpUpdateReturning();
    selectMock
      .mockReturnValueOnce(selectChain([runningRow(true, 'lastProgressAt', OFFLINE_GRACE_MS, { deviceStatus: 'offline' })]))
      .mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 1);

    vi.resetAllMocks();
    vi.setSystemTime(T);
    selectMock
      .mockReturnValueOnce(selectChain([runningRow(false, 'lastProgressAt', OFFLINE_GRACE_MS, { deviceStatus: 'offline' })]))
      .mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 0);
  });

  it('absolute-cap rule: no progress, startedAt ABSOLUTE+1ms is reaped, -1ms is not', async () => {
    setUpUpdateReturning();
    selectMock
      .mockReturnValueOnce(selectChain([runningRow(true, 'startedAt', ABSOLUTE_MS, { createdAt: new Date(T - ABSOLUTE_MS - 5000) })]))
      .mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 1);

    vi.resetAllMocks();
    vi.setSystemTime(T);
    selectMock
      .mockReturnValueOnce(selectChain([runningRow(false, 'startedAt', ABSOLUTE_MS, { createdAt: new Date(T - ABSOLUTE_MS + 100) })]))
      .mockReturnValueOnce(selectChain([]));
    expectReaped(await reapStaleBackupJobs(), 0);
  });

  it('pending rule: createdAt PENDING+1ms is reaped, PENDING-1ms is not', async () => {
    setUpUpdateReturning();
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ id: 'job-b', errorLog: null, createdAt: new Date(T - (PENDING_MS + 1)), lastProgressAt: null }]));
    expectReaped(await reapStaleBackupJobs(), 1);

    vi.resetAllMocks();
    vi.setSystemTime(T);
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ id: 'job-b', errorLog: null, createdAt: new Date(T - (PENDING_MS - 1)), lastProgressAt: null }]));
    expectReaped(await reapStaleBackupJobs(), 0);
  });
});

describe('reapStaleBackupJobs — liveness vs progress (#2798)', () => {
  const T = new Date('2026-07-17T00:00:00.000Z').getTime();
  const MIN = 60 * 1000;
  const GiB = 1024 * 1024 * 1024;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(T);
    queueBackupStopCommandMock.mockResolvedValue({ command: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function liveRow(progressAgeMs: number, extra: Record<string, unknown> = {}) {
    return {
      id: 'job-live',
      deviceId: 'device-live',
      lastKeepaliveAt: new Date(T - 30 * 1000),
      lastProgressAt: new Date(T - progressAgeMs),
      totalSize: null as number | null,
      transferredSize: null as number | null,
      startedAt: new Date(T - progressAgeMs - 10 * MIN),
      createdAt: new Date(T - progressAgeMs - 11 * MIN),
      errorLog: null,
      deviceStatus: 'online',
      deviceLastSeenAt: new Date(T - 1000),
      ...extra,
    };
  }

  function captureSet() {
    const setMock = vi.fn(() => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-live' }]) })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));
    return setMock;
  }

  it.each(['off', 'on'])('preserves ordinary backup reaping without seed capability (%s)', async (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    try {
      const set = captureSet();
      const startedAt = new Date(T - 13 * 60 * MIN);
      selectMock.mockReturnValueOnce(selectChain([
        liveRow(20 * MIN, { id: 'healthy', startedAt }),
        liveRow(121 * MIN, { id: 'stuck', startedAt }),
      ])).mockReturnValueOnce(selectChain([]));
      expect(await reapStaleBackupJobs()).toBe(1);
      expect(set).toHaveBeenCalledWith({
        status: 'failed', completedAt: new Date(T), updatedAt: new Date(T),
        seedResult: expect.anything(),
        errorLog: '[stale-backup-reaper] Backup stalled: no data transferred or verified for 2h 1m while the agent was still responding (limit 2h)',
      });
      expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-live', { jobId: 'stuck' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { name: 'with only directories', elapsed: 12 * 60 * MIN,
      extra: { seedResult: { seedFilesInventoried: 0, seedEntriesInventoried: 400 } }, expected: 1 },
    { name: 'at 12h despite fresh progress', elapsed: 12 * 60 * MIN, extra: {}, expected: 1 },
    { name: 'before the bound', elapsed: 12 * 60 * MIN - 1, extra: {}, expected: 0 },
    { name: 'after verification work', elapsed: 13 * 60 * MIN, extra: { verifiedFiles: 1 }, expected: 0 },
    { name: 'after scanning started', elapsed: 13 * 60 * MIN,
      extra: { seedResult: { seedFilesInventoried: 400, jobPhase: 'scanning', phaseFiles: 123 } }, expected: 0 },
    { name: 'after transfer', elapsed: 13 * 60 * MIN, extra: { transferredSize: 1 }, expected: 0 },
    { name: 'with no inventory yet', elapsed: 13 * 60 * MIN, extra: { seedResult: {} }, expected: 0 },
  ])('seed inventory timeout $name', async ({ elapsed, extra, expected }) => {
    const set = captureSet();
    const running = selectChain([liveRow(MIN, {
      seedOrdinal: 1, seedResult: { seedFilesInventoried: 400 },
      startedAt: new Date(T - elapsed), createdAt: new Date(T - elapsed - MIN), ...extra,
    })]);
    selectMock.mockReturnValueOnce(running).mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(expected);
    if (expected === 1) {
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed', errorLog: '[stale-backup-reaper] seed_inventory_timeout',
      }));
      expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-live', { jobId: 'job-live' });
      // The SQL candidate filter must let through inventory-only jobs even
      // when their last_progress_at was updated moments ago.
      const filter = new PgDialect().sqlToQuery(running.where.mock.calls[0][0]);
      expect(filter.sql).toContain('seedEntriesInventoried');
      expect(filter.sql).toContain('seedFilesInventoried');
      expect(filter.params).toContain('backup_jobs.seed_ordinal');
      expect(filter.params).toContain(new Date(T - elapsed).toISOString());
    } else {
      expect(set).not.toHaveBeenCalled();
    }
  });

  it('does NOT reap a live agent whose counters have not moved for 20 minutes (one large file still uploading)', async () => {
    // Before #2798 last_progress_at was liveness, so 20 minutes without a bump
    // meant a dead agent. Now it means only "no file finished in 20 minutes",
    // which is normal while one large file uploads (no in-file progress, #5417).
    selectMock.mockReturnValueOnce(selectChain([liveRow(20 * MIN)])).mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('reaps a live-but-wedged agent once no bytes or files moved for longer than the window, and stops it', async () => {
    const setMock = captureSet();
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(BACKUP_NO_TRANSFER_MIN_WINDOW_MS + 1)]))
      .mockReturnValueOnce(selectChain([]));

    expect(await reapStaleBackupJobs()).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorLog: '[stale-backup-reaper] Backup stalled: no data transferred or verified for 2h while the agent was still responding (limit 2h)',
    }));
    // The agent is alive, so it must be told to stop the wedged upload.
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-live', { jobId: 'job-live' });
  });

  it('no-transfer window boundary: MIN_WINDOW-1ms is spared', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(BACKUP_NO_TRANSFER_MIN_WINDOW_MS - 1)]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(0);
  });

  it('no-transfer rule measures from startedAt when no transfer ever happened (pre-upload phases)', async () => {
    captureSet();
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(0, { lastProgressAt: null, startedAt: new Date(T - BACKUP_NO_TRANSFER_MIN_WINDOW_MS - 1) })]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(1);
  });

  it('uses remaining logical work for the stall window when files are reused', async () => {
    captureSet();
    selectMock.mockReturnValueOnce(selectChain([liveRow(5 * 60 * MIN, {
      totalSize: 100 * GiB, transferredSize: 18, seedResult: { bytesProcessed: 99 * GiB },
    })])).mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(1);
  });

  it('spares a live job with enough bytes left that one file could still be in flight', async () => {
    // 90 GiB left at the 512 KiB/s floor rate is > 24h → window is the 24h cap.
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(5 * 60 * MIN, { totalSize: 100 * GiB, transferredSize: 10 * GiB })]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(0);
  });

  // #11014: a resume pass reports verified counters while transferred_size
  // stays 0; applyBackupProgress turns their movement into last_progress_at
  // (real-PG proof in staleBackupReaper.integration.test.ts). Here: the rule
  // keys on that clock, not on transferred bytes, in both directions.
  it.each([
    { name: 'verified counters moved a minute ago: spared at 30h', progressAgeMs: 60 * 1000, want: 0 },
    { name: 'verified counters frozen for 25h: reaped', progressAgeMs: 25 * 60 * MIN, want: 1 },
  ])('resume pass with 0 bytes transferred — $name', async ({ progressAgeMs, want }) => {
    captureSet();
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(progressAgeMs, {
        totalSize: 2400 * GiB, transferredSize: 0,
        startedAt: new Date(T - 30 * 60 * MIN), createdAt: new Date(T - 31 * 60 * MIN),
      })]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(want);
  });

  it('a silent agent (keepalive stale) is still reaped on the 15-minute liveness rule', async () => {
    const setMock = captureSet();
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(20 * MIN, { lastKeepaliveAt: new Date(T - 16 * MIN) })]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      errorLog: '[stale-backup-reaper] Backup stalled: no agent signal since 2026-07-16T23:44:00.000Z (limit 15m)',
    }));
  });

  it('a fresh keepalive keeps an online job off the 24h legacy absolute rule', async () => {
    // Liveness present means rule C (never signalled) must not apply.
    selectMock
      .mockReturnValueOnce(selectChain([liveRow(0, {
        lastProgressAt: null, totalSize: 1000 * GiB, transferredSize: 0,
        startedAt: new Date(T - 23 * 60 * MIN), createdAt: new Date(T - 25 * 60 * MIN),
      })]))
      .mockReturnValueOnce(selectChain([]));
    expect(await reapStaleBackupJobs()).toBe(0);
  });

  it('spares a pending job kept alive by a fresh keepalive even when lastProgressAt is NULL', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{
        id: 'job-q', deviceId: 'device-q', errorLog: null, createdAt: new Date(T - 2 * 60 * MIN),
        lastProgressAt: null, lastKeepaliveAt: new Date(T - MIN),
        deviceStatus: 'online', deviceLastSeenAt: new Date(T - 1000), deviceBackupVersion: '0.110.0',
      }]));
    expect(await reapStaleBackupJobs()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('reapStaleBackupJobs — server-side outage (#11766)', () => {
  const MIN = 60 * 1000;
  const STALL_MS = 15 * MIN;
  // Outage start (last keepalive the server could record) and recovery.
  const OUTAGE_START = new Date('2026-11-11T09:44:00.000Z').getTime();
  const RECOVERY = OUTAGE_START + 344 * MIN;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    queueBackupStopCommandMock.mockResolvedValue({ command: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A running job whose backup signal the server last recorded at
   * `keepaliveMs`. Unless `extra` says otherwise, cycleAt makes the device's
   * own heartbeat one second old: the device is heard, only the job is silent.
   */
  function runningJob(keepaliveMs: number, extra: Record<string, unknown> = {}) {
    return {
      id: 'job-o',
      deviceId: 'device-o',
      lastKeepaliveAt: new Date(keepaliveMs),
      lastProgressAt: new Date(keepaliveMs),
      totalSize: null as number | null,
      transferredSize: null as number | null,
      startedAt: new Date(OUTAGE_START - 30 * MIN),
      createdAt: new Date(OUTAGE_START - 31 * MIN),
      errorLog: null,
      deviceStatus: 'online',
      ...extra,
    };
  }

  function writable() {
    executeMock.mockResolvedValue([{ read_only: false }]);
  }

  function captureSet(id = 'job-o') {
    const setMock = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id }]) })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));
    return setMock;
  }

  async function cycleAt(ms: number, running: unknown[], pending: unknown[] = []): Promise<number> {
    vi.setSystemTime(ms);
    const heard = running.map((row) => ({ deviceLastSeenAt: new Date(ms - 1000), ...(row as object) }));
    selectMock.mockReturnValueOnce(selectChain(heard)).mockReturnValueOnce(selectChain(pending));
    return reapStaleBackupJobs();
  }

  it('a read-only database closes the window and the cycle attempts no reap', async () => {
    vi.setSystemTime(OUTAGE_START + 20 * MIN);
    executeMock.mockResolvedValue([{ read_only: true }]);

    expect(await reapStaleBackupJobs()).toBe(0);
    expect(selectMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(signalRecordingWindowStart()).toBeNull();
  });

  it('outage longer than the stall window, agent still running: not reaped after recovery', async () => {
    const setMock = captureSet();
    // During the outage the database refuses writes.
    vi.setSystemTime(OUTAGE_START + 60 * MIN);
    executeMock.mockResolvedValue([{ read_only: true }]);
    await reapStaleBackupJobs();

    // First cycles after recovery: the job's keepalive is 344 minutes old only
    // because the server could not write it. It must not be failed.
    writable();
    expect(await cycleAt(RECOVERY, [runningJob(OUTAGE_START)])).toBe(0);
    expect(await cycleAt(RECOVERY + 10 * MIN, [runningJob(OUTAGE_START)])).toBe(0);
    // The agent's keepalive lands once the server can record it again.
    expect(await cycleAt(RECOVERY + 16 * MIN, [runningJob(RECOVERY + 15 * MIN)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
  });

  /** A DrizzleQueryError-shaped error whose cause carries the SQLSTATE. */
  function dbError(message: string, code: string): Error {
    return Object.assign(new Error(`Failed query: ${message}`), { cause: Object.assign(new Error(message), { code }) });
  }

  it('a reap pass that throws a database error (writes failing) closes the window too', async () => {
    writable();
    vi.setSystemTime(OUTAGE_START + 20 * MIN);
    selectMock.mockReturnValueOnce(selectChain([runningJob(OUTAGE_START)]));
    updateMock.mockImplementation(() => {
      throw dbError('cannot execute UPDATE in a read-only transaction', '25006');
    });
    await expect(reapStaleBackupJobs()).rejects.toThrow('read-only');
    expect(signalRecordingWindowStart()).toBeNull();

    const setMock = captureSet();
    expect(await cycleAt(RECOVERY, [runningJob(OUTAGE_START)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('a reap pass that throws a non-database error leaves the window open (a bug must not hold every reap)', async () => {
    writable();
    vi.setSystemTime(OUTAGE_START + 20 * MIN);
    selectMock.mockReturnValueOnce(selectChain([runningJob(OUTAGE_START)]));
    updateMock.mockImplementation(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'id')");
    });
    await expect(reapStaleBackupJobs()).rejects.toThrow(TypeError);
    expect(signalRecordingWindowStart()).toBe(0);
  });

  it('a probe that cannot reach the database closes the window and rethrows', async () => {
    vi.setSystemTime(OUTAGE_START + 20 * MIN);
    executeMock.mockRejectedValue(Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' }));

    await expect(reapStaleBackupJobs()).rejects.toThrow('CONNECTION_CLOSED');
    expect(signalRecordingWindowStart()).toBeNull();
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('an unreadable probe result fails open (reaps as before) and is reported once', async () => {
    const { captureException } = await import('../services/sentry');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      executeMock.mockResolvedValue([]);
      const setMock = captureSet();
      const now = OUTAGE_START + 20 * MIN;

      expect(await cycleAt(now, [runningJob(OUTAGE_START)])).toBe(1);
      expect(setMock).toHaveBeenCalledTimes(1);
      expect(await cycleAt(now + MIN, [])).toBe(0);

      const probeErrors = errorSpy.mock.calls.filter(([m]) => String(m).includes('Read-only probe returned an unexpected result'));
      expect(probeErrors).toHaveLength(1);
      expect(captureException).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a read-only database is reported once per episode, including when the process starts read-only', async () => {
    resetSignalRecordingWindowForTests(null);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      executeMock.mockResolvedValue([{ read_only: true }]);
      vi.setSystemTime(OUTAGE_START);
      await reapStaleBackupJobs();
      vi.setSystemTime(OUTAGE_START + 2 * MIN);
      await reapStaleBackupJobs();
      const readOnlyWarnings = () => warnSpy.mock.calls.filter(([m]) => String(m).includes('Database is read-only')).length;
      expect(readOnlyWarnings()).toBe(1);

      // Writable again, then read-only again: a new episode.
      writable();
      await cycleAt(RECOVERY, []);
      executeMock.mockResolvedValue([{ read_only: true }]);
      await reapStaleBackupJobs();
      expect(readOnlyWarnings()).toBe(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('an online device whose heartbeat was also unrecordable is not reaped as offline until its grace runs inside the window', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet();
    // Status still `online` (nothing could write `offline`), last_seen_at as
    // old as the job's keepalive: isDeviceOfflineForReap says offline.
    const unheard = () => runningJob(OUTAGE_START, { deviceLastSeenAt: new Date(OUTAGE_START) });

    expect(await cycleAt(RECOVERY, [unheard()])).toBe(0);
    expect(await cycleAt(RECOVERY + 10 * MIN - 1, [unheard()])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
    expect(await cycleAt(RECOVERY + 10 * MIN + 1, [unheard()])).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      errorLog: '[stale-backup-reaper] Device went offline during backup',
    }));
  });

  it('a genuinely dead job is reaped once a full stall window of recording has passed, with a truthful reason', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet();

    expect(await cycleAt(RECOVERY, [runningJob(OUTAGE_START)])).toBe(0);
    expect(await cycleAt(RECOVERY + STALL_MS - 1, [runningJob(OUTAGE_START)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();

    expect(await cycleAt(RECOVERY + STALL_MS + 1, [runningJob(OUTAGE_START)])).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorLog:
        '[stale-backup-reaper] Backup stalled: no agent signal since 2026-11-11T09:44:00.000Z, ' +
        'and none in the 15m since the server could record signals again (limit 15m)',
    }));
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-o', { jobId: 'job-o' });
  });

  it('a dead job with no outage is reaped on the normal clock and names the missing signal', async () => {
    writable();
    const setMock = captureSet();
    const now = OUTAGE_START + 20 * MIN;

    expect(await cycleAt(now, [runningJob(OUTAGE_START, { deviceLastSeenAt: new Date(now - 1000) })])).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      errorLog: '[stale-backup-reaper] Backup stalled: no agent signal since 2026-11-11T09:44:00.000Z (limit 15m)',
    }));
  });

  it('API restart: a fresh process opens its window at its first cycle and discounts earlier silence', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet();
    const boot = OUTAGE_START + 25 * MIN;

    // Silent for 25 minutes, but the process has only just started.
    expect(await cycleAt(boot, [runningJob(OUTAGE_START)])).toBe(0);
    expect(signalRecordingWindowStart()).toBe(boot);
    // The agent reconnects and its keepalive lands.
    expect(await cycleAt(boot + 16 * MIN, [runningJob(boot + 2 * MIN)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('the offline-device rule counts only recordable time too', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet();
    const offline = { deviceStatus: 'offline' };

    expect(await cycleAt(RECOVERY, [runningJob(OUTAGE_START, offline)])).toBe(0);
    expect(await cycleAt(RECOVERY + 10 * MIN - 1, [runningJob(OUTAGE_START, offline)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
    expect(await cycleAt(RECOVERY + 10 * MIN + 1, [runningJob(OUTAGE_START, offline)])).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      errorLog: '[stale-backup-reaper] Device went offline during backup',
    }));
  });

  it('the no-transfer rule counts only recordable time: a live agent gets its full window after recovery', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet();
    // Keepalive fresh after recovery; last recorded byte advance before the outage.
    const live = (now: number) => runningJob(now - 30 * 1000, { lastProgressAt: new Date(OUTAGE_START) });
    const MIN_WINDOW = BACKUP_NO_TRANSFER_MIN_WINDOW_MS;

    expect(await cycleAt(RECOVERY, [live(RECOVERY)])).toBe(0);
    expect(await cycleAt(RECOVERY + 20 * MIN, [live(RECOVERY + 20 * MIN)])).toBe(0);
    expect(await cycleAt(RECOVERY + MIN_WINDOW - 1, [live(RECOVERY + MIN_WINDOW - 1)])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
    expect(await cycleAt(RECOVERY + MIN_WINDOW + 1, [live(RECOVERY + MIN_WINDOW + 1)])).toBe(1);
    const errorLog = String(setMock.mock.calls[0]?.[0]?.errorLog);
    expect(errorLog).toContain('no data transferred or verified for 7h 44m');
    expect(errorLog).toContain('2h since the server could record signals again');
  });

  it('a pending job is not failed as "dispatch never completed" until a stall window of recording has passed', async () => {
    resetSignalRecordingWindowForTests(null);
    writable();
    const setMock = captureSet('job-p');
    const pending = {
      id: 'job-p',
      deviceId: 'device-p',
      errorLog: null,
      createdAt: new Date(OUTAGE_START - 10 * MIN),
      lastProgressAt: null,
      lastKeepaliveAt: null,
      startedAt: null,
      catchUpUntil: null,
      deviceStatus: 'online',
      deviceLastSeenAt: new Date(RECOVERY - 1000),
      deviceBackupVersion: null,
    };

    expect(await cycleAt(RECOVERY, [], [pending])).toBe(0);
    expect(await cycleAt(RECOVERY + STALL_MS - 1, [], [pending])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
    expect(await cycleAt(RECOVERY + STALL_MS + 1, [], [pending])).toBe(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      errorLog: '[stale-backup-reaper] Backup dispatch never completed',
    }));

    // Same with an acknowledgement recorded before the outage: the stale
    // keepalive does not shorten the window either.
    resetSignalRecordingWindowForTests(null);
    setMock.mockClear();
    const acked = { ...pending, lastKeepaliveAt: new Date(OUTAGE_START) };
    expect(await cycleAt(RECOVERY, [], [acked])).toBe(0);
    expect(await cycleAt(RECOVERY + STALL_MS - 1, [], [acked])).toBe(0);
    expect(setMock).not.toHaveBeenCalled();
    expect(await cycleAt(RECOVERY + STALL_MS + 1, [], [acked])).toBe(1);
  });
});

// #11766 review: when the database is unreachable, the system-context wrapper
// (pool slot, BEGIN, RLS setup queries) throws BEFORE reapStaleBackupJobs runs,
// so the reaper's own catch never sees the error. The cycle must close the
// window itself, or the first cycle after a long outage fails every running job.
describe('runStaleCommandReaperCycle — database unreachable before the backup pass (#11766)', () => {
  const MIN = 60 * 1000;
  const OUTAGE_START = new Date('2026-11-11T09:44:00.000Z').getTime();
  const RECOVERY = OUTAGE_START + 40 * MIN;

  const connectionRefused = () =>
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const expiry = { contextLabel: 'withSystemDbAccessContext(scope=system)', elapsedMs: 10_000, timeoutMs: 10_000 };
  const UNAVAILABLE: Array<[string, () => Error]> = [
    ['a refused connection', connectionRefused],
    ['a pool-acquire abort', () => new DbPoolAcquireAbortedError(expiry.contextLabel)],
    ['a pool-acquire timeout', () => new DbPoolAcquireTimeoutError(expiry)],
    ['a setup-query (prologue) timeout', () => new DbAccessContextPrologueTimeoutError(expiry)],
    ['a setup-query (prologue) abort', () => new DbAccessContextPrologueAbortedError(expiry.contextLabel)],
    ['a wrapped pool-acquire timeout', () => new Error('outer', { cause: new DbPoolAcquireTimeoutError(expiry) })],
  ];

  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    executeMock.mockResolvedValue([{ read_only: false }]);
    queueBackupStopCommandMock.mockResolvedValue({ command: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Every non-backup domain is a no-op here; only the backup pass matters. */
  function systemContext(backup: (fn: () => Promise<number>) => Promise<number>) {
    withSystemMock.mockImplementation((fn: () => Promise<number>) =>
      fn === reapStaleBackupJobs ? backup(fn) : Promise.resolve(0));
  }
  const healthy = () => systemContext((fn) => fn());
  const unreachable = (makeError: () => Error) => systemContext(() => Promise.reject(makeError()));

  function runningJob(keepaliveMs: number, nowMs: number) {
    return {
      id: 'job-u',
      deviceId: 'device-u',
      lastKeepaliveAt: new Date(keepaliveMs),
      lastProgressAt: new Date(keepaliveMs),
      totalSize: null,
      transferredSize: null,
      startedAt: new Date(OUTAGE_START - 30 * MIN),
      createdAt: new Date(OUTAGE_START - 31 * MIN),
      errorLog: null,
      deviceStatus: 'online',
      deviceLastSeenAt: new Date(nowMs - 1000),
    };
  }

  function captureSet() {
    const setMock = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-u' }]) })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));
    return setMock;
  }

  async function healthyCycleAt(nowMs: number, running: unknown[]) {
    vi.setSystemTime(nowMs);
    healthy();
    selectMock.mockReturnValueOnce(selectChain(running)).mockReturnValueOnce(selectChain([]));
    return runStaleCommandReaperCycle();
  }

  async function unreachableCycleAt(nowMs: number, makeError: () => Error) {
    vi.setSystemTime(nowMs);
    unreachable(makeError);
    return runStaleCommandReaperCycle();
  }

  it.each(UNAVAILABLE)('%s from the system-context wrapper closes the window, and the next healthy cycle spares a job silent since before the outage', async (_label, makeError) => {
    // Recording since the epoch: without the fix nothing would discount the outage.
    resetSignalRecordingWindowForTests(0);
    const setMock = captureSet();

    const during = await unreachableCycleAt(OUTAGE_START + 20 * MIN, makeError);
    expect(during.backupJobs).toBe(-1);
    expect(signalRecordingWindowStart()).toBeNull();

    // First cycle after recovery: the keepalive is 40 minutes old only because
    // nothing could be written. Rule A must not fire.
    const after = await healthyCycleAt(RECOVERY, [runningJob(OUTAGE_START, RECOVERY)]);
    expect(after.backupJobs).toBe(0);
    expect(signalRecordingWindowStart()).toBe(RECOVERY);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('agent signals that the API refused while this process could read the database are not silence, for both rules (#15963)', async () => {
    const setMock = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-u' }]) })),
    }));
    updateMock.mockImplementation(() => ({ set: setMock }));
    healthy();
    resetSignalRecordingWindowForTests(0);
    const lastRefusal = OUTAGE_START + 20 * MIN;
    readRefusalMock.mockResolvedValue(lastRefusal);
    const offline = { deviceStatus: 'offline', deviceLastSeenAt: new Date(OUTAGE_START) };
    const cycle = async (ms: number, extra: Record<string, unknown> = {}) => {
      vi.setSystemTime(ms);
      selectMock.mockReturnValueOnce(selectChain([{ ...runningJob(OUTAGE_START, ms), ...extra }])).mockReturnValueOnce(selectChain([]));
      return (await runStaleCommandReaperCycle()).backupJobs;
    };
    // 21 minutes without a signal, but the server turned the last one away a minute ago.
    expect(await cycle(lastRefusal + MIN)).toBe(0);
    expect(await cycle(lastRefusal + MIN, offline)).toBe(0);
    expect(signalRecordingWindowStart()).toBe(lastRefusal);
    // The same refusal is counted once, and each rule still gets its full limit after it.
    expect(await cycle(lastRefusal + 9 * MIN, offline)).toBe(0);
    expect(await cycle(lastRefusal + 14 * MIN)).toBe(0);
    expect(await cycle(lastRefusal + 11 * MIN, offline)).toBe(1);
    expect(await cycle(lastRefusal + 16 * MIN)).toBe(1);
  });

  it('a refusal before this process started does not widen its first window', async () => {
    healthy();
    resetSignalRecordingWindowForTests(null);
    readRefusalMock.mockResolvedValue(OUTAGE_START);
    vi.setSystemTime(RECOVERY);
    selectMock.mockReturnValue(selectChain([]));
    await runStaleCommandReaperCycle();
    expect(signalRecordingWindowStart()).toBe(RECOVERY);
  });

  it('a non-database error from the wrapper leaves the window open (a bug must not hold every reap)', async () => {
    resetSignalRecordingWindowForTests(0);
    await unreachableCycleAt(OUTAGE_START + 20 * MIN, () => new TypeError('not a database error'));
    expect(signalRecordingWindowStart()).toBe(0);
  });

  it('an error that fails a different domain does not touch the window', async () => {
    resetSignalRecordingWindowForTests(0);
    vi.setSystemTime(OUTAGE_START + 20 * MIN);
    withSystemMock.mockImplementation((fn: () => Promise<number>) =>
      fn === reapStaleBackupJobs ? Promise.resolve(0) : Promise.reject(connectionRefused()));
    await runStaleCommandReaperCycle();
    expect(signalRecordingWindowStart()).toBe(0);
  });

  describe('repeated resets are not silent', () => {
    const resetWarnings = () =>
      warnSpy.mock.calls.filter(([m]: unknown[]) => String(m).includes('signal-recording window has been reset'));

    it('warns once per 5 resets in a row, with the count and cause, and starts over once the window survives a cycle', async () => {
      resetSignalRecordingWindowForTests(0);
      const poolTimeout = () => new DbPoolAcquireTimeoutError(expiry);
      let now = OUTAGE_START;
      const tick = () => (now += 2 * MIN);

      for (let i = 1; i <= 4; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(0);

      await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(1);
      expect(String(resetWarnings()[0]![0])).toContain('reset 5 times in a row');
      expect(String(resetWarnings()[0]![0])).toContain('DbPoolAcquireTimeoutError');

      for (let i = 6; i <= 9; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(1);
      await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(2);
      expect(String(resetWarnings()[1]![0])).toContain('reset 10 times in a row');

      // Healthy cycles that keep the window open for longer than the stall
      // limit (15 min) end the run of resets: the window opens on the first
      // and is 16 minutes old on the ninth.
      for (let i = 1; i <= 9; i++) await healthyCycleAt(tick(), []);
      for (let i = 1; i <= 4; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(2);
      await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(3);
      expect(String(resetWarnings()[2]![0])).toContain('reset 5 times in a row');
    });

    // A window shorter than the stall limit can never fail a job for silence,
    // so a failure every 6 to 16 minutes is the same outage of rule A as a
    // failure every cycle, and must warn the same way.
    it('a failure every 8 minutes still warns: a window that never outlives the stall limit does not end the run', async () => {
      resetSignalRecordingWindowForTests(0);
      const poolTimeout = () => new DbPoolAcquireTimeoutError(expiry);
      let now = OUTAGE_START;
      const tick = () => (now += 2 * MIN);

      for (let i = 1; i <= 5; i++) {
        await unreachableCycleAt(tick(), poolTimeout);
        for (let h = 1; h <= 3; h++) await healthyCycleAt(tick(), []);
      }
      expect(resetWarnings()).toHaveLength(1);
      expect(String(resetWarnings()[0]![0])).toContain('reset 5 times in a row');
    });

    it('reports the repeated reset to Sentry too, at most once an hour', async () => {
      const { captureMessage } = await import('../services/sentry');
      const captureMessageMock = vi.mocked(captureMessage);
      resetSignalRecordingWindowForTests(0);
      const poolTimeout = () => new DbPoolAcquireTimeoutError(expiry);
      let now = OUTAGE_START;
      const tick = () => (now += 2 * MIN);

      for (let i = 1; i <= 5; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(captureMessageMock).toHaveBeenCalledTimes(1);
      expect(captureMessageMock).toHaveBeenCalledWith(
        expect.stringContaining('signal-recording window has been reset'),
        expect.objectContaining({ eventCode: 'backup_signal_window_reset_repeatedly', level: 'warning' }),
      );

      // The next console warning (10 in a row) is inside the hour: no event.
      for (let i = 6; i <= 10; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(2);
      expect(captureMessageMock).toHaveBeenCalledTimes(1);

      // An hour after the first event, the next warning reports again.
      now = OUTAGE_START + 70 * MIN;
      for (let i = 11; i <= 15; i++) await unreachableCycleAt(tick(), poolTimeout);
      expect(resetWarnings()).toHaveLength(3);
      expect(captureMessageMock).toHaveBeenCalledTimes(2);
    });

    it('a timeout on every other cycle still counts: a window that never survives a cycle is not "healthy"', async () => {
      resetSignalRecordingWindowForTests(0);
      const poolTimeout = () => new DbPoolAcquireTimeoutError(expiry);
      let now = OUTAGE_START;
      const tick = () => (now += 2 * MIN);

      for (let i = 1; i <= 5; i++) {
        await unreachableCycleAt(tick(), poolTimeout);
        await healthyCycleAt(tick(), []);
      }
      expect(resetWarnings()).toHaveLength(1);
      expect(String(resetWarnings()[0]![0])).toContain('reset 5 times in a row');
    });

    it('a reset raised inside the backup pass and seen again by the cycle counts once', async () => {
      resetSignalRecordingWindowForTests(0);
      let now = OUTAGE_START;
      for (let i = 1; i <= 5; i++) {
        vi.setSystemTime((now += 2 * MIN));
        // The probe itself fails: reapStaleBackupJobs notes it, rethrows, and
        // the same error object reaches the cycle's catch.
        executeMock.mockRejectedValueOnce(connectionRefused());
        healthy();
        await runStaleCommandReaperCycle();
        expect(resetWarnings()).toHaveLength(i === 5 ? 1 : 0);
      }
      expect(String(resetWarnings()[0]![0])).toContain('reset 5 times in a row');
      expect(errorSpy).toHaveBeenCalled();
    });
  });
});

describe('backupNoTransferWindowMs', () => {
  const MiB = 1024 * 1024;
  it.each([
    ['unknown totals', null, null, BACKUP_NO_TRANSFER_MIN_WINDOW_MS],
    ['nothing left', 10 * MiB, 10 * MiB, BACKUP_NO_TRANSFER_MIN_WINDOW_MS],
    ['counter past total', 10 * MiB, 20 * MiB, BACKUP_NO_TRANSFER_MIN_WINDOW_MS],
    ['small remainder uses the floor', 1024 * MiB, 0, BACKUP_NO_TRANSFER_MIN_WINDOW_MS],
    ['scales with remaining bytes at 512 KiB/s', 6 * 1024 * MiB, 0, (6 * 1024 * MiB / (512 * 1024)) * 1000],
    ['capped at 24h', 1024 * 1024 * MiB, 0, BACKUP_NO_TRANSFER_MAX_WINDOW_MS],
  ])('%s', (_label, total, transferred, expected) => {
    expect(backupNoTransferWindowMs(total, transferred)).toBe(expected);
  });
});

describe('reapStaleSoftwareDeploymentResults', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60 * 1000);
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  function setUpUpdates(opts: { raced?: boolean } = {}) {
    const resultReturning = vi.fn().mockResolvedValue(opts.raced ? [] : [{ id: 'reaped' }]);
    const resultWhere = vi.fn(() => ({ returning: resultReturning }));
    const resultSet = vi.fn(() => ({ where: resultWhere }));
    const commandWhere = vi.fn().mockResolvedValue(undefined);
    const commandSet = vi.fn(() => ({ where: commandWhere }));
    updateMock.mockImplementation((table: unknown) => {
      if (table === deploymentResultsTable) return { set: resultSet };
      if (table === deviceCommandsTable) return { set: commandSet };
      throw new Error(`Unexpected table update: ${String(table)}`);
    });
    return { resultSet, resultReturning, commandSet, commandWhere };
  }

  it('pins the exported timeout constant (75 min install)', () => {
    // #5128: the old 7-day "queued expiry" constant (SOFTWARE_QUEUED_EXPIRY_MS)
    // is gone from this module entirely — `device_commands.deliver_by` is now
    // the single owner of that deadline (reapStaleDeviceCommands).
    expect(SOFTWARE_INSTALL_TIMEOUT_MS).toBe(75 * 60 * 1000);
  });

  it('tier 1: reaps delivered-but-silent rows past the timeout, measured from commandExecutedAt (WS-dispatched and queued-then-sent/completed)', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      // WS-dispatched directly — no queued command row, falls back to dispatchedAt.
      { id: 'res-ws', deviceCommandId: null, dispatchedAt: minutesAgo(80), commandStatus: null, commandExecutedAt: null },
      // Offline-queued, agent claimed it (sent) then went silent — measured from claim time.
      { id: 'res-sent', deviceCommandId: 'cmd-sent', dispatchedAt: minutesAgo(90), commandStatus: 'sent', commandExecutedAt: minutesAgo(90) },
      // Command completed but the result POST never landed.
      { id: 'res-done', deviceCommandId: 'cmd-done', dispatchedAt: minutesAgo(90), commandStatus: 'completed', commandExecutedAt: minutesAgo(90) },
    ]));
    const { resultSet, commandSet } = setUpUpdates();

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(3);
    expect(resultSet).toHaveBeenCalledTimes(3);
    expect(resultSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'Server-side timeout: no response from agent',
      })
    );
    // Delivered rows never touch device_commands
    expect(commandSet).not.toHaveBeenCalled();
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledTimes(3);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      source: 'reaper',
      deploymentResultId: 'reaped',
      terminalStatus: 'timed_out',
    }));
  });

  it('tier 1: leaves a delivered row alone before the 75-min timeout', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-fresh', deviceCommandId: null, dispatchedAt: minutesAgo(70), commandStatus: null, commandExecutedAt: null },
    ]));

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // #5128 — REWRITTEN (was "tier 2: leaves a queued-offline row alone before
  // the 7-day expiry"). The old Tier 2 (a flat 7-day expiry measured from
  // dispatchedAt, plus cancelling the queued device_commands row) is GONE.
  // An undelivered row (commandStatus 'pending') now belongs to exactly one
  // clock owner — reapStaleDeviceCommands, at the row's own deliver_by — so
  // this reaper must never reap it, no matter how old dispatchedAt is.
  it('never reaps an undelivered row (commandStatus pending), regardless of how old dispatchedAt is', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-queued', deviceCommandId: 'cmd-queued', dispatchedAt: daysAgo(2), commandStatus: 'pending', commandExecutedAt: null },
      { id: 'res-ancient', deviceCommandId: 'cmd-ancient', dispatchedAt: daysAgo(30), commandStatus: 'pending', commandExecutedAt: null },
    ]));

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // #5128 — REWRITTEN (was "tier 2: reaps a queued-offline row after the
  // 7-day expiry AND cancels the queued device_commands row"). Cancelling an
  // undelivered device_commands row from this reaper would race the single
  // owner of the delivery clock, so that cancel is gone along with Tier 2
  // itself — pin that it never happens, even for a row old enough that the
  // former 7-day tier would have fired.
  it('never cancels the queued device_commands row for an undelivered result, even one 8+ days old', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-expired', deviceCommandId: 'cmd-expired', dispatchedAt: daysAgo(8), commandStatus: 'pending', commandExecutedAt: null },
    ]));
    const { commandSet } = setUpUpdates();

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
    expect(commandSet).not.toHaveBeenCalled();
  });

  // #5128 — THE MOST IMPORTANT NEW TEST. This is one of the two latent
  // defects the change fixes: the "delivered but silent" clock must measure
  // from the command's OWN executedAt (the instant the agent claimed it),
  // never from the deployment's dispatchedAt. Measuring from dispatch would
  // time out an install that was delivered moments ago, purely because the
  // device had been offline between dispatch and delivery.
  it('measures the delivered-but-silent clock from commandExecutedAt, not dispatchedAt', async () => {
    // dispatchedAt is 3 days old — well past SOFTWARE_INSTALL_TIMEOUT_MS on
    // its own — but the agent only just claimed it.
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-just-claimed', deviceCommandId: 'cmd-claimed', dispatchedAt: daysAgo(3), commandStatus: 'sent', commandExecutedAt: minutesAgo(1) },
    ]));

    expect(await reapStaleSoftwareDeploymentResults()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();

    // Same row, but commandExecutedAt is itself now older than the timeout —
    // the agent claimed it, then went silent for real.
    vi.resetAllMocks();
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: 'res-claimed-silent',
        deviceCommandId: 'cmd-claimed',
        dispatchedAt: daysAgo(3),
        commandStatus: 'sent',
        commandExecutedAt: new Date(Date.now() - SOFTWARE_INSTALL_TIMEOUT_MS - 60 * 1000),
      },
    ]));
    const { resultSet } = setUpUpdates();

    expect(await reapStaleSoftwareDeploymentResults()).toBe(1);
    expect(resultSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'Server-side timeout: no response from agent',
      })
    );
  });

  // #5128 review round 2 (O) — `deployment_results.device_command_id` has NO
  // foreign key (device_commands is the agent hot path and stays
  // unconstrained), so a deleted/purged command leaves the LEFT JOIN with a
  // NULL status. That read as "not delivered" and skipped the row FOREVER:
  // nothing else revisits a `pending` deployment_results row either, so the
  // Software page showed an install stuck mid-flight with nothing able to
  // resolve it.
  it('fails an ORPHANED result whose command row no longer exists', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: 'res-orphan',
        deviceCommandId: 'cmd-deleted',
        dispatchedAt: daysAgo(2),
        commandStatus: null,
        commandExecutedAt: null,
      },
    ]));
    const { resultSet } = setUpUpdates();

    expect(await reapStaleSoftwareDeploymentResults()).toBe(1);
    expect(resultSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        // A distinct message: nobody can answer for this row, which is not the
        // same claim as "the agent went silent".
        errorMessage: 'Command row missing — install outcome unknown',
      })
    );
  });

  it('an orphaned result still waits out the install timeout from dispatchedAt', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: 'res-orphan-fresh',
        deviceCommandId: 'cmd-deleted',
        dispatchedAt: minutesAgo(30),
        commandStatus: null,
        commandExecutedAt: null,
      },
    ]));

    expect(await reapStaleSoftwareDeploymentResults()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a row with NO linked command at all is still the pre-#5128 WS case, not an orphan', async () => {
    // deviceCommandId NULL means the install was pushed straight over the
    // socket before #5128 and never had a row — it keeps the ordinary
    // agent-silence message.
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-ws', deviceCommandId: null, dispatchedAt: daysAgo(2), commandStatus: null, commandExecutedAt: null },
    ]));
    const { resultSet } = setUpUpdates();

    expect(await reapStaleSoftwareDeploymentResults()).toBe(1);
    expect(resultSet).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: 'Server-side timeout: no response from agent' })
    );
  });

  it('never touches rows whose deployment dispatchedAt is NULL (scheduled, not yet dispatched)', async () => {
    // The SQL filter excludes these; pin the defensive JS guard too.
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-scheduled', deviceCommandId: null, dispatchedAt: null, commandStatus: null, commandExecutedAt: null },
      { id: 'res-scheduled-2', deviceCommandId: 'cmd-x', dispatchedAt: null, commandStatus: 'pending', commandExecutedAt: null },
    ]));

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // #5128 — REWRITTEN to race on the surviving (delivered) tier rather than
  // the removed undelivered-cancel tier: a 'pending' commandStatus row is now
  // always skipped before any update is attempted (proven above), so the
  // pending-guard race can only still be observed on a delivered row.
  it('does not count a row when a concurrent real result wins the pending-guard race', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'res-race', deviceCommandId: 'cmd-race', dispatchedAt: daysAgo(8), commandStatus: 'sent', commandExecutedAt: daysAgo(8) },
    ]));
    const { commandSet } = setUpUpdates({ raced: true });

    const reaped = await reapStaleSoftwareDeploymentResults();

    expect(reaped).toBe(0);
    expect(commandSet).not.toHaveBeenCalled();
  });

  it('boundary: dispatchedAt exactly 1ms past the timeout reaps, 1ms short does not (no linked command)', async () => {
    vi.useFakeTimers();
    const T = new Date('2026-07-17T00:00:00.000Z').getTime();
    vi.setSystemTime(T);
    try {
      setUpUpdates();
      selectMock.mockReturnValueOnce(selectChain([
        { id: 'r1', deviceCommandId: null, dispatchedAt: new Date(T - SOFTWARE_INSTALL_TIMEOUT_MS - 1), commandStatus: null, commandExecutedAt: null },
      ]));
      expect(await reapStaleSoftwareDeploymentResults()).toBe(1);

      vi.resetAllMocks();
      vi.setSystemTime(T);
      selectMock.mockReturnValueOnce(selectChain([
        { id: 'r1', deviceCommandId: null, dispatchedAt: new Date(T - SOFTWARE_INSTALL_TIMEOUT_MS + 1), commandStatus: null, commandExecutedAt: null },
      ]));
      expect(await reapStaleSoftwareDeploymentResults()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});


// #3190: the reaper used a flat 300s+grace deadline for every execution and
// ignored the script's own `timeoutSeconds`, which is wrong in both directions.
// These two cases are the issue's two symptoms, and each one flips if the
// per-script deadline is reverted to a constant.
describe('reapStaleScriptExecutions per-script timeout (#3190)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function arrangeExec(opts: {
    timeoutSeconds: number;
    ageMs: number;
    cmdRow?: Record<string, unknown>;
    running?: boolean;
  }) {
    const createdAt = new Date(Date.now() - opts.ageMs);
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'exec-1',
          status: opts.running ? 'running' : 'pending',
          scriptId: 'script-1',
          createdAt,
          startedAt: opts.running ? createdAt : null,
          timeoutSeconds: opts.timeoutSeconds,
        },
      ]))
      // the #3097 device-command lookup — no terminal row, so the guard is inert
      .mockReturnValueOnce(selectChain(opts.cmdRow ? [opts.cmdRow] : []));

    const execSet = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }]) })),
    }));
    updateMock.mockImplementation((table: unknown) => {
      if (table === scriptExecutionsTable) return { set: execSet };
      throw new Error(`Unexpected table update: ${String(table)}`);
    });
    return { execSet };
  }

  it('reaps a short-timeout script once its own deadline has passed', async () => {
    // 30s script => 30s + 5min grace = 5.5min. At 7 minutes it is overdue.
    // Under the old flat 10-minute deadline this row was skipped, so the
    // execution sat pending far past its own contract.
    const { execSet } = arrangeExec({ timeoutSeconds: 30, ageMs: 7 * 60 * 1000 });

    const reaped = await reapStaleScriptExecutions();

    expect(reaped).toBe(1);
    expect(execSet).toHaveBeenCalledTimes(1);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      source: 'reaper',
      scriptExecutionId: 'exec-1',
      terminalStatus: 'timed_out',
    }));
  });

  // Pins the `running` reference-time branch, which had no coverage anywhere in
  // this file. It only mattered once the deadline became per-script: "which
  // timestamp do we measure from" and "how long is the budget" now interact, so
  // a regression in either could otherwise ship green. Old createdAt, recent
  // startedAt, short script — measuring from createdAt would reap it, measuring
  // from startedAt correctly does not.
  it('measures a running execution from startedAt, not createdAt', async () => {
    const createdAt = new Date(Date.now() - 60 * 60 * 1000);
    const startedAt = new Date(Date.now() - 60 * 1000);
    selectMock
      .mockReturnValueOnce(selectChain([
        {
          id: 'exec-1',
          status: 'running',
          scriptId: 'script-1',
          createdAt,
          startedAt,
          timeoutSeconds: 30,
        },
      ]))
      .mockReturnValueOnce(selectChain([]));

    const execSet = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }]) })),
    }));
    updateMock.mockImplementation((table: unknown) => {
      if (table === scriptExecutionsTable) return { set: execSet };
      throw new Error(`Unexpected table update: ${String(table)}`);
    });

    const reaped = await reapStaleScriptExecutions();

    expect(reaped).toBe(0);
    expect(execSet).not.toHaveBeenCalled();
  });

  // #9162: the agent takes the restore-point checkpoint on its own 5-minute
  // budget before the script runs, and the stamp lives on the related
  // device_commands payload, not the execution row. This reaper must see it,
  // or it would fail an execution the device-command reaper still considers
  // in flight. 60 s script => 60 s + 5 min grace + 5 min budget = 11 min.
  // Executions are `running` (started on the device): a not-yet-running one
  // with a `sent` command is skipped by the #5128 delivery-clock guard.
  describe('restore-point checkpoint budget (#9162)', () => {
    const sentCmd = (enabled: boolean) => ({
      payload: { executionId: 'exec-1', timeoutSeconds: 60, restorePoint: { v: 1, enabled } },
      status: 'sent',
      result: null,
    });

    it('does not reap inside timeout + grace + budget when the command carries an enabled block', async () => {
      const { execSet } = arrangeExec({ timeoutSeconds: 60, ageMs: 8 * 60 * 1000, cmdRow: sentCmd(true), running: true });

      expect(await reapStaleScriptExecutions()).toBe(0);
      expect(execSet).not.toHaveBeenCalled();
    });

    it('reaps once timeout + grace + budget has passed', async () => {
      const { execSet } = arrangeExec({ timeoutSeconds: 60, ageMs: 12 * 60 * 1000, cmdRow: sentCmd(true), running: true });

      expect(await reapStaleScriptExecutions()).toBe(1);
      expect(execSet).toHaveBeenCalledTimes(1);
    });

    it('skips the command lookup for a row not due even before the budget', async () => {
      // The budget only lengthens the deadline, so the cheap execution-row
      // check must still short-circuit: 60 s script, 2 min old, never due.
      // Without it every in-flight execution costs a lookup per tick.
      const { execSet } = arrangeExec({ timeoutSeconds: 60, ageMs: 2 * 60 * 1000, cmdRow: sentCmd(true), running: true });

      expect(await reapStaleScriptExecutions()).toBe(0);
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(execSet).not.toHaveBeenCalled();
    });

    it('does the command lookup once the plain deadline has passed', async () => {
      arrangeExec({ timeoutSeconds: 60, ageMs: 8 * 60 * 1000, cmdRow: sentCmd(true), running: true });

      await reapStaleScriptExecutions();
      expect(selectMock).toHaveBeenCalledTimes(2);
    });

    it('keeps the plain deadline when the block is disabled', async () => {
      const { execSet } = arrangeExec({ timeoutSeconds: 60, ageMs: 8 * 60 * 1000, cmdRow: sentCmd(false), running: true });

      expect(await reapStaleScriptExecutions()).toBe(1);
      expect(execSet).toHaveBeenCalledTimes(1);
    });

    it('takes the timeout from the execution row, not the command payload', async () => {
      // A stale payload timeoutSeconds must not override the execution's own
      // snapshot: only the restorePoint stamp is read from the command.
      const { execSet } = arrangeExec({
        timeoutSeconds: 60,
        ageMs: 12 * 60 * 1000,
        running: true,
        cmdRow: { ...sentCmd(true), payload: { executionId: 'exec-1', timeoutSeconds: 3600, restorePoint: { v: 1, enabled: true } } },
      });

      expect(await reapStaleScriptExecutions()).toBe(1);
      expect(execSet).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves a long-timeout script alone while it is still within its deadline', async () => {
    // 1h script => 1h + 5min grace. At 30 minutes it is still running legally.
    // Under the old flat 10-minute deadline this was reaped and reported as
    // "no response from agent" while the script was working correctly.
    const { execSet } = arrangeExec({ timeoutSeconds: 3600, ageMs: 30 * 60 * 1000 });

    const reaped = await reapStaleScriptExecutions();

    expect(reaped).toBe(0);
    expect(execSet).not.toHaveBeenCalled();
  });
});

// #3097: script results submitted over the HTTP path never reach
// `script_executions`, so the row stays pending, lands in this reaper, and was
// stamped `timeout` / "no response from agent". That is false whenever a terminal
// device_commands row exists — the agent DID answer. On one live instance 89
// executions read `timeout` while their command had completed with output.
describe('reapStaleScriptExecutions terminal-command guard (#3097)', () => {
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  function arrange(cmdRow: Record<string, unknown> | undefined) {
    // 1st select: the stale executions. 2nd: the related device command.
    selectMock
      .mockReturnValueOnce(selectChain([
        { id: 'exec-1', status: 'pending', scriptId: 'script-1', createdAt: longAgo, startedAt: null },
      ]))
      .mockReturnValueOnce(selectChain(cmdRow ? [cmdRow] : []));

    // Typed parameter so `execSet.mock.calls[0][0]` is the written row rather
    // than `never` — the assertions below read it directly.
    const execSet = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }]) })),
    }));
    updateMock.mockImplementation((table: unknown) => {
      if (table === scriptExecutionsTable) return { set: execSet };
      throw new Error(`Unexpected table update: ${String(table)}`);
    });
    return { execSet };
  }

  it('does not claim "no response from agent" when the command completed', async () => {
    const { execSet } = arrange({
      payload: { executionId: 'exec-1' },
      status: 'completed',
      result: { status: 'completed', stdout: 'it ran' },
    });

    await reapStaleScriptExecutions();

    const written = execSet.mock.calls[0]![0];
    expect(written.status).toBe('completed');
    expect(String(written.errorMessage)).not.toContain('no response from agent');
  });

  it('records failed — not timeout — when the command failed', async () => {
    const { execSet } = arrange({
      payload: { executionId: 'exec-1' },
      status: 'failed',
      result: { status: 'failed', stderr: 'boom' },
    });

    await reapStaleScriptExecutions();

    const written = execSet.mock.calls[0]![0];
    expect(written.status).toBe('failed');
    expect(String(written.errorMessage)).not.toContain('no response from agent');
  });

  // #3445: `reapStaleDeviceCommands` runs first in the same tick and stamps a
  // timed-out command `failed` with `result.timedOutBy = 'server'`. That row is
  // terminal, but it is the SERVER's verdict, not an agent reply — reporting
  // "Agent result was delivered" for it sent the #3445 investigation down the
  // wrong path. It is a timeout with no response from the agent.
  it('reports a command the server itself timed out as a timeout, not as a delivered agent result (#3445)', async () => {
    const { execSet } = arrange({
      payload: { executionId: 'exec-1' },
      status: 'failed',
      result: { status: 'timeout', error: 'Server-side timeout: no response from agent', timedOutBy: 'server' },
    });

    await reapStaleScriptExecutions();

    const written = execSet.mock.calls[0]![0];
    expect(written.status).toBe('timeout');
    expect(String(written.errorMessage)).toContain('no response from agent');
    expect(String(written.errorMessage)).not.toContain('was delivered');
  });

  // #5128: a `pending`/`queued` execution whose command is still `sent` is now
  // skipped entirely by reapStaleScriptExecutions' own delivery-clock guard
  // (change 4 — reapStaleDeviceCommands owns that clock). So "genuine agent
  // silence with a command that was delivered and never answered" can only
  // still reach THIS reaper's terminal-command guard once the execution
  // itself is `running` — the realistic shape of that scenario (the script
  // started, then the agent went dark, and the command row is left `sent`
  // forever). Previously this used exec status `pending`, which the #5128
  // guard now intercepts before this code path is even reached.
  it('still reports a genuine agent silence as timeout (running execution, command sent but never answered)', async () => {
    const runningLongAgo = new Date(Date.now() - 60 * 60 * 1000);
    selectMock
      .mockReturnValueOnce(selectChain([
        { id: 'exec-1', status: 'running', scriptId: 'script-1', createdAt: runningLongAgo, startedAt: runningLongAgo },
      ]))
      .mockReturnValueOnce(selectChain([
        { payload: { executionId: 'exec-1' }, status: 'sent', result: null },
      ]));

    const execSet = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }]) })),
    }));
    updateMock.mockImplementation((table: unknown) => {
      if (table === scriptExecutionsTable) return { set: execSet };
      throw new Error(`Unexpected table update: ${String(table)}`);
    });

    await reapStaleScriptExecutions();

    const written = execSet.mock.calls[0]![0];
    expect(written.status).toBe('timeout');
    expect(String(written.errorMessage)).toContain('no response from agent');
  });

  // #5128 change (4) — THE DELIVERY CLOCK HAS ONE OWNER. A not-yet-running
  // execution whose command row is still `pending` or `sent` is waiting for
  // the device, not stalled: only reapStaleDeviceCommands may expire it (at
  // the row's own deliver_by). This is the new early-continue behavior.
  describe('#5128 delivery-clock guard (change 4)', () => {
    it('skips a queued/pending execution whose command row is still pending — 0 reaped, no UPDATE', async () => {
      const { execSet } = arrange({
        payload: { executionId: 'exec-1' },
        status: 'pending',
        result: null,
      });

      const reaped = await reapStaleScriptExecutions();

      expect(reaped).toBe(0);
      expect(execSet).not.toHaveBeenCalled();
    });

    it('still reaps a queued/pending execution whose command row is failed, exactly as before', async () => {
      const { execSet } = arrange({
        payload: { executionId: 'exec-1' },
        status: 'failed',
        result: { status: 'failed', stderr: 'boom' },
      });

      const reaped = await reapStaleScriptExecutions();

      expect(reaped).toBe(1);
      expect(execSet).toHaveBeenCalledTimes(1);
      const written = execSet.mock.calls[0]![0];
      expect(written.status).toBe('failed');
    });
  });

  it('still reports timeout when no command row exists at all', async () => {
    const { execSet } = arrange(undefined);

    await reapStaleScriptExecutions();

    const written = execSet.mock.calls[0]![0];
    expect(written.status).toBe('timeout');
    expect(String(written.errorMessage)).toContain('no response from agent');
  });
});

describe('reapCommandlessPendingRestores (D18 W01 §3.2 F8)', () => {
  it('fails a commandless pending restore_jobs row older than 1h', async () => {
    updateMock.mockImplementation(() => backupUpdateChain([{ id: 'restore-commandless-old' }]));

    const reaped = await reapCommandlessPendingRestores();

    expect(reaped).toBe(1);
  });

  it('does not touch a restore that already has a command_id (returns 0 rows from the DB-side WHERE)', async () => {
    updateMock.mockImplementation(() => backupUpdateChain([]));

    const reaped = await reapCommandlessPendingRestores();

    expect(reaped).toBe(0);
  });

  it('sets status to failed with a distinguishing errorLog-equivalent detail', async () => {
    let capturedSet: Record<string, unknown> | undefined;
    updateMock.mockImplementation(() => ({
      set: (values: Record<string, unknown>) => {
        capturedSet = values;
        return { where: () => ({ returning: vi.fn().mockResolvedValue([{ id: 'restore-1' }]) }) };
      },
    }));

    await reapCommandlessPendingRestores();

    expect(capturedSet?.status).toBe('failed');
    expect(capturedSet?.completedAt).toBeInstanceOf(Date);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #5128 — a cancelled command is TERMINAL, so the command reaper (which scans
 * only pending/sent) never revisits it. Everything the command owned has to be
 * terminalised right here, or it waits forever: the script execution, its batch
 * counters (via the shared terminaliser), the deployment result, and the
 * automation action that dispatched it.
 */

const { finalizeMock, applyAutomationMock, captureExceptionMock, updateMock, contextMock, afterExitMock, storedStatus } = vi.hoisted(() => ({
  // The command's status as committed, read by a deferred step once the
  // caller's transaction has settled.
  storedStatus: { value: 'cancelled' as string | null },
  contextMock: vi.fn(),
  afterExitMock: vi.fn(),
  finalizeMock: vi.fn(),
  applyAutomationMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    update: (...a: unknown[]) => updateMock(...(a as [])),
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => (storedStatus.value === null ? [] : [{ status: storedStatus.value }]) }) }),
    })),
  },
  getCurrentDbAccessContext: () => contextMock(),
  runAfterDbContextExit: (...a: unknown[]) => afterExitMock(...(a as [])),
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({
  deploymentResults: {
    deviceCommandId: 'deployment_results.device_command_id',
    status: 'deployment_results.status',
  },
  deviceCommands: { id: 'device_commands.id', status: 'device_commands.status' },
}));
vi.mock('./scriptExecutionTerminal', () => ({
  finalizeScriptExecutionTerminal: (...a: unknown[]) => finalizeMock(...(a as [])),
  batchIdFromPayload: (payload: unknown) =>
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? ((payload as Record<string, unknown>).batchId as string | undefined) ?? null
      : null,
}));
vi.mock('./automationActionResults', () => ({
  applyAutomationActionTerminal: (...a: unknown[]) => applyAutomationMock(...(a as [])),
}));
vi.mock('./filesystemCleanupRuns', () => ({ cancelCleanupRunForCommand: vi.fn() }));
vi.mock('./sentry', () => ({
  captureException: (...a: unknown[]) => captureExceptionMock(...(a as [])),
}));

import {
  propagateCancelledDeviceCommand,
  propagateCancelledDeviceCommands,
} from './commandCancelPropagation';

const COMPLETED_AT = new Date('2026-10-13T00:00:00Z');
const ERROR = 'Cancelled before the device received it';

function executor() {
  const sets: Array<Record<string, unknown>> = [];
  return {
    sets,
    handle: {
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          sets.push(vals);
          return { where: async () => undefined };
        },
      }),
      select: vi.fn(),
    } as never,
  };
}

describe('propagateCancelledDeviceCommand (#5128 §G)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedStatus.value = 'cancelled';
    contextMock.mockReturnValue(undefined);
    finalizeMock.mockResolvedValue({ terminalised: true });
    applyAutomationMock.mockResolvedValue(true);
  });

  it('terminalises a script execution through the shared batch-aware helper', async () => {
    // Writing to script_executions directly here is what left the owning batch
    // non-terminal forever: only the shared helper advances the counters.
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'script',
      payload: { executionId: 'exec-1', batchId: 'batch-1' },
      completedAt: COMPLETED_AT,
      executor: handle,
    });

    expect(finalizeMock).toHaveBeenCalledTimes(1);
    expect(finalizeMock.mock.calls[0]![0]).toMatchObject({
      executionId: 'exec-1',
      batchId: 'batch-1',
      outcome: 'cancelled',
      errorMessage: ERROR,
      completedAt: COMPLETED_AT,
      executor: handle,
    });
  });

  it('a script command with no executionId does not reach the terminaliser', async () => {
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'script',
      payload: {},
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(finalizeMock).not.toHaveBeenCalled();
  });

  it('a non-script command never touches script_executions', async () => {
    const { handle, sets } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_install',
      payload: { deploymentId: 'dep-1' },
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(finalizeMock).not.toHaveBeenCalled();
    // ...but the deployment result still is.
    expect(sets).toEqual([{ status: 'cancelled', errorMessage: ERROR, completedAt: COMPLETED_AT }]);
  });

  it('a command that is not a software install issues no deployment_results update', async () => {
    const { handle, sets } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'reboot',
      payload: null,
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(sets).toEqual([]);
  });

  // A claim-time re-check that cancels an install names its reason on the
  // deployment result and on the automation action the run shows, instead of
  // the generic text every other cancel leaves.
  it('names a claim-time cancel reason on the deployment result and the automation action', async () => {
    const { handle, sets } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_install',
      payload: { deploymentId: 'dep-1' },
      completedAt: COMPLETED_AT,
      executor: handle,
      claimCancelReason: 'scope_changed',
    } as Parameters<typeof propagateCancelledDeviceCommand>[0]);

    const message = sets[0]?.errorMessage as string;
    expect(message).toMatch(/^Cancelled before the device received it: /);
    expect(message).toContain('devices:execute');
    expect(message).toContain('(scope_changed)');
    expect(applyAutomationMock.mock.calls[0]![0]).toMatchObject({ error: message });
  });

  it('keeps the generic text for a claim cancel that is not about the requester (device moved org)', async () => {
    const { handle, sets } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_install',
      payload: { deploymentId: 'dep-1' },
      completedAt: COMPLETED_AT,
      executor: handle,
      claimCancelReason: 'device_moved_org',
    } as Parameters<typeof propagateCancelledDeviceCommand>[0]);
    expect(sets[0]?.errorMessage).toBe(ERROR);
  });

  it('keeps the generic text for a cancel with no claim reason', async () => {
    const { handle, sets } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_install',
      payload: { deploymentId: 'dep-1' },
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(sets[0]?.errorMessage).toBe(ERROR);
  });

  it('terminalises the automation action that dispatched the command', async () => {
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'reboot',
      payload: null,
      completedAt: COMPLETED_AT,
      executor: handle,
    });

    expect(applyAutomationMock).toHaveBeenCalledWith({
      source: 'cancellation',
      commandId: 'cmd-1',
      terminalStatus: 'cancelled',
      error: ERROR,
      completedAt: COMPLETED_AT,
    });
  });

  it('inside a tenant-scoped transaction the automation step is deferred until it settles (no second pooled connection while it is held)', async () => {
    // The heartbeat claim cancels rows inside the agent's org-scoped
    // transaction. `applyAutomationActionTerminal` runs in its own system
    // context, i.e. on a SECOND pooled connection; doing that while the claim
    // still holds the first deadlocks the pool under concurrent heartbeats.
    contextMock.mockReturnValue({ scope: 'organization' });
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'reboot',
      payload: null,
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(applyAutomationMock).not.toHaveBeenCalled();
    expect(afterExitMock).toHaveBeenCalledTimes(1);
    await (afterExitMock.mock.calls[0]![1] as () => Promise<void>)();
    expect(applyAutomationMock).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'cmd-1', terminalStatus: 'cancelled' }));
  });

  it('a deferred automation step does nothing when the caller rolled the cancel back (a failed or retried org move)', async () => {
    // The step outlives the transaction that queued it. A move attempt that
    // loses a lock race rolls its cancels back and may be retried; the command
    // is then still pending, and its automation action must keep waiting.
    contextMock.mockReturnValue({ scope: 'organization' });
    storedStatus.value = 'pending';
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'reboot',
      payload: null,
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(afterExitMock).toHaveBeenCalledTimes(1);
    await (afterExitMock.mock.calls[0]![1] as () => Promise<void>)();
    expect(applyAutomationMock).not.toHaveBeenCalled();
  });

  it('a deferred automation step does nothing when the command row is gone', async () => {
    contextMock.mockReturnValue({ scope: 'organization' });
    storedStatus.value = null;
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'reboot', payload: null, completedAt: COMPLETED_AT, executor: handle,
    });
    await (afterExitMock.mock.calls[0]![1] as () => Promise<void>)();
    expect(applyAutomationMock).not.toHaveBeenCalled();
  });

  it('a deferred automation failure is still reported', async () => {
    contextMock.mockReturnValue({ scope: 'partner' });
    applyAutomationMock.mockRejectedValue(new Error('automation down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { handle } = executor();
      await propagateCancelledDeviceCommand({
        commandId: 'cmd-1',
        type: 'reboot',
        payload: null,
        completedAt: COMPLETED_AT,
        executor: handle,
      });
      await (afterExitMock.mock.calls[0]![1] as () => Promise<void>)();
    } finally {
      errorSpy.mockRestore();
    }
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('a system-scoped caller still runs the automation step inline, in its own transaction', async () => {
    contextMock.mockReturnValue({ scope: 'system' });
    const { handle } = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'reboot',
      payload: null,
      completedAt: COMPLETED_AT,
      executor: handle,
    });
    expect(applyAutomationMock).toHaveBeenCalledTimes(1);
    expect(afterExitMock).not.toHaveBeenCalled();
  });

  it('an automation bookkeeping failure is reported, never thrown into the caller', async () => {
    // The caller is a route transaction (org move, decommission, user cancel) or
    // the heartbeat claim. Aborting those because a separate-connection
    // automation write failed would turn a cosmetic miss into a 500 / a device
    // that cannot check in.
    const { handle } = executor();
    applyAutomationMock.mockRejectedValue(new Error('automation down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        propagateCancelledDeviceCommand({
          commandId: 'cmd-1',
          type: 'reboot',
          payload: null,
          completedAt: COMPLETED_AT,
          executor: handle,
        }),
      ).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('the bulk form applies every row on the caller executor', async () => {
    const { handle } = executor();
    await propagateCancelledDeviceCommands(
      [
        { id: 'a', type: 'script', payload: { executionId: 'x' } },
        { id: 'b', type: 'software_install', payload: null },
      ],
      COMPLETED_AT,
      handle,
    );

    expect(finalizeMock).toHaveBeenCalledTimes(1);
    expect(applyAutomationMock).toHaveBeenCalledTimes(2);
    expect(applyAutomationMock.mock.calls.map((c) => (c[0] as { commandId: string }).commandId)).toEqual([
      'a',
      'b',
    ]);
  });

  it('falls back to the ambient db when no executor is given', async () => {
    updateMock.mockReturnValue({
      set: () => ({ where: async () => undefined }),
    });
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_install',
      payload: null,
      completedAt: COMPLETED_AT,
    });
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
  it('fails the owning cleanup run when a cleanup file_delete is cancelled', async () => {
    const { handle: executorStub } = executor();
    const { cancelCleanupRunForCommand } = await import('./filesystemCleanupRuns');
    const spy = vi.mocked(cancelCleanupRunForCommand);
    spy.mockResolvedValue(true);

    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'file_delete',
      payload: { path: '/tmp/a', cleanupRunId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      completedAt: new Date('2026-09-19T10:00:00.000Z'),
      executor: executorStub,
    });

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      cleanupRunId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      reason: 'Cancelled before the device received it',
      executor: executorStub,
    }));
  });

  it('is a no-op for an ordinary File Manager delete, which has no cleanup run', async () => {
    const { handle: executorStub } = executor();
    const { cancelCleanupRunForCommand } = await import('./filesystemCleanupRuns');
    const spy = vi.mocked(cancelCleanupRunForCommand);

    await propagateCancelledDeviceCommand({
      commandId: 'cmd-2',
      type: 'file_delete',
      payload: { path: '/tmp/a' },
      completedAt: new Date(),
      executor: executorStub,
    });

    expect(spy).not.toHaveBeenCalled();
  });
});

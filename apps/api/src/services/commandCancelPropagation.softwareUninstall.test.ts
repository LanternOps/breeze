import { beforeEach, describe, expect, it, vi } from 'vitest';

const { settleMock, settleRemovalMock } = vi.hoisted(() => ({ settleMock: vi.fn(), settleRemovalMock: vi.fn() }));

vi.mock('../db', () => ({
  db: { update: vi.fn(() => ({ set: () => ({ where: () => Promise.resolve([]) }) })), select: vi.fn(), insert: vi.fn() },
  getCurrentDbAccessContext: () => undefined,
  runAfterDbContextExit: vi.fn(),
}));
vi.mock('./automationActionResults', () => ({ applyAutomationActionTerminal: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
import { captureException } from './sentry';
import { applyAutomationActionTerminal } from './automationActionResults';
vi.mock('./scriptExecutionTerminal', () => ({
  batchIdFromPayload: () => null,
  finalizeScriptExecutionTerminal: vi.fn(),
}));
vi.mock('../routes/agents/helpers', () => ({
  settleSoftwareUninstallWithoutResult: (...args: unknown[]) => settleMock(...(args as [])),
}));

vi.mock('./softwareRemoval/outcomes', () => ({
  removalRunIdFromPayload: (payload: Record<string, unknown> | null) =>
    typeof payload?.removalRunId === 'string' ? payload.removalRunId : null,
  settleRemovalTargetForCommand: (...args: unknown[]) => settleRemovalMock(...(args as [])),
}));

import { propagateCancelledDeviceCommand } from './commandCancelPropagation';

const completedAt = new Date('2026-12-20T12:00:00Z');
const POLICY_PAYLOAD = {
  name: 'Unwanted App',
  version: '1.0',
  policyId: '00000000-0000-4000-8000-0000000000aa',
  complianceStatusId: '00000000-0000-4000-8000-0000000000bb',
  source: 'software_policy',
};

function executor() {
  const self = {
    update: vi.fn(() => ({ set: () => ({ where: () => Promise.resolve([]) }) })),
    select: vi.fn(),
    insert: vi.fn(),
    // A savepoint: the callback runs with a handle of its own.
    savepoint: { savepoint: true },
    transaction: vi.fn(async (fn: (sp: unknown) => Promise<unknown>) => fn(self.savepoint)),
  };
  return self;
}

describe('software_uninstall cancel propagation (#14640 W1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settleMock.mockResolvedValue(true);
  });

  it('a cancelled policy uninstall settles its compliance row with "Cancelled before the device received it", in the caller\'s transaction', async () => {
    const tx = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: POLICY_PAYLOAD, completedAt, executor: tx as never,
    });

    expect(settleMock).toHaveBeenCalledTimes(1);
    expect(settleMock).toHaveBeenCalledWith(tx, {
      commandId: 'cmd-1',
      payload: POLICY_PAYLOAD,
      status: 'cancelled',
      message: 'Cancelled before the device received it',
    });
  });

  it('names a claim-time reason in the message', async () => {
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: POLICY_PAYLOAD, completedAt,
      executor: executor() as never, claimCancelReason: 'requester_inactive',
    });
    expect(settleMock.mock.calls[0]![1].message).toContain('requester_inactive');
  });

  it('a run command without policyId is ignored here', async () => {
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1',
      type: 'software_uninstall',
      payload: { name: 'Unwanted App', version: '1.0', source: 'software_inventory', removalRunId: 'run-1' },
      completedAt,
      executor: executor() as never,
    });
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('a device-tab uninstall (no policyId) is ignored too', async () => {
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: { name: 'Unwanted App', source: 'device_software_tab' },
      completedAt, executor: executor() as never,
    });
    expect(settleMock).not.toHaveBeenCalled();
  });

  // Like every branch in that function: a failure rolls the caller's cancel back.
  it('propagates a settle failure', async () => {
    settleMock.mockRejectedValueOnce(new Error('db down'));
    await expect(propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: POLICY_PAYLOAD, completedAt, executor: executor() as never,
    })).rejects.toThrow('db down');
  });

  it('does not touch compliance rows for other command types', async () => {
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_install', payload: POLICY_PAYLOAD, completedAt, executor: executor() as never,
    });
    expect(settleMock).not.toHaveBeenCalled();
  });
});

describe('software_uninstall cancel propagation for removal runs (#8959 W3b)', () => {
  const RUN_PAYLOAD = {
    name: 'Unwanted App', version: '1.0', source: 'software_inventory', removalRunId: '00000000-0000-4000-8000-0000000000cc',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    settleMock.mockResolvedValue(true);
    settleRemovalMock.mockResolvedValue(true);
  });

  it('a cancelled run command settles its target (cancelled), in a savepoint of the caller\'s transaction', async () => {
    const tx = executor();
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: RUN_PAYLOAD, completedAt, executor: tx as never,
    });
    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(settleRemovalMock).toHaveBeenCalledWith(tx.savepoint, { commandId: 'cmd-1', payload: RUN_PAYLOAD });
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('a run command that also names a policy settles both', async () => {
    const payload = { ...RUN_PAYLOAD, policyId: POLICY_PAYLOAD.policyId, complianceStatusId: POLICY_PAYLOAD.complianceStatusId };
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload, completedAt, executor: executor() as never,
    });
    expect(settleRemovalMock).toHaveBeenCalledTimes(1);
    expect(settleMock).toHaveBeenCalledTimes(1);
  });

  it('a policy uninstall without removalRunId settles no run target', async () => {
    await propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: POLICY_PAYLOAD, completedAt, executor: executor() as never,
    });
    expect(settleRemovalMock).not.toHaveBeenCalled();
  });

  it('a target settle failure is caught and reported; the cancel and the later branches still run', async () => {
    settleRemovalMock.mockRejectedValueOnce(new Error('lock timeout'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tx = executor();
    await expect(propagateCancelledDeviceCommand({
      commandId: 'cmd-1', type: 'software_uninstall', payload: RUN_PAYLOAD, completedAt, executor: tx as never,
    })).resolves.toBeUndefined();
    expect(vi.mocked(captureException)).toHaveBeenCalledTimes(1);
    // The automation step, the last one after the branch, still ran.
    expect(vi.mocked(applyAutomationActionTerminal)).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'cmd-1', terminalStatus: 'cancelled' }));
    error.mockRestore();
  });
});

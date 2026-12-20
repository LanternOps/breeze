import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMock, settleMock, captureExceptionMock, txIfHeldMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  settleMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  txIfHeldMock: vi.fn(),
}));

vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: { ...actual.db, update: (...args: unknown[]) => updateMock(...(args as [])) },
    withDbTransactionIfHeld: (fn: () => Promise<unknown>) => txIfHeldMock(fn),
  };
});

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
}));

vi.mock('../routes/agents/helpers', () => ({
  settleSoftwareUninstallWithoutResult: (...args: unknown[]) => settleMock(...(args as [])),
}));

import { db } from '../db';
import { propagateTimedOutDeviceCommand } from './staleCommandReaper';

const COMMAND_ID = '00000000-0000-4000-8000-0000000000aa';
const DEVICE_ID = '00000000-0000-4000-8000-0000000000bb';
const POLICY_PAYLOAD = {
  name: 'Unwanted App',
  version: '1.0',
  policyId: '00000000-0000-4000-8000-0000000000cc',
  complianceStatusId: '00000000-0000-4000-8000-0000000000dd',
  source: 'software_policy',
};

function timedOut(overrides: Record<string, unknown>) {
  return propagateTimedOutDeviceCommand({
    commandId: COMMAND_ID,
    payload: POLICY_PAYLOAD,
    errorMsg: 'Server-side timeout: no response from agent after 30 minutes',
    completedAt: new Date('2026-12-20T12:00:00Z'),
    kind: 'timeout',
    commandType: 'software_uninstall',
    deviceId: DEVICE_ID,
    ...overrides,
  } as never);
}

describe('staleCommandReaper software_uninstall outcome (#14640 W1)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    updateMock.mockReturnValue({ set: () => ({ where: () => Promise.resolve([]) }) });
    settleMock.mockResolvedValue(true);
    txIfHeldMock.mockImplementation((fn: () => Promise<unknown>) => fn());
  });

  it('an expired policy uninstall sets the row failed with "Expired before the device checked in"', async () => {
    await timedOut({ kind: 'expired', errorMsg: 'Command was not delivered before its deadline' });

    expect(settleMock).toHaveBeenCalledTimes(1);
    expect(settleMock).toHaveBeenCalledWith(db, {
      commandId: COMMAND_ID,
      payload: POLICY_PAYLOAD,
      status: 'expired',
      message: 'Expired before the device checked in',
    });
  });

  it('an execution timeout sets failed with "Timed out"', async () => {
    await timedOut({});

    expect(settleMock).toHaveBeenCalledWith(db, expect.objectContaining({
      status: 'timeout',
      message: expect.stringMatching(/^Timed out/),
    }));
  });

  // The manual mark-timed-out route calls this inside its request transaction.
  it('runs in a savepoint when a transaction is held', async () => {
    await timedOut({});
    expect(txIfHeldMock).toHaveBeenCalled();
  });

  it('a settle failure is contained and reported, and does not stop the rest of the propagation', async () => {
    settleMock.mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(timedOut({})).resolves.toBeUndefined();
    } finally {
      err.mockRestore();
    }
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('a removal-run or device-tab uninstall (no policyId) is left alone', async () => {
    await timedOut({ payload: { name: 'Unwanted App', source: 'device_software_tab' } });
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('does not touch compliance rows for other command types', async () => {
    await timedOut({ commandType: 'software_install' });
    expect(settleMock).not.toHaveBeenCalled();
  });
});

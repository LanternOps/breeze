import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMock, closeScanMock, captureExceptionMock, txIfHeldMock, drReconcileMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  closeScanMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  txIfHeldMock: vi.fn(),
  drReconcileMock: vi.fn(),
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

vi.mock('./drExecutionWorker', () => ({
  enqueueDrExecutionReconcile: (...args: unknown[]) => drReconcileMock(...(args as [])),
}));

vi.mock('../services/sensitiveDataScanClose', () => ({
  failSensitiveDataScanWithoutResult: (...args: unknown[]) => closeScanMock(...(args as [])),
}));

import { propagateTimedOutDeviceCommand } from './staleCommandReaper';

const COMMAND_ID = '00000000-0000-4000-8000-0000000000aa';
const DEVICE_ID = '00000000-0000-4000-8000-0000000000bb';
const PAYLOAD = { scanId: '00000000-0000-4000-8000-0000000000cc' };
const completedAt = new Date('2026-12-22T12:00:00Z');

function timedOut(overrides: Record<string, unknown>) {
  return propagateTimedOutDeviceCommand({
    commandId: COMMAND_ID, payload: PAYLOAD, errorMsg: 'Device did not reconnect', completedAt, kind: 'expired', deviceId: DEVICE_ID, ...overrides,
  } as never);
}

// The SQL half runs on Postgres in commandAuthorizationSubject.integration.test.ts.
describe('staleCommandReaper sensitive_data_scan outcome (#5137)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    updateMock.mockReturnValue({ set: () => ({ where: () => Promise.resolve([]) }) });
    txIfHeldMock.mockImplementation((fn: () => Promise<unknown>) => fn());
  });

  it.each(['expired', 'timeout'])('closes the scan the command names on the %s clock', async (kind) => {
    await timedOut({ commandType: 'sensitive_data_scan', kind });
    expect(closeScanMock).toHaveBeenCalledTimes(1);
    expect(closeScanMock).toHaveBeenCalledWith(expect.anything(), { payload: PAYLOAD, error: 'Device did not reconnect', completedAt });
  });

  it('leaves other commands alone', async () => {
    await timedOut({ commandType: 'filesystem_cleanup' });
    expect(closeScanMock).not.toHaveBeenCalled();
  });

  it('a failure is reported and does not fail the reaper', async () => {
    const error = new Error('lock timeout');
    closeScanMock.mockRejectedValue(error);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(timedOut({ commandType: 'sensitive_data_scan' })).resolves.toBeUndefined();
    expect(captureExceptionMock).toHaveBeenCalledWith(error);
  });
});

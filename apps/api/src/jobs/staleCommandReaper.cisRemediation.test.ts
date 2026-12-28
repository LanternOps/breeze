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
vi.mock('../services/cisRemediationSettle', () => ({
  settleCisRemediationWithoutResult: (...args: unknown[]) => settleMock(...(args as [])),
}));
const { reconcileMock } = vi.hoisted(() => ({ reconcileMock: vi.fn() }));
vi.mock('./drExecutionWorker', () => ({ enqueueDrExecutionReconcile: (...args: unknown[]) => reconcileMock(...args) }));

import { propagateTimedOutDeviceCommand } from './staleCommandReaper';

const completedAt = new Date('2026-12-20T12:00:00Z');
const timedOut = (overrides: Record<string, unknown> = {}) => propagateTimedOutDeviceCommand({
  commandId: 'cmd-1', payload: { actionId: 'act-1' }, errorMsg: 'timeout', completedAt, kind: 'timeout',
  commandType: 'apply_cis_remediation', deviceId: 'dev-1', ...overrides,
} as never);

/** The database cases are in cisRemediationSettles.integration.test.ts. */
describe('staleCommandReaper CIS remediation outcome (#15470)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    updateMock.mockReturnValue({ set: () => ({ where: () => Promise.resolve([]) }) });
    settleMock.mockResolvedValue(true);
    txIfHeldMock.mockImplementation((fn: () => Promise<unknown>) => fn());
  });

  it.each([
    [{ kind: 'expired' }, 'not_delivered'],
    [{ kind: 'timeout' }, 'no_answer'],
    [{ kind: 'timeout', neverDelivered: true }, 'not_delivered'],
  ])('%j closes the action as %s', async (input, end) => {
    await timedOut(input);
    expect(settleMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), { commandId: 'cmd-1', actionId: 'act-1', end, completedAt });
  });

  it('a command without a payload is closed by its id alone', async () => {
    await timedOut({ payload: null });
    expect(settleMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), { commandId: 'cmd-1', actionId: undefined, end: 'no_answer', completedAt });
  });

  it('a settle failure is contained in its savepoint and reported; the rest still runs', async () => {
    settleMock.mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(timedOut({ payload: { drExecutionId: 'dr-1' } })).resolves.toBeUndefined();
    err.mockRestore();
    expect(txIfHeldMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(reconcileMock).toHaveBeenCalledWith('dr-1', 0);
  });

  it('leaves other command types alone', async () => {
    await timedOut({ commandType: 'cis_benchmark' });
    expect(settleMock).not.toHaveBeenCalled();
  });
});

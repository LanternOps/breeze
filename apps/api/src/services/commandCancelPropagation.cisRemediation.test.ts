import { beforeEach, describe, expect, it, vi } from 'vitest';

const { settleMock } = vi.hoisted(() => ({ settleMock: vi.fn() }));

vi.mock('../db', () => ({
  db: { update: vi.fn(), select: vi.fn(), insert: vi.fn() },
  getCurrentDbAccessContext: () => undefined,
  runAfterDbContextExit: vi.fn(),
}));
vi.mock('./automationActionResults', () => ({ applyAutomationActionTerminal: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./scriptExecutionTerminal', () => ({ batchIdFromPayload: () => null, finalizeScriptExecutionTerminal: vi.fn() }));
vi.mock('./cisRemediationSettle', () => ({
  settleCisRemediationWithoutResult: (...args: unknown[]) => settleMock(...(args as [])),
}));

import { propagateCancelledDeviceCommand } from './commandCancelPropagation';

const completedAt = new Date('2026-12-20T12:00:00Z');
const executor = () => ({ update: vi.fn(() => ({ set: () => ({ where: () => Promise.resolve([]) }) })) });
const cancel = (type: string, tx: unknown) =>
  propagateCancelledDeviceCommand({ commandId: 'cmd-1', type, payload: { actionId: 'act-1' }, completedAt, executor: tx as never });

describe('apply_cis_remediation cancel propagation (#15470)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settleMock.mockResolvedValue(true);
  });

  it("closes the action in the caller's transaction", async () => {
    const tx = executor();
    await cancel('apply_cis_remediation', tx);
    expect(settleMock).toHaveBeenCalledExactlyOnceWith(tx, { commandId: 'cmd-1', actionId: 'act-1', end: 'cancelled', completedAt });
  });

  // Like the branches beside it: a failure rolls the caller's cancel back.
  it('propagates a settle failure', async () => {
    settleMock.mockRejectedValueOnce(new Error('db down'));
    await expect(cancel('apply_cis_remediation', executor())).rejects.toThrow('db down');
  });

  it('leaves other command types alone', async () => {
    await cancel('cis_benchmark', executor());
    expect(settleMock).not.toHaveBeenCalled();
  });
});

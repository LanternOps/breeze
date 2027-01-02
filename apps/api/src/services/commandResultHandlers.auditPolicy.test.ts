import { beforeEach, describe, expect, it, vi } from 'vitest';

// #14401: the audit policy results, on whichever transport settles the command.
// commandResultFollowUps.integration.test.ts runs both transports for real.

const context = vi.hoisted(() => ({ current: undefined as { scope: string; orgId: string | null } | undefined, savepoints: 0 }));

vi.mock('../db', () => ({
  db: {},
  getCurrentDbAccessContext: () => context.current,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  runAfterDbContextCommit: (_label: string, work: () => unknown) => { void work(); },
  withDbTransaction: async (fn: () => unknown) => { context.savepoints += 1; return fn(); },
  withSystemDbAccessContext: () => { throw new Error('the handler stays in the transaction of the result'); },
}));
vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('./commandQueue', async (importActual) => ({
  ...(await importActual<typeof import('./commandQueue')>()),
  queueCommandForExecution: vi.fn(),
}));
vi.mock('./auditBaselineService', () => ({ processCollectedAuditPolicyCommandResult: vi.fn() }));

import { processCollectedAuditPolicyCommandResult } from './auditBaselineService';
import { queueCommandForExecution } from './commandQueue';
import { commandResultHandlers } from './commandResultHandlers';
import { captureException } from './sentry';

const handle = (type: string, status = 'completed') => commandResultHandlers[type]!({
  agentId: 'agent-1',
  command: { id: 'cmd-1', deviceId: 'dev-1', type, payload: {} } as never,
  commandId: 'cmd-1',
  result: { status, stdout: 'raw' } as never,
  resolvedDeviceId: 'dev-1',
  stdout: '{"settings":{}}',
});

beforeEach(() => {
  vi.clearAllMocks();
  context.current = { scope: 'organization', orgId: 'org-1' };
  context.savepoints = 0;
});

describe('a collected audit policy', () => {
  it('is recorded for the device the transport resolved, from the transport\'s stdout', async () => {
    await handle('collect_audit_policy');
    expect(processCollectedAuditPolicyCommandResult).toHaveBeenCalledWith('dev-1', '{"settings":{}}');
  });

  it('is not recorded when the collection failed', async () => {
    await handle('collect_audit_policy', 'failed');
    expect(processCollectedAuditPolicyCommandResult).not.toHaveBeenCalled();
  });

  it('a failure to record it reaches the transport, which parks the result', async () => {
    vi.mocked(processCollectedAuditPolicyCommandResult).mockRejectedValueOnce(new Error('insert failed'));
    await expect(handle('collect_audit_policy')).rejects.toThrow('insert failed');
  });
});

describe('an applied audit policy baseline', () => {
  it('queues the collection with the result, for the agent\'s organization, and returns its delivery', async () => {
    const deliver = vi.fn(async () => ({ ok: true, delivery: 'delivered' }) as never);
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ command: { id: 'collect-1' }, deliver } as never);

    const outcome = await handle('apply_audit_policy_baseline');

    expect(queueCommandForExecution).toHaveBeenCalledWith('dev-1', 'collect_audit_policy', {}, {
      preferHeartbeat: false, expectedOrgId: 'org-1', deferDelivery: true,
    });
    expect(context.savepoints).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    if (outcome?.kind !== 'afterCommit') throw new Error('no delivery was returned');
    await outcome.run();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('owes no delivery when the device is not online: the row waits for its heartbeat', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ command: { id: 'collect-1' } } as never);
    expect(await handle('apply_audit_policy_baseline')).toBeUndefined();
    expect(captureException).not.toHaveBeenCalled();
  });

  it('queues nothing when the baseline was not applied', async () => {
    expect(await handle('apply_audit_policy_baseline', 'failed')).toBeUndefined();
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('logs at debug only when the device\'s organization or partner is not active', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'not active', refusal: 'tenant_inactive' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});

    expect(await handle('apply_audit_policy_baseline')).toBeUndefined();

    expect(debug).toHaveBeenCalledWith(expect.stringContaining('post-apply audit policy collection'));
    expect(error).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.each([
    ['any other refusal', () => vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'Device not found' })],
    ['an enqueue that throws', () => vi.mocked(queueCommandForExecution).mockRejectedValueOnce(new Error('Device not found'))],
  ])('%s is logged and captured, and does not fail the result', async (_name, refuse) => {
    refuse();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await handle('apply_audit_policy_baseline')).toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('failed to enqueue post-apply audit policy collection for cmd-1: Device not found'));
    expect(captureException).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('queues nothing without an organization to queue it for', async () => {
    context.current = { scope: 'system', orgId: null };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await handle('apply_audit_policy_baseline')).toBeUndefined();

    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  device: { orgId: 'org-1', siteId: 'site-1' } as null | { orgId: string; siteId: string },
  // Steps run, in order: shows the delivery is not run inside the handler (the result's transaction).
  log: [] as string[],
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.device ? [state.device] : []) }) }) }),
  },
  withDbTransactionIfHeld: vi.fn(async (fn: () => unknown) => fn()),
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../../db/schema', () => ({ devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' } }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../patchJobFinalizer', () => ({ handleInstallPatchesResult: vi.fn() }));
vi.mock('./afterStored', () => ({ afterOutcomesStored: vi.fn(async () => { state.log.push('afterStored'); }) }));
vi.mock('./brokenInstalls', () => ({ applyOutcomesToBrokenInstalls: vi.fn().mockResolvedValue([]) }));
vi.mock('./ingest', () => ({ ingestPatchOutcomes: vi.fn() }));
vi.mock('../commandQueue', () => ({ queueCommandForExecution: vi.fn() }));
vi.mock('../commandResultFollowUp', () => ({
  // Stands in for the real helper: it is the one place that runs `deliver`, after commit.
  followUpAfterCommit: vi.fn(({ label, deliver }: { label: string; deliver?: () => Promise<unknown> }) =>
    deliver ? { kind: 'afterCommit', label, run: async () => { await deliver(); } } : undefined),
}));

import { handleInstallPatchesResult } from '../patchJobFinalizer';
import { captureException } from '../sentry';
import { queueCommandForExecution } from '../commandQueue';
import { followUpAfterCommit } from '../commandResultFollowUp';
import { afterOutcomesStored } from './afterStored';
import { ingestPatchOutcomes } from './ingest';
import { handleInstallPatchesWithOutcomes, handleVerifyPackagesResult } from './resultHandlers';

const params = {
  agentId: 'agent-1', resolvedDeviceId: 'dev-1', commandId: 'cmd-1',
  command: { id: 'cmd-1', type: 'install_patches', payload: {} },
  result: { status: 'completed', stdout: '{}' },
} as never;

const stored = (fields: Record<string, unknown>) => ({
  id: 'o-1', kind: 'install', bound: true, interrupted: false, outcome: 'unverified',
  key: { provider: 'winget', packageId: 'Zoom.Zoom' }, ...fields,
});

type Run = { kind: string; run: () => Promise<void> };

describe('outcome result handlers: after-commit step', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.device = { orgId: 'org-1', siteId: 'site-1' };
    state.log = [];
    vi.mocked(ingestPatchOutcomes).mockResolvedValue([stored({})] as never);
    vi.mocked(handleInstallPatchesResult).mockResolvedValue(undefined as never);
  });

  it('runs the outcome follow-ups even when the finalizer\'s own step throws, then rethrows it', async () => {
    vi.mocked(handleInstallPatchesResult).mockResolvedValue({
      kind: 'afterCommit', label: 'restart', run: async () => { throw new Error('push failed'); },
    } as never);
    const outcome = await handleInstallPatchesWithOutcomes(params);
    expect(outcome).toMatchObject({ kind: 'afterCommit' });
    await expect((outcome as Run).run()).rejects.toThrow('push failed');
    expect(afterOutcomesStored).toHaveBeenCalledTimes(1);
  });

  it('records nothing, and says so, when the device row is gone', async () => {
    state.device = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await handleInstallPatchesWithOutcomes(params)).toBeUndefined();
    expect(ingestPatchOutcomes).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  describe('an interrupted install (§6.2): one verify_packages for those packages', () => {
    beforeEach(() => {
      vi.mocked(ingestPatchOutcomes).mockResolvedValue([
        stored({ id: 'a', interrupted: true }),
        stored({ id: 'b', interrupted: true, key: { provider: 'winget', packageId: 'Git.Git' } }),
        stored({ id: 'c', interrupted: false, key: { provider: 'winget', packageId: 'Done.App' } }),
        stored({ id: 'd', interrupted: true, bound: false, key: { provider: 'winget', packageId: 'Not.Bound' } }),
      ] as never);
    });

    it('is queued with the result (deferDelivery) and delivered only by the after-commit step', async () => {
      const deliver = vi.fn(async () => { state.log.push('deliver'); return { ok: true }; });
      vi.mocked(queueCommandForExecution).mockResolvedValue({ command: { id: 'verify-1' }, deliver } as never);

      const outcome = await handleInstallPatchesWithOutcomes(params) as Run;

      expect(queueCommandForExecution).toHaveBeenCalledTimes(1);
      expect(queueCommandForExecution).toHaveBeenCalledWith('dev-1', 'verify_packages', {
        outcomeVerification: 1,
        packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }, { provider: 'winget', packageId: 'Git.Git' }],
      }, { preferHeartbeat: false, expectedOrgId: 'org-1', deferDelivery: true });
      // Queued for no person: the sweep's verifies and this one are not re-checked against a requester.
      expect(vi.mocked(queueCommandForExecution).mock.calls[0]![3]).not.toHaveProperty('userId');
      expect(followUpAfterCommit).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-1', deliver }));
      expect(deliver).not.toHaveBeenCalled();

      await outcome.run();
      expect(state.log).toEqual(['deliver', 'afterStored']);
    });

    it('a failed delivery does not fail the result, and the alert step still runs', async () => {
      const deliver = vi.fn(async () => { throw new Error('socket gone'); });
      vi.mocked(queueCommandForExecution).mockResolvedValue({ command: { id: 'verify-1' }, deliver } as never);
      const outcome = await handleInstallPatchesWithOutcomes(params) as Run;
      await expect(outcome.run()).resolves.toBeUndefined();
      expect(afterOutcomesStored).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalled();
    });

    it('a queue that throws is reported, and the result and its alert step still go ahead', async () => {
      vi.mocked(queueCommandForExecution).mockRejectedValue(new Error('db busy'));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const outcome = await handleInstallPatchesWithOutcomes(params) as Run;
      expect(outcome).toMatchObject({ kind: 'afterCommit' });
      await outcome.run();
      expect(afterOutcomesStored).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalled();
      err.mockRestore();
    });

    it('an inactive tenant is not an error', async () => {
      vi.mocked(queueCommandForExecution).mockResolvedValue({ refusal: 'tenant_inactive', error: 'inactive' } as never);
      await handleInstallPatchesWithOutcomes(params);
      expect(captureException).not.toHaveBeenCalled();
    });

    it('a verify result never queues another verify', async () => {
      await handleVerifyPackagesResult({ ...(params as object), command: { id: 'v', type: 'verify_packages', payload: {} } } as never);
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ device: { orgId: 'org-1', siteId: 'site-1' } as null | { orgId: string; siteId: string } }));

vi.mock('../../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.device ? [state.device] : []) }) }) }),
  },
  withDbTransactionIfHeld: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../../db/schema', () => ({ devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' } }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../patchJobFinalizer', () => ({ handleInstallPatchesResult: vi.fn() }));
vi.mock('./afterStored', () => ({ afterOutcomesStored: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./brokenInstalls', () => ({ applyOutcomesToBrokenInstalls: vi.fn().mockResolvedValue([]) }));
vi.mock('./ingest', () => ({ ingestPatchOutcomes: vi.fn() }));

import { handleInstallPatchesResult } from '../patchJobFinalizer';
import { afterOutcomesStored } from './afterStored';
import { ingestPatchOutcomes } from './ingest';
import { handleInstallPatchesWithOutcomes } from './resultHandlers';

const params = {
  resolvedDeviceId: 'dev-1', commandId: 'cmd-1', command: { id: 'cmd-1', type: 'install_patches', payload: {} },
  result: { status: 'completed', stdout: '{}' },
} as never;

describe('outcome result handlers: after-commit step', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.device = { orgId: 'org-1', siteId: 'site-1' };
    vi.mocked(ingestPatchOutcomes).mockResolvedValue([{ id: 'o-1' }] as never);
  });

  it('runs the outcome follow-ups even when the finalizer\'s own step throws, then rethrows it', async () => {
    vi.mocked(handleInstallPatchesResult).mockResolvedValue({
      kind: 'afterCommit', label: 'restart', run: async () => { throw new Error('push failed'); },
    } as never);
    const outcome = await handleInstallPatchesWithOutcomes(params);
    expect(outcome).toMatchObject({ kind: 'afterCommit' });
    await expect((outcome as { run: () => Promise<void> }).run()).rejects.toThrow('push failed');
    expect(afterOutcomesStored).toHaveBeenCalledTimes(1);
  });

  it('records nothing, and says so, when the device row is gone', async () => {
    state.device = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(handleInstallPatchesResult).mockResolvedValue(undefined as never);
    expect(await handleInstallPatchesWithOutcomes(params)).toBeUndefined();
    expect(ingestPatchOutcomes).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

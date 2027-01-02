import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../eventBus', async (importOriginal) => {
  const original = await importOriginal<typeof import('../eventBus')>();
  return { ...original, publishEvent: vi.fn().mockResolvedValue('event-1') };
});
vi.mock('./alerts', () => ({
  emitAppMissingAlert: vi.fn().mockResolvedValue('raised'),
  resolveAppMissingAlert: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../patchHolds/ownFleet', () => ({ holdFromOwnFleetOutcomes: vi.fn().mockResolvedValue([]) }));

import { publishEvent } from '../eventBus';
import { emitAppMissingAlert, resolveAppMissingAlert } from './alerts';
import { holdFromOwnFleetOutcomes } from '../patchHolds/ownFleet';
import { captureException } from '../sentry';
import { afterOutcomesStored } from './afterStored';
import type { BrokenInstallChange } from './brokenInstalls';
import type { StoredOutcome } from './ingest';

const key = { provider: 'winget' as const, packageId: 'Zoom.Zoom' };

function outcome(fields: Partial<StoredOutcome>): StoredOutcome {
  return {
    id: 'o-1', kind: 'install', key, outcome: 'updated', bound: true, fromVersion: '6.3.9',
    expectedVersion: '6.4.1', actedVersion: '6.4.1', toVersion: '6.4.1', failureClass: null,
    commandId: 'cmd-1', patchJobId: null, patchId: 'patch-1', interrupted: false, rebootPending: false,
    restore: null, reportedStatus: 'installed', ...fields,
  };
}

function change(fields: Partial<BrokenInstallChange>): BrokenInstallChange {
  return {
    recordId: 'rec-1', orgId: 'org-1', deviceId: 'dev-1', key, change: 'opened', fromVersion: '6.3.9',
    failedVersion: '6.4.1', ...fields,
  };
}

const base = { orgId: 'org-1', siteId: 'site-1', deviceId: 'dev-1', commandType: 'install_patches' };

describe('afterOutcomesStored (#14129 W2a Task 7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(publishEvent).mockResolvedValue('event-1');
    vi.mocked(holdFromOwnFleetOutcomes).mockResolvedValue([]);
  });

  it('publishes one event per install row with the outcome payload', async () => {
    await afterOutcomesStored({
      ...base,
      outcomes: [
        outcome({ id: 'a', outcome: 'updated', reportedStatus: 'failed' }),
        outcome({ id: 'b', outcome: 'missing', reportedStatus: 'installed', toVersion: null, patchId: 'patch-2' }),
      ],
      changes: [],
    });
    expect(publishEvent).toHaveBeenCalledTimes(2);
    expect(publishEvent).toHaveBeenNthCalledWith(1, 'patch.installed', 'org-1', {
      deviceId: 'dev-1', patchId: 'patch-1', provider: 'winget', packageId: 'Zoom.Zoom', fromVersion: '6.3.9',
      toVersion: '6.4.1', actedVersion: '6.4.1', outcome: 'updated', commandId: 'cmd-1',
    }, 'patchOutcomes', expect.objectContaining({ siteId: 'site-1' }));
    expect(publishEvent).toHaveBeenNthCalledWith(2, 'patch.failed', 'org-1', expect.objectContaining({
      patchId: 'patch-2', outcome: 'missing', toVersion: null,
    }), 'patchOutcomes', expect.objectContaining({ siteId: 'site-1' }));
  });

  it('publishes nothing for verify, repair or restore rows, or a skipped install', async () => {
    await afterOutcomesStored({
      ...base,
      outcomes: [
        outcome({ kind: 'verify', outcome: 'unchanged', reportedStatus: null }),
        outcome({ kind: 'repair', outcome: 'updated', reportedStatus: null }),
        outcome({ kind: 'restore', outcome: 'updated', reportedStatus: null }),
        outcome({ outcome: 'unverified', reportedStatus: 'skipped' }),
      ],
      changes: [],
    });
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('an opened record publishes patch.install_broken at high priority and raises the alert', async () => {
    await afterOutcomesStored({ ...base, outcomes: [], changes: [change({ change: 'opened' })] });
    expect(publishEvent).toHaveBeenCalledWith('patch.install_broken', 'org-1', expect.objectContaining({
      deviceId: 'dev-1', brokenInstallId: 'rec-1', provider: 'winget', packageId: 'Zoom.Zoom',
      fromVersion: '6.3.9', failedVersion: '6.4.1',
    }), 'patchOutcomes', expect.objectContaining({ priority: 'high', siteId: 'site-1' }));
    expect(emitAppMissingAlert).toHaveBeenCalledWith({ recordId: 'rec-1' });
  });

  it('a record opened already restored raises no alert; a recovered one resolves its alert', async () => {
    await afterOutcomesStored({
      ...base, outcomes: [],
      changes: [change({ recordId: 'r1', change: 'opened_restored' }), change({ recordId: 'r2', change: 'recovered' })],
    });
    expect(emitAppMissingAlert).not.toHaveBeenCalled();
    expect(resolveAppMissingAlert).toHaveBeenCalledWith({ recordId: 'r2', note: expect.any(String) });
  });

  it('a throwing publish does not reject, and the rest still runs', async () => {
    vi.mocked(publishEvent).mockRejectedValue(new Error('redis down'));
    await expect(afterOutcomesStored({
      ...base, outcomes: [outcome({})], changes: [change({ change: 'opened' })],
    })).resolves.toBeUndefined();
    expect(emitAppMissingAlert).toHaveBeenCalledWith({ recordId: 'rec-1' });
  });

  it('a record opened and closed by the same result publishes no install_broken and raises no alert', async () => {
    await afterOutcomesStored({
      ...base, outcomes: [],
      changes: [change({ recordId: 'r1', change: 'opened' }), change({ recordId: 'r1', change: 'recovered' })],
    });
    expect(publishEvent).not.toHaveBeenCalledWith('patch.install_broken', expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(emitAppMissingAlert).not.toHaveBeenCalled();
  });

  it('hands every stored row to the own-fleet hold evaluation, after the events and alerts (#14133)', async () => {
    const rows = [outcome({ id: 'a', outcome: 'missing', toVersion: null }), outcome({ id: 'b', kind: 'verify', outcome: 'missing' })];
    await afterOutcomesStored({ ...base, outcomes: rows, changes: [change({ change: 'opened' })] });
    expect(holdFromOwnFleetOutcomes).toHaveBeenCalledWith({ orgId: 'org-1', deviceId: base.deviceId, outcomes: rows });
    const holdOrder = vi.mocked(holdFromOwnFleetOutcomes).mock.invocationCallOrder[0]!;
    expect(holdOrder).toBeGreaterThan(vi.mocked(emitAppMissingAlert).mock.invocationCallOrder[0]!);
  });

  it('a failing own-fleet evaluation never rejects and never costs the events or the alert (#14133)', async () => {
    vi.mocked(holdFromOwnFleetOutcomes).mockRejectedValue(new Error('db down'));
    await expect(afterOutcomesStored({
      ...base, outcomes: [outcome({ outcome: 'missing', toVersion: null })], changes: [change({ change: 'opened' })],
    })).resolves.toBeUndefined();
    expect(publishEvent).toHaveBeenCalledWith('patch.failed', 'org-1', expect.anything(), 'patchOutcomes', expect.anything());
    expect(emitAppMissingAlert).toHaveBeenCalledWith({ recordId: 'rec-1' });
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), undefined, expect.objectContaining({
      errorId: 'patch-own-fleet-hold-backstop',
    }));
  });
});

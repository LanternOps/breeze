import { describe, expect, it, vi } from 'vitest';

const dbm = vi.hoisted(() => ({
  rows: [] as unknown[],
  hasContext: false,
  orgContexts: [] as unknown[],
  systemContexts: 0,
}));

vi.mock('../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => dbm.rows }) }) }),
  },
  hasDbAccessContext: () => dbm.hasContext,
  withDbAccessContext: async (ctx: unknown, fn: () => Promise<unknown>) => {
    dbm.orgContexts.push(ctx);
    return fn();
  },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    dbm.systemContexts += 1;
    return fn();
  },
}));

import { assertHypervCheckpointDeliverable, loadDeviceHypervCheckpointCapability } from './hypervCheckpointDelivery';
import { HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupWriteHelperGate';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE } from './backupHelperProtocols';
import {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  type DeliveryRefreshContext,
} from './commandDeliveryRefusal';

const checkpointBackup = { vmName: 'vm-a', jobId: 'job-1', provider: 's3', backupMethod: 'checkpoint' };
const checkpointRestore = { snapshotId: 's-1', backupKind: 'hyperv_checkpoint' };

function ctx(overrides: Partial<DeliveryRefreshContext> = {}): DeliveryRefreshContext {
  return { commandId: 'cmd-1', deviceId: 'dev-1', type: 'hyperv_backup', claimedAt: null, ...overrides };
}

function deps(stored: number | null | undefined) {
  return {
    loadStoredCapability: vi.fn(async () => stored),
    record: vi.fn(),
  };
}

describe('assertHypervCheckpointDeliverable (#13125 W05a)', () => {
  it('delivers when the carrying beat reports 1', async () => {
    const d = deps(0);
    await expect(
      assertHypervCheckpointDeliverable(checkpointBackup, ctx({ reportedBackupHypervCheckpointProtocolVersion: 1 }), d),
    ).resolves.toBeUndefined();
    expect(d.loadStoredCapability).not.toHaveBeenCalled();
    expect(d.record).not.toHaveBeenCalled();
  });

  it('defers delivery when the carrying beat reports null', async () => {
    const d = deps(1);
    const p = assertHypervCheckpointDeliverable(checkpointBackup, ctx({ reportedBackupHypervCheckpointProtocolVersion: null }), d);
    await expect(p).rejects.toBeInstanceOf(CommandDeliveryDeferredError);
    await expect(p).rejects.toThrow(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
    expect(d.loadStoredCapability).not.toHaveBeenCalled();
    expect(d.record).toHaveBeenCalledWith('deferred', 'helper_unreported');
  });

  it('refuses delivery after a downgrade beat', async () => {
    const d = deps(1);
    const p = assertHypervCheckpointDeliverable(checkpointBackup, ctx({ reportedBackupHypervCheckpointProtocolVersion: 0 }), d);
    await expect(p).rejects.toBeInstanceOf(CommandDeliveryRefusedError);
    await expect(p).rejects.toThrow(HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE);
    expect(d.record).toHaveBeenCalledWith('refused', 'helper_checkpoint_unsupported');
  });

  it('refuses a hyperv_restore of a hyperv_checkpoint snapshot after a downgrade beat', async () => {
    const d = deps(1);
    await expect(
      assertHypervCheckpointDeliverable(
        checkpointRestore,
        ctx({ type: 'hyperv_restore', reportedBackupHypervCheckpointProtocolVersion: 0 }),
        d,
      ),
    ).rejects.toBeInstanceOf(CommandDeliveryRefusedError);
  });

  describe('falls back to the stored value when the context has no report', () => {
    it('stored 1 -> delivers', async () => {
      const d = deps(1);
      await expect(assertHypervCheckpointDeliverable(checkpointBackup, ctx(), d)).resolves.toBeUndefined();
      expect(d.loadStoredCapability).toHaveBeenCalledWith('dev-1');
    });

    it('stored NULL -> defers', async () => {
      const d = deps(null);
      await expect(assertHypervCheckpointDeliverable(checkpointBackup, ctx(), d)).rejects.toBeInstanceOf(
        CommandDeliveryDeferredError,
      );
      expect(d.record).toHaveBeenCalledWith('deferred', 'helper_unreported');
    });

    it('stored 0 -> refuses', async () => {
      const d = deps(0);
      await expect(assertHypervCheckpointDeliverable(checkpointBackup, ctx(), d)).rejects.toBeInstanceOf(
        CommandDeliveryRefusedError,
      );
      expect(d.record).toHaveBeenCalledWith('refused', 'helper_checkpoint_unsupported');
    });

    it('device not found -> refuses (no value at all reads as 0)', async () => {
      const d = deps(undefined);
      await expect(assertHypervCheckpointDeliverable(checkpointBackup, ctx(), d)).rejects.toBeInstanceOf(
        CommandDeliveryRefusedError,
      );
    });
  });

  it('ignores non-checkpoint payloads', async () => {
    const d = deps(0);
    for (const [type, payload] of [
      ['hyperv_backup', { vmName: 'vm-a', provider: 's3' }],
      ['hyperv_backup', { vmName: 'vm-a', backupMethod: 'export' }],
      ['hyperv_restore', { snapshotId: 's-1', backupKind: 'hyperv_export' }],
      ['hyperv_restore', { snapshotId: 's-1' }],
      ['backup_run', { backupMethod: 'checkpoint' }],
    ] as const) {
      await expect(
        assertHypervCheckpointDeliverable(payload, ctx({ type, reportedBackupHypervCheckpointProtocolVersion: 0 }), d),
      ).resolves.toBeUndefined();
    }
    expect(d.loadStoredCapability).not.toHaveBeenCalled();
    expect(d.record).not.toHaveBeenCalled();
  });
});

describe('loadDeviceHypervCheckpointCapability (#13125 W05a)', () => {
  function reset(rows: unknown[], hasContext = false) {
    dbm.rows = rows;
    dbm.hasContext = hasContext;
    dbm.orgContexts = [];
    dbm.systemContexts = 0;
  }

  it('reads a stored NULL as not reported (null), never as missing', async () => {
    reset([{ capability: null }]);
    await expect(loadDeviceHypervCheckpointCapability('dev-1')).resolves.toBeNull();
  });

  it('reads a stored value as it is', async () => {
    reset([{ capability: 1 }]);
    await expect(loadDeviceHypervCheckpointCapability('dev-1')).resolves.toBe(1);
  });

  it('reads a missing device as undefined (refused, never deferred forever)', async () => {
    reset([]);
    await expect(loadDeviceHypervCheckpointCapability('dev-1')).resolves.toBeUndefined();
  });

  it('joins a held context, else reads in the given org, else in a system context', async () => {
    reset([{ capability: 1 }], true);
    await loadDeviceHypervCheckpointCapability('dev-1', 'org-1');
    expect(dbm.orgContexts).toEqual([]);
    expect(dbm.systemContexts).toBe(0);

    reset([{ capability: 1 }]);
    await loadDeviceHypervCheckpointCapability('dev-1', 'org-1');
    expect(dbm.orgContexts).toEqual([expect.objectContaining({ scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'] })]);
    expect(dbm.systemContexts).toBe(0);

    reset([{ capability: 1 }]);
    await loadDeviceHypervCheckpointCapability('dev-1');
    expect(dbm.orgContexts).toEqual([]);
    expect(dbm.systemContexts).toBe(1);
  });
});

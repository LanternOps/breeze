import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ devices: [] as Array<Record<string, unknown>> }));
vi.mock('../db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => rows.devices }) }) },
}));

import { snapshotVmRestoreRefusal } from './vmRestoreEligibility';

const enrolled = new Date('2026-01-10T00:00:00Z');
const later = new Date('2026-06-01T00:00:00Z');
const device = (osType: string, over: Record<string, unknown> = {}) => ({
  id: 'device-1', osType, createdAt: enrolled, enrolledAt: enrolled, installEnrolledAt: enrolled, incarnationStartedAt: null, ...over,
});
const backup = (over: Record<string, unknown> = {}) => ({
  deviceId: 'device-1', jobId: null, backupType: 'file', timestamp: new Date('2026-03-01T00:00:00Z'), ...over,
});

describe('snapshotVmRestoreRefusal, the system of the backup', () => {
  beforeEach(() => {
    rows.devices = [];
  });

  it.each(['macos', 'linux'])('refuses the files of a %s device', async (osType) => {
    rows.devices = [device(osType)];
    expect(await snapshotVmRestoreRefusal(backup(), 'hyperv')).toMatchObject({ reason: 'platform' });
  });

  it('allows the files of a Windows device and of a device that is not found', async () => {
    rows.devices = [device('windows')];
    expect(await snapshotVmRestoreRefusal(backup(), 'hyperv')).toBeNull();
    rows.devices = [];
    expect(await snapshotVmRestoreRefusal(backup(), 'hyperv')).toBeNull();
  });

  it.each([
    ['enrolled again', { installEnrolledAt: later }],
    ['reattached', { incarnationStartedAt: later }],
  ])('allows a backup from before the device was %s: its present system says nothing about it', async (_how, install) => {
    rows.devices = [device('linux', install)];
    expect(await snapshotVmRestoreRefusal(backup(), 'hyperv')).toBeNull();
    expect(await snapshotVmRestoreRefusal(backup({ timestamp: new Date('2026-07-01T00:00:00Z') }), 'hyperv')).toMatchObject({ reason: 'platform' });
  });

  it('believes the recorded system state before the device', async () => {
    rows.devices = [device('linux')];
    expect(await snapshotVmRestoreRefusal(backup({ backupType: 'system_image', systemStateManifest: { platform: 'windows' } }), 'hyperv')).toBeNull();
    rows.devices = [device('windows')];
    expect(await snapshotVmRestoreRefusal(backup({ backupType: 'system_image', systemStateManifest: { platform: 'linux' } }), 'hyperv')).toMatchObject({ reason: 'platform' });
  });
});

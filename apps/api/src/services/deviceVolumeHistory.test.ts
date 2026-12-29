import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {}, withDbTransaction: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { normalizeScanPath } from '@breeze/shared';
import type { DiskReport } from './inventoryChildSync';
import { gbToBytes, selectRecordableVolumes, utcDay } from './deviceVolumeHistory';

function disk(mountPoint: string, extra: Partial<DiskReport> = {}): DiskReport {
  return { mountPoint, totalGb: 100, usedGb: 40, freeGb: 60, usedPercent: 40, ...extra };
}

const mounts = (volumes: ReturnType<typeof selectRecordableVolumes>) => volumes.map((v) => v.mountPoint);

describe('gbToBytes', () => {
  it('rounds GiB to whole bytes', () => {
    expect(gbToBytes(476.9)).toBe(Math.round(476.9 * 2 ** 30));
    expect(gbToBytes(0)).toBe(0);
  });
});

describe('utcDay', () => {
  it('is the UTC calendar day', () => {
    expect(utcDay(new Date('2026-12-03T23:59:59.999Z'))).toBe('2026-12-03');
    expect(utcDay(new Date('2026-12-04T00:00:00.000Z'))).toBe('2026-12-04');
  });
});

describe('selectRecordableVolumes', () => {
  it('keeps fixed local volumes and drops network, container and image mounts', () => {
    const linux = selectRecordableVolumes([
      disk('/', { fsType: 'ext4', device: '/dev/sda1' }),
      disk('/mnt/nas', { fsType: 'nfs', device: 'nas:/export' }),
      disk('/mnt/share', { fsType: 'cifs', device: '//srv/share' }),
      disk('/var/lib/docker/overlay2/x', { fsType: 'overlay', device: 'overlay' }),
      disk('/mnt/gdrive', { fsType: 'fuse.rclone', device: 'gdrive:' }),
    ], 'linux');
    expect(mounts(linux)).toEqual(['/']);

    const windows = selectRecordableVolumes([
      disk('\\\\server\\share', { fsType: 'NTFS' }),
      disk('C:\\', { fsType: 'NTFS' }),
    ], 'windows');
    expect(mounts(windows)).toEqual(['C:\\']);
  });

  it('merges mount points that normalize to one key', () => {
    const volumes = selectRecordableVolumes([disk('C:\\'), disk('c:/')], 'windows');
    expect(volumes).toHaveLength(1);
    expect(volumes[0]!.volumeKey).toBe(normalizeScanPath('windows', 'C:\\'));
    expect(volumes[0]!.mountPoint).toBe('C:\\');
  });

  it('keeps one volume per backing device', () => {
    const report: DiskReport[] = [];
    for (let i = 0; i < 227; i++) report.push(disk(`/srv/bind/${i}`, { fsType: 'btrfs', device: '/dev/sda1' }));
    report.push(disk('/', { fsType: 'btrfs', device: '/dev/sda1', isOsVolume: true }));
    report.push(disk('/data', { fsType: 'ext4', device: '/dev/sdb1' }));
    const volumes = selectRecordableVolumes(report, 'linux');
    expect(mounts(volumes)).toEqual(['/', '/data']);
  });

  it('prefers the shortest mount point when no volume is flagged', () => {
    const volumes = selectRecordableVolumes([
      disk('/srv/a/b', { device: '/dev/sdc1' }),
      disk('/srv', { device: '/dev/sdc1' }),
    ], 'linux');
    expect(mounts(volumes)).toEqual(['/srv']);
  });

  it('never merges volumes with an empty backing device', () => {
    const volumes = selectRecordableVolumes([
      disk('/a', { device: '' }),
      disk('/b', { device: '   ' }),
    ], 'linux');
    expect(mounts(volumes).sort()).toEqual(['/a', '/b']);
    expect(volumes.every((v) => v.backingDevice === null)).toBe(true);
  });

  it('caps at 24 with the OS volume first', () => {
    const report: DiskReport[] = [];
    for (let i = 0; i < 29; i++) report.push(disk(`/vol${String(i).padStart(2, '0')}`, { device: `/dev/sd${i}` }));
    report.push(disk('/zz-root', { device: '/dev/os', isOsVolume: true }));
    const volumes = selectRecordableVolumes(report, 'linux');
    expect(volumes).toHaveLength(24);
    expect(volumes[0]!.mountPoint).toBe('/zz-root');
    expect(volumes[0]!.isOsVolume).toBe(true);
  });

  const badCases: Array<[string, Partial<DiskReport> & { mountPoint?: string }]> = [
    ['totalGb NaN', { totalGb: Number.NaN }],
    ['totalGb 0', { totalGb: 0 }],
    ['totalGb -1', { totalGb: -1 }],
    ['totalGb Infinity', { totalGb: Number.POSITIVE_INFINITY }],
    ['usedGb -1', { usedGb: -1 }],
    ['usedGb NaN', { usedGb: Number.NaN }],
    ['freeGb -1', { freeGb: -1 }],
    ['freeGb NaN', { freeGb: Number.NaN }],
    ['freeGb above totalGb', { freeGb: 101 }],
    ['usedGb above totalGb', { usedGb: 101 }],
    ['a 256-character mount point', { mountPoint: `/${'m'.repeat(255)}` }],
    ['a 51-character fsType', { fsType: 'f'.repeat(51) }],
    ['a 256-character backing device', { device: `/dev/${'d'.repeat(251)}` }],
    // Past Number.MAX_SAFE_INTEGER bytes (and near bigint's range): one such
    // volume must not fail the whole device's insert.
    ['totalGb beyond any real disk', { totalGb: 1e10, usedGb: 1, freeGb: 1 }],
    // Postgres refuses NUL in text; same reason.
    ['a NUL in the mount point', { mountPoint: '/bad\u0000x' }],
    ['a NUL in fsType', { fsType: 'ext\u00004' }],
    ['a NUL in the backing device', { device: '/dev/\u0000sda' }],
  ];
  it.each(badCases)('skips a volume with unusable numbers or fields: %s', (_label, bad) => {
    const { mountPoint = '/bad', ...rest } = bad;
    const volumes = selectRecordableVolumes([
      disk(mountPoint, { device: '/dev/bad', ...rest }),
      disk('/good', { device: '/dev/good' }),
    ], 'linux');
    expect(mounts(volumes)).toEqual(['/good']);
  });

  it('returns nothing for an empty report or one with only network mounts', () => {
    expect(selectRecordableVolumes([], 'linux')).toEqual([]);
    expect(selectRecordableVolumes([
      disk('/mnt/nas', { fsType: 'nfs4' }),
      disk('/mnt/smb', { fsType: 'smbfs' }),
    ], 'macos')).toEqual([]);
    expect(selectRecordableVolumes([disk('\\\\nas\\backup')], 'windows')).toEqual([]);
  });

  it('converts sizes to bytes and trims reported attributes', () => {
    const [volume] = selectRecordableVolumes([
      disk('/', { totalGb: 238.47, usedGb: 187.2, freeGb: 51.27, fsType: ' apfs ', device: ' disk3s5 ' }),
    ], 'macos');
    expect(volume).toEqual({
      volumeKey: normalizeScanPath('macos', '/'),
      mountPoint: '/',
      fsType: 'apfs',
      backingDevice: 'disk3s5',
      isOsVolume: null,
      totalBytes: gbToBytes(238.47),
      usedBytes: gbToBytes(187.2),
      freeBytes: gbToBytes(51.27),
    });
  });
});

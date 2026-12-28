import { describe, expect, it } from 'vitest';
import { vmRestoreRefusal } from './vmRestoreEligibility';

describe('vmRestoreRefusal', () => {
  it.each([
    ['a SQL Server backup by type', { backupType: 'database' }, 'database'],
    ['a SQL Server full backup by kind', { backupType: 'file', backupKind: 'mssql_database' }, 'database'],
    ['a SQL Server log or differential backup by kind', { backupKind: 'mssql_backup' }, 'database'],
    ['a Hyper-V export by type', { backupType: 'application' }, 'virtual_machine'],
    ['a Hyper-V export by kind', { backupKind: 'hyperv_export' }, 'virtual_machine'],
    ['a Hyper-V checkpoint by kind', { backupKind: 'hyperv_checkpoint' }, 'virtual_machine'],
    ['the system state without the files of the machine', { backupType: 'system_image', layoutPlatform: 'windows', systemStateOnly: true }, 'system_state'],
  ] as const)('refuses %s for every engine', (_name, source, reason) => {
    for (const engine of ['hyperv', 'rebuild'] as const) {
      expect(vmRestoreRefusal(source, engine)).toMatchObject({ code: 'snapshot_not_vm_restorable', reason });
    }
  });

  it.each([
    ['no recorded type (older rows are file backups)', {}],
    ['a null type', { backupType: null, backupKind: null }],
    ['a file backup', { backupType: 'file' }],
    ['a system image', { backupType: 'system_image' }],
    ['a system image with a Windows layout', { backupType: 'system_image', layoutPlatform: 'windows' }],
  ])('allows %s', (_name, source) => {
    expect(vmRestoreRefusal(source, 'hyperv')).toBeNull();
    expect(vmRestoreRefusal(source, 'rebuild')).toBeNull();
  });

  it('refuses a Linux system for the Hyper-V engine, which writes a Windows disk, and leaves it to the rebuild engine', () => {
    const linux = { backupType: 'system_image', layoutPlatform: 'linux' };
    expect(vmRestoreRefusal(linux, 'hyperv')).toMatchObject({ code: 'snapshot_not_vm_restorable', reason: 'platform' });
    expect(vmRestoreRefusal(linux, 'rebuild')).toBeNull();
  });

  it.each(['macos', 'linux'])('refuses a file backup of a %s device for the Hyper-V engine', (deviceOs) => {
    expect(vmRestoreRefusal({ backupType: 'file', deviceOs }, 'hyperv')).toMatchObject({ code: 'snapshot_not_vm_restorable', reason: 'platform' });
  });

  it('allows the backup of a Windows device, of an unknown one, and one that records a Windows layout itself', () => {
    expect(vmRestoreRefusal({ backupType: 'file', deviceOs: 'windows' }, 'hyperv')).toBeNull();
    expect(vmRestoreRefusal({ backupType: 'file', deviceOs: null }, 'hyperv')).toBeNull();
    // The device was set up again with another system after this backup.
    expect(vmRestoreRefusal({ backupType: 'system_image', layoutPlatform: 'windows', deviceOs: 'linux' }, 'hyperv')).toBeNull();
  });
});

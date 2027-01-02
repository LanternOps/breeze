import { describe, expect, it } from 'vitest';
import { policyCoversSelection, selectionKey, snapshotSelection, type BackupPolicyContents, type SnapshotSelectionRow } from './backupSelection';

const row = (extra: Partial<SnapshotSelectionRow> = {}): SnapshotSelectionRow => ({
  deviceId: 'device', configId: 'config', jobConfigId: 'config', backupMode: 'file', onDemand: false,
  snapshotBackupType: 'file', jobBackupType: 'file', hasSystemState: false, contents: null, ...extra,
});
const none = { kind: null, instance: null, database: null, subtype: null, vmName: null };
const database = (name: string, subtype = 'full', instance = 'MSSQLSERVER') =>
  ({ contents: { ...none, kind: 'mssql_database', instance, database: name, subtype }, snapshotBackupType: 'database' });
const machine = (vmName: string | null, kind = 'hyperv_export') => ({ contents: { ...none, kind, vmName }, snapshotBackupType: 'application' });
const key = (extra: Partial<SnapshotSelectionRow>) => {
  const selection = snapshotSelection(row(extra));
  return selection && selectionKey(selection);
};

describe('the selection a snapshot is a backup of', () => {
  it.each<[string, Partial<SnapshotSelectionRow>]>([
    ['a backup started by hand', { onDemand: true }],
    ['a snapshot without a configuration', { configId: null }],
    ['a snapshot of another configuration than its job', { jobConfigId: 'other' }],
    ['a database backup that does not name its database', { backupMode: null, snapshotBackupType: 'database' }],
    ['the same, known only from its job', { backupMode: null, jobBackupType: 'application' }],
    ['a database mode without contents', { backupMode: 'mssql' }],
    ['a machine without a name', { backupMode: 'hyperv', ...machine(null) }],
    ['a differential backup', { backupMode: 'mssql', ...database('A', 'differential') }],
    ['a log backup', { backupMode: null, ...database('A', 'log') }],
    ['contents of another mode', { backupMode: 'file', ...database('A') }],
    ['contents of an unknown kind', { backupMode: null, contents: { ...none, kind: 'something_new' } }],
  ])('%s: none', (_label, extra) => {
    expect(snapshotSelection(row(extra))).toBeNull();
  });

  it('is the same with and without the mode on the job', () => {
    expect(key({ backupMode: null })).toBe(key({}));
    expect(key({ backupMode: null, hasSystemState: true })).toBe(key({ backupMode: 'system_image' }));
    expect(key({ backupMode: null, snapshotBackupType: 'system_image' })).toBe(key({ backupMode: 'system_image' }));
    expect(key({ backupMode: null, ...database('A') })).toBe(key({ backupMode: 'mssql', ...database('A') }));
    expect(key({ backupMode: null, ...machine('dc') })).toBe(key({ backupMode: 'hyperv', ...machine('dc', 'hyperv_checkpoint') }));
  });

  it('differs by device, configuration, mode, instance, database and machine', () => {
    const keys = [
      {}, { deviceId: 'other' }, { configId: 'other', jobConfigId: 'other' }, { backupMode: 'system_image' as const },
      { backupMode: null, ...database('A') }, { backupMode: null, ...database('a') }, { backupMode: null, ...database('A', 'full', 'SQLEXPRESS') },
      { backupMode: null, ...machine('A') }, { backupMode: null, ...machine('B') },
    ].map(key);
    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('whether a policy covers a selection', () => {
  const profile: BackupPolicyContents = { configId: 'config', profileId: 'profile', settings: { backupMode: 'hyperv', targets: {} },
    profileSelections: { file: { enabled: true, paths: ['C:'] }, system_image: { enabled: false }, mssql: { enabled: true, excludeDatabases: ['Old'] } } };
  const custom: BackupPolicyContents = { ...profile, profileId: null, profileSelections: null, settings: { backupMode: 'hyperv', targets: { excludeVms: ['old'] } } };
  const image = { backupMode: 'system_image' as const };

  it.each<[string, BackupPolicyContents, Partial<SnapshotSelectionRow>, boolean]>([
    ['a mode of its profile', profile, {}, true],
    ['the same, of a job without a mode', profile, { backupMode: null }, true],
    ['a mode that is off', profile, image, false],
    ['a mode it does not have', profile, machine('dc'), false],
    ['a database', profile, { backupMode: null, ...database('App') }, true],
    ['a database left out', profile, { backupMode: null, ...database('Old') }, false],
    ['another destination', { ...profile, configId: 'other' }, {}, false],
    ['no destination that can be resolved', { ...profile, configId: null }, {}, true],
    ['the same, with the mode off', { ...profile, configId: null }, image, false],
    ['a profile that cannot be read', { ...profile, profileSelections: null }, {}, true],
    ['the same, to another destination', { ...profile, profileSelections: null, configId: 'other' }, {}, false],
    ['a profile with nothing in it', { ...profile, profileSelections: {} }, {}, false],
    ['a machine of a custom selection', custom, { backupMode: null, ...machine('dc') }, true],
    ['a machine left out of it', custom, { backupMode: null, ...machine('old') }, false],
    ['another mode than the custom one', custom, {}, false],
    ['files, of a custom selection without settings', { ...custom, settings: null }, {}, true],
  ])('%s', (_label, policy, snapshot, covers) => {
    const mode = 'contents' in snapshot && !('backupMode' in snapshot) ? { backupMode: null } : {};
    expect(policyCoversSelection(policy, snapshotSelection(row({ ...snapshot, ...mode }))!)).toBe(covers);
  });
});

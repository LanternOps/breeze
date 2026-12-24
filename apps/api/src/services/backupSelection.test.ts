import { describe, expect, it } from 'vitest';
import { policyRunsSelection, policyUnresolved, selectionKey, snapshotSelection, type BackupPolicyInForce, type SnapshotSelectionRow } from './backupSelection';

const row = (extra: Partial<SnapshotSelectionRow> = {}): SnapshotSelectionRow => ({
  deviceId: 'device', configId: 'config', jobConfigId: 'config', featureLinkId: 'link', backupMode: 'file', onDemand: false,
  snapshotBackupType: 'file', jobBackupType: 'file', contents: null, ...extra,
});
const none = { kind: null, instance: null, database: null, subtype: null, vmName: null };
const database = (name: string, subtype = 'full', instance = 'MSSQLSERVER') =>
  ({ contents: { ...none, kind: 'mssql_database', instance, database: name, subtype }, snapshotBackupType: 'database' });
const machine = (vmName: string | null, kind = 'hyperv_export') => ({ contents: { ...none, kind, vmName }, snapshotBackupType: 'application' });
const key = (extra: Partial<SnapshotSelectionRow>) => {
  const selection = snapshotSelection(row(extra));
  return selection && selectionKey(selection);
};

describe('the selection a snapshot belongs to', () => {
  it.each<[string, Partial<SnapshotSelectionRow>]>([
    ['a backup started by hand', { onDemand: true }],
    ['a backup without a policy link', { featureLinkId: null }],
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

  it('is the same with and without the mode on the job of a database or machine', () => {
    expect(key({ backupMode: null, ...database('A') })).toBe(key({ backupMode: 'mssql', ...database('A') }));
    expect(key({ backupMode: null, ...machine('dc') })).toBe(key({ backupMode: 'hyperv', ...machine('dc', 'hyperv_checkpoint') }));
  });

  it('differs by device, configuration, link, mode, instance, database and machine', () => {
    const keys = [
      {}, { deviceId: 'other' }, { configId: 'other', jobConfigId: 'other' }, { featureLinkId: 'other' }, { backupMode: null }, { backupMode: 'system_image' as const },
      { backupMode: null, ...database('A') }, { backupMode: null, ...database('a') }, { backupMode: null, ...database('A', 'full', 'SQLEXPRESS') },
      { backupMode: null, ...machine('A') }, { backupMode: null, ...machine('B') },
    ].map(key);
    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('whether the policy in force runs a selection', () => {
  const profile: BackupPolicyInForce = {
    featureLinkId: 'link', configId: 'config', selectionError: null, settings: { backupMode: 'file', targets: {} },
    selectionSpecs: [{ backupMode: 'file', targets: {} }, { backupMode: 'mssql', targets: { excludeDatabases: ['Old'] } }],
  };
  const custom: BackupPolicyInForce = { ...profile, selectionSpecs: null, settings: { backupMode: 'hyperv', targets: { excludeVms: ['old'] } } };
  const file = row();
  const legacy = row({ backupMode: null });

  it.each<[string, BackupPolicyInForce | null, SnapshotSelectionRow, boolean]>([
    ['its mode', profile, file, true],
    ['a mode it does not have', profile, row({ backupMode: 'system_image' }), false],
    ['a job without a mode, of a profile', profile, legacy, false],
    ['a job without a mode, of a custom selection', custom, legacy, true],
    ['a database', profile, row({ backupMode: null, ...database('App') }), true],
    ['a database left out', profile, row({ backupMode: null, ...database('Old') }), false],
    ['a machine of a profile without Hyper-V', profile, row({ backupMode: null, ...machine('dc') }), false],
    ['a machine of a custom selection', custom, row({ backupMode: null, ...machine('dc') }), true],
    ['a machine left out of it', custom, row({ backupMode: null, ...machine('old') }), false],
    ['a database of a custom selection for machines', custom, row({ backupMode: null, ...database('App') }), false],
    ['no policy', null, file, false],
    ['another link', { ...profile, featureLinkId: 'other' }, file, false],
    ['another destination', { ...profile, configId: 'other' }, file, false],
    ['a profile that cannot be read', { ...profile, selectionSpecs: null, selectionError: 'broken' }, legacy, false],
  ])('%s', (_label, policy, snapshot, runs) => {
    expect(policyRunsSelection(policy, snapshotSelection(snapshot)!)).toBe(runs);
  });

  it('tells a fault of the selection\'s own policy from a change', () => {
    const own = { featureLinkId: 'link' };
    expect(policyUnresolved({ ...profile, selectionError: 'broken' }, own)).toBe(true);
    expect(policyUnresolved({ ...profile, configId: null }, own)).toBe(true);
    expect(policyUnresolved(profile, own)).toBe(false);
    expect(policyUnresolved({ ...profile, featureLinkId: 'other', configId: null }, own)).toBe(false);
    expect(policyUnresolved(null, own)).toBe(false);
  });
});

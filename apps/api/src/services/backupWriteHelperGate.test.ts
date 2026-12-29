import { describe, expect, it } from 'vitest';
import {
  BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE,
  BACKUP_WRITE_GATED_COMMAND_TYPES,
  MIN_BACKUP_WRITE_PROTOCOL_VERSION,
  backupWriteHelperRefusal,
  isBackupWriteHelperUpdateRequiredError,
  HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
  MIN_HYPERV_STAGING_DIR_PROTOCOL_VERSION,
  hypervStagingHelperRefusal,
  isHypervStagingHelperUpdateRequiredError,
  HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
  MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION,
  hypervCheckpointHelperRefusal,
  isHypervCheckpointHelperUpdateRequiredError,
  isHypervCheckpointPayload,
} from './backupWriteHelperGate';
import { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupReadHelperGate';

const s3Write = { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: 'o' } };

describe('backupWriteHelperRefusal', () => {
  it('gates exactly the three backup types that write to a storage destination', () => {
    expect([...BACKUP_WRITE_GATED_COMMAND_TYPES].sort()).toEqual(['backup_run', 'hyperv_backup', 'mssql_backup']);
    expect(MIN_BACKUP_WRITE_PROTOCOL_VERSION).toBe(1);
  });

  it.each(BACKUP_WRITE_GATED_COMMAND_TYPES)('refuses %s to a helper below the brokered write protocol', (type) => {
    expect(backupWriteHelperRefusal(type, s3Write, 0)).toBe(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE);
    expect(backupWriteHelperRefusal(type, s3Write, undefined)).toBe(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE);
  });

  it.each(BACKUP_WRITE_GATED_COMMAND_TYPES)(
    'does not refuse %s for a device that has not reported its helper yet (the backup waits for the report)',
    (type) => {
      expect(backupWriteHelperRefusal(type, s3Write, null)).toBeNull();
    },
  );

  it.each(BACKUP_WRITE_GATED_COMMAND_TYPES)('allows %s to a helper that supports brokered writes', (type) => {
    expect(backupWriteHelperRefusal(type, s3Write, 1)).toBeNull();
    expect(backupWriteHelperRefusal(type, s3Write, 2)).toBeNull();
  });

  it('allows a local destination to any helper: it is a path the device reaches, not a credential', () => {
    for (const type of BACKUP_WRITE_GATED_COMMAND_TYPES) {
      expect(backupWriteHelperRefusal(type, { ...s3Write, provider: 'local' }, 0)).toBeNull();
    }
  });

  it('refuses a payload that names no provider (never assumed local)', () => {
    expect(backupWriteHelperRefusal('mssql_backup', { jobId: 'job-1' }, 0)).toBe(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE);
    expect(backupWriteHelperRefusal('mssql_backup', null, 0)).toBe(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE);
  });

  it.each(['backup_restore', 'backup_verify', 'vault_sync', 'backup_stop', 'script'])(
    'does not gate %s, which does not write to a storage destination',
    (type) => {
      expect(backupWriteHelperRefusal(type, s3Write, 0)).toBeNull();
    },
  );

  it('recognises its own message and nothing else', () => {
    expect(isBackupWriteHelperUpdateRequiredError(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE)).toBe(true);
    expect(isBackupWriteHelperUpdateRequiredError(BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE)).toBe(false);
    expect(isBackupWriteHelperUpdateRequiredError('Device is offline, cannot execute command')).toBe(false);
    expect(isBackupWriteHelperUpdateRequiredError(null)).toBe(false);
  });

  it('uses the operator message verbatim', () => {
    expect(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE).toBe(
      'Update the Breeze agent on this device, then try again. Backups now require secure storage access, '
        + 'and the backup component on this device has not reported support for it.',
    );
  });
});

describe('hypervStagingHelperRefusal (#13128)', () => {
  const staged = { vmName: 'vm-a', stagingDir: 'D:\\S', provider: 's3' };
  const msg = HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE;

  it('needs write protocol 2', () => {
    expect(MIN_HYPERV_STAGING_DIR_PROTOCOL_VERSION).toBe(2);
  });

  it.each([
    ['hyperv_backup', staged, 1, msg],
    ['hyperv_backup', staged, 0, msg],
    ['hyperv_backup', staged, undefined, msg],
    ['hyperv_backup', staged, 2, null],
    ['hyperv_backup', staged, 3, null],
    ['hyperv_backup', staged, null, null],
    ['hyperv_backup', { vmName: 'vm-a' }, 1, null],
    ['hyperv_backup', { vmName: 'vm-a', stagingDir: '' }, 1, null],
    ['hyperv_backup', { ...staged, provider: 'local' }, 1, msg],
    ['hyperv_restore', { snapshotId: 's', stagingDir: 'D:\\S' }, 1, msg],
    ['hyperv_restore', { snapshotId: 's', stagingDir: 'D:\\S' }, 2, null],
    ['backup_run', staged, 1, null],
    ['mssql_backup', staged, 1, null],
  ] as const)('%s %j at protocol %p -> %p', (type, payload, protocol, expected) => {
    expect(hypervStagingHelperRefusal(type, payload, protocol)).toBe(expected);
  });

  it('ignores a non-object payload', () => {
    expect(hypervStagingHelperRefusal('hyperv_backup', null, 1)).toBeNull();
    expect(hypervStagingHelperRefusal('hyperv_backup', 'D:\\S', 1)).toBeNull();
  });

  it('recognises its own message and nothing else', () => {
    expect(isHypervStagingHelperUpdateRequiredError(msg)).toBe(true);
    expect(isHypervStagingHelperUpdateRequiredError(BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE)).toBe(false);
    expect(isHypervStagingHelperUpdateRequiredError(null)).toBe(false);
  });

  it('uses the operator message verbatim', () => {
    expect(msg).toBe(
      "Update the Breeze agent on this device, then try again. This device's backup policy sets a Hyper-V staging location, "
        + 'and the backup component on this device does not support it yet, so it would stage on the system drive instead.',
    );
  });
});

describe('hypervCheckpointHelperRefusal (#13125 W05a)', () => {
  const msg = HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE;
  const backup = { vmName: 'vm-a', jobId: 'job-1', provider: 's3', backupMethod: 'checkpoint' };
  const restore = { snapshotId: 's', backupKind: 'hyperv_checkpoint' };

  it('needs checkpoint capability 1', () => {
    expect(MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION).toBe(1);
  });

  it.each([
    ['hyperv_backup', backup, 0, msg],
    ['hyperv_backup', backup, undefined, msg],
    ['hyperv_backup', backup, 1, null],
    ['hyperv_backup', backup, null, null],
    ['hyperv_backup', { ...backup, backupMethod: 'export' }, 0, null],
    ['hyperv_backup', { vmName: 'vm-a', provider: 's3' }, 0, null],
    ['hyperv_restore', restore, 0, msg],
    ['hyperv_restore', restore, undefined, msg],
    ['hyperv_restore', restore, 1, null],
    ['hyperv_restore', restore, null, null],
    ['hyperv_restore', { snapshotId: 's', backupKind: 'hyperv_export' }, 0, null],
    ['hyperv_restore', { snapshotId: 's' }, 0, null],
    // The method belongs to backups and the kind to restores: neither field
    // gates the other command.
    ['hyperv_restore', { snapshotId: 's', backupMethod: 'checkpoint' }, 0, null],
    ['hyperv_backup', { vmName: 'vm-a', backupKind: 'hyperv_checkpoint' }, 0, null],
    ['backup_run', backup, 0, null],
    ['mssql_backup', backup, 0, null],
  ] as const)('%s %j at capability %p -> %p', (type, payload, capability, expected) => {
    expect(hypervCheckpointHelperRefusal(type, payload, capability)).toBe(expected);
  });

  it('does not exempt a local destination', () => {
    expect(hypervCheckpointHelperRefusal('hyperv_backup', { ...backup, provider: 'local' }, 0)).toBe(msg);
  });

  it('is not satisfied by write protocol 2 alone', () => {
    // Write protocol 2 clears the staging gate, but a helper that has not
    // reported the checkpoint capability (absent -> undefined) is refused.
    expect(hypervStagingHelperRefusal('hyperv_backup', { ...backup, stagingDir: 'D:\\S' }, 2)).toBeNull();
    expect(hypervCheckpointHelperRefusal('hyperv_backup', backup, undefined)).toBe(msg);
  });

  it('identifies checkpoint payloads', () => {
    expect(isHypervCheckpointPayload('hyperv_backup', backup)).toBe(true);
    expect(isHypervCheckpointPayload('hyperv_restore', restore)).toBe(true);
    expect(isHypervCheckpointPayload('hyperv_backup', { backupMethod: 'export' })).toBe(false);
    expect(isHypervCheckpointPayload('hyperv_backup', null)).toBe(false);
    expect(isHypervCheckpointPayload('hyperv_backup', [backup])).toBe(false);
  });

  it('recognises its own message and nothing else', () => {
    expect(isHypervCheckpointHelperUpdateRequiredError(msg)).toBe(true);
    expect(isHypervCheckpointHelperUpdateRequiredError(HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE)).toBe(false);
    expect(isHypervCheckpointHelperUpdateRequiredError(undefined)).toBe(false);
  });

  it('uses the operator message verbatim', () => {
    expect(msg).toBe(
      'Update the Breeze agent on this device, then try again. This Hyper-V backup uses the checkpoint method, '
        + 'and the backup component on this device does not support it yet.',
    );
  });
});

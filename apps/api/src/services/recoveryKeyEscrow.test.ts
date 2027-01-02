import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  deviceRecoveryKeys: {
    id: 'deviceRecoveryKeys.id',
    deviceId: 'deviceRecoveryKeys.deviceId',
    orgId: 'deviceRecoveryKeys.orgId',
    keyType: 'deviceRecoveryKeys.keyType',
    volumeMount: 'deviceRecoveryKeys.volumeMount',
    protectorId: 'deviceRecoveryKeys.protectorId',
    encryptedKey: 'deviceRecoveryKeys.encryptedKey',
    keyFingerprint: 'deviceRecoveryKeys.keyFingerprint',
    status: 'deviceRecoveryKeys.status',
    supersededAt: 'deviceRecoveryKeys.supersededAt',
    updatedAt: 'deviceRecoveryKeys.updatedAt',
  },
}));

vi.mock('./encryptedColumnRegistry', () => ({
  encryptColumnValueForWrite: vi.fn((_t: string, _c: string, v: string) => `enc:${v}`),
}));

const announce = vi.hoisted(() => vi.fn());
vi.mock('../jobs/deviceGroupJobs', () => ({ requestDeviceGroupReevaluationAfterCommit: announce }));

import { db } from '../db';
import { escrowRecoveryKeys, fingerprintRecoveryKey } from './recoveryKeyEscrow';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function mockActiveRows(rows: unknown[]) {
  (db.select as ReturnType<typeof vi.fn>).mockReturnValue({
    from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
  });
}

function mockInsert() {
  const values = vi.fn().mockResolvedValue(undefined);
  (db.insert as ReturnType<typeof vi.fn>).mockReturnValue({ values });
  return values;
}

function mockUpdate() {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = vi.fn().mockReturnValue({ where });
  (db.update as ReturnType<typeof vi.fn>).mockReturnValue({ set });
  return { set, where };
}

const KEY = '111111-222222-333333-444444-555555-666666-777777-888888';

describe('fingerprintRecoveryKey', () => {
  it('is a stable 64-char sha256 hex', () => {
    const fp = fingerprintRecoveryKey(KEY);
    expect(fp).toHaveLength(64);
    expect(fp).toBe(fingerprintRecoveryKey(KEY));
    expect(fp).not.toBe(fingerprintRecoveryKey(`${KEY}x`));
  });
});

describe('escrowRecoveryKeys', () => {
  beforeEach(() => vi.clearAllMocks());

  it('inserts a brand-new key encrypted, never plaintext', async () => {
    mockActiveRows([]);
    const values = mockInsert();
    mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [
      { keyType: 'bitlocker_recovery_password', volumeMount: 'C:', protectorId: 'p-1', recoveryKey: KEY },
    ]);

    expect(stats).toEqual({ inserted: 1, superseded: 0, unchanged: 0 });
    const row = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(row.encryptedKey).toBe(`enc:${KEY}`);
    expect(row.keyFingerprint).toBe(fingerprintRecoveryKey(KEY));
    expect(JSON.stringify(row)).not.toContain(`"${KEY}"`);
  });

  it('no-ops when the active row has the same fingerprint', async () => {
    mockActiveRows([{
      id: 'row-1', keyType: 'bitlocker_recovery_password', volumeMount: 'C:',
      keyFingerprint: fingerprintRecoveryKey(KEY), status: 'active',
    }]);
    const values = mockInsert();
    const { set } = mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [
      { keyType: 'bitlocker_recovery_password', volumeMount: 'C:', recoveryKey: KEY },
    ]);

    expect(stats).toEqual({ inserted: 0, superseded: 0, unchanged: 1 });
    expect(values).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('supersedes and re-inserts when the fingerprint changed', async () => {
    mockActiveRows([{
      id: 'row-1', keyType: 'bitlocker_recovery_password', volumeMount: 'C:',
      keyFingerprint: 'old-fingerprint', status: 'active',
    }]);
    const values = mockInsert();
    const { set } = mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [
      { keyType: 'bitlocker_recovery_password', volumeMount: 'C:', recoveryKey: KEY },
    ]);

    expect(stats).toEqual({ inserted: 1, superseded: 1, unchanged: 0 });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'superseded' }));
    expect(values).toHaveBeenCalledTimes(1);
  });

  it('snapshot supersedes active bitlocker rows absent from the snapshot', async () => {
    mockActiveRows([{
      id: 'row-gone', keyType: 'bitlocker_recovery_password', volumeMount: 'D:',
      keyFingerprint: 'whatever', status: 'active',
    }]);
    mockInsert();
    const { set } = mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', []);
    expect(stats).toEqual({ inserted: 0, superseded: 1, unchanged: 0 });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'superseded' }));
  });

  it('snapshot does NOT supersede filevault rows absent from the snapshot', async () => {
    mockActiveRows([{
      id: 'row-fv', keyType: 'filevault_personal_recovery_key', volumeMount: null,
      keyFingerprint: 'whatever', status: 'active',
    }]);
    mockInsert();
    const { set } = mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', []);
    expect(stats).toEqual({ inserted: 0, superseded: 0, unchanged: 0 });
    expect(set).not.toHaveBeenCalled();
  });

  it('rotation source never snapshot-supersedes absent rows', async () => {
    mockActiveRows([{
      id: 'row-other', keyType: 'bitlocker_recovery_password', volumeMount: 'D:',
      keyFingerprint: 'whatever', status: 'active',
    }]);
    mockInsert();
    const { set } = mockUpdate();

    const stats = await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'rotation', [
      { keyType: 'bitlocker_recovery_password', volumeMount: 'C:', recoveryKey: KEY },
    ]);
    expect(stats.inserted).toBe(1);
    expect(stats.superseded).toBe(0);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('escrowRecoveryKeys — the recovery key fact (#15690)', () => {
  const row = (id: string, volumeMount: string | null, key: string, keyType = 'bitlocker_recovery_password') =>
    ({ id, keyType, volumeMount, keyFingerprint: fingerprintRecoveryKey(key) });
  const incoming = (volumeMount: string, recoveryKey: string) => ({ keyType: 'bitlocker_recovery_password' as const, volumeMount, recoveryKey });
  const ANNOUNCED = {
    deviceId: DEVICE_ID, orgId: ORG_ID, eventType: 'device.updated',
    changedFields: ['securityStatus.recoveryKeyEscrowed'], reason: 'recovery_key_escrow_change',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockInsert();
    mockUpdate();
  });

  it('the first active key and the loss of the last announce recoveryKeyEscrowed', async () => {
    mockActiveRows([]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('C:', KEY), incoming('D:', `${KEY}1`)]);
    expect(announce).toHaveBeenCalledExactlyOnceWith(ANNOUNCED);

    announce.mockClear();
    mockActiveRows([row('c', 'C:', KEY), row('d', 'D:', `${KEY}1`)]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', []);
    expect(announce).toHaveBeenCalledExactlyOnceWith(ANNOUNCED);
    // Decided from the rows read at the start: no statement was added.
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('a replaced key announces nothing', async () => {
    mockActiveRows([row('c', 'C:', 'old')]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('C:', KEY)]);
    // Nor when the key moved to another volume.
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('D:', KEY)]);
    expect(announce).not.toHaveBeenCalled();
  });

  it('announces nothing while another key stays active, or when none was and none came', async () => {
    // One more key, one key fewer, the same key again, and a FileVault key a snapshot leaves alone.
    mockActiveRows([row('c', 'C:', KEY), row('d', 'D:', `${KEY}1`)]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('C:', KEY), incoming('D:', `${KEY}1`), incoming('E:', `${KEY}2`)]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('C:', KEY)]);
    mockActiveRows([row('c', 'C:', KEY)]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', [incoming('C:', KEY)]);
    mockActiveRows([row('c', 'C:', KEY), row('fv', null, 'f', 'filevault_personal_recovery_key')]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', []);
    mockActiveRows([]);
    await escrowRecoveryKeys(DEVICE_ID, ORG_ID, 'snapshot', []);
    expect(announce).not.toHaveBeenCalled();
  });
});

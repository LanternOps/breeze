import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-app-encryption-key-for-vitest';

const releaseClaimedCommandDeliveryMock = vi.fn(async () => undefined);
const expireRefusedClaimedCommandDeliveryMock = vi.fn(async () => undefined);
vi.mock('./commandDispatch', () => ({
  releaseClaimedCommandDelivery: (...args: unknown[]) =>
    releaseClaimedCommandDeliveryMock(...(args as [])),
  expireRefusedClaimedCommandDelivery: (...args: unknown[]) =>
    expireRefusedClaimedCommandDeliveryMock(...(args as [])),
}));

// #5128: the SHIPPED software_install refresher calls into S3. Mocked at the
// module boundary so the real refresher body (the s3Key gate, the TTL, the
// isS3Configured() check) is exercised rather than replaced by a fake.
const { getPresignedUrlMock, isS3ConfiguredMock } = vi.hoisted(() => ({
  getPresignedUrlMock: vi.fn(),
  isS3ConfiguredMock: vi.fn(() => true),
}));
vi.mock('./s3Storage', () => ({
  getPresignedUrl: (...args: unknown[]) => getPresignedUrlMock(...(args as [])),
  isS3Configured: () => isS3ConfiguredMock(),
}));

const checkSeedDeliveryMock = vi.fn(async () => 'helper_downgraded');
vi.mock('./backupProgressiveSeedingFlag', () => ({
  checkSeedDelivery: (...args: unknown[]) => checkSeedDeliveryMock(...(args as [])),
}));

const captureExceptionMock = vi.fn();
vi.mock('./sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
}));

// #3409 PR4c-2 — the claim gate. Mocked here (it has its own DB-level suite in
// scriptSecretDelivery.test.ts); these tests assert the WIRING: it runs before
// any decryption, and only what it returns is decrypted and released.
const failClaimedSecretCommandsMock = vi.fn(async (claimed: unknown[]) => claimed);
vi.mock('./scriptSecretDelivery', () => ({
  failClaimedSecretCommandsForUnsupportedAgent: (...args: unknown[]) =>
    failClaimedSecretCommandsMock(...(args as [any])),
}));

// #6958: the software_install refresher reads the device's agent version for
// a script/zip install. Only `db.select` is replaced; the context helpers stay real.
const { deviceAgentRowsMock, deviceWhereArgs, executionUpdateMock } = vi.hoisted(() => ({
  deviceAgentRowsMock: vi.fn(),
  deviceWhereArgs: [] as unknown[],
  // #7279: the started_at stamp on delivered script executions.
  executionUpdateMock: vi.fn(async (_set: unknown, _where: unknown) => undefined),
}));
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  withSystemDbAccessContextIsolated: (fn: () => Promise<unknown>) => fn(),
  db: {
    select: () => ({
      from: () => ({
        where: (arg: unknown) => {
          deviceWhereArgs.push(arg);
          return { limit: () => deviceAgentRowsMock() };
        },
      }),
    }),
    update: () => ({
      set: (set: unknown) => ({ where: (where: unknown) => executionUpdateMock(set, where) }),
    }),
  },
}));

import { MIN_AGENT_VERSION_INSTALL_SCRIPTS } from './softwareInstallAgentSupport';
import {
  DELIVERY_PREPARATION_FAILED_MESSAGE,
  deliveryRefreshers,
  prepareClaimedCommandsForDelivery,
  refreshClaimedPayloadForPush,
  refreshPayloadForDelivery,
  registerDeliveryRefresher,
  __resetDeliveryRefreshersForTests,
} from './commandDelivery';
import { encryptSensitivePayloadFields } from './sensitiveCommandPayload';
import { deliverBrokeredReadCommand } from './backupStorageSessions';
import { deliverRecoveryCommandIntegrity } from './backupRecoveryCommandIntegrity';

const CLAIM_DEVICE = '99999999-9999-4999-8999-999999999999';

const claimedAt = new Date('2026-07-13T00:00:00Z');

// A well-formed-looking but undecryptable sensitive payload (e.g. after an
// APP_ENCRYPTION_KEY rotation).
const undecryptable = {
  id: 'cmd-bad',
  type: 'encryption_rotate_key',
  deviceId: CLAIM_DEVICE,
  payload: { password: 'enc:v3:deadbeef:not-real-ciphertext' },
  executedAt: claimedAt,
};

describe('prepareClaimedCommandsForDelivery (#2414)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    failClaimedSecretCommandsMock.mockImplementation(async (claimed: unknown[]) => claimed);
  });

  it('releases a command that fails decryption back to pending while its siblings still deliver', async () => {
    const goodEncrypted = encryptSensitivePayloadFields('encryption_rotate_key', { password: 'pw' });
    const claimed = [
      { id: 'cmd-plain', type: 'run_script', deviceId: CLAIM_DEVICE, payload: { scriptId: 's-1' }, executedAt: claimedAt },
      { id: 'cmd-good', type: 'encryption_rotate_key', deviceId: CLAIM_DEVICE, payload: goodEncrypted, executedAt: claimedAt },
      undecryptable,
    ];

    const delivered = await prepareClaimedCommandsForDelivery(claimed);

    expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain', 'cmd-good']);
    expect((delivered[1]?.payload as Record<string, unknown> | undefined)?.password).toBe('pw');
    // The undecryptable command must go back to pending — not strand as sent.
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledTimes(1);
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-bad', claimedAt, 'same_transaction');
    // Loud: the decrypt failure is reported to Sentry with commandId/type context.
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('commandId=cmd-bad'),
      }),
    );
  });

  it('does not touch the release path when every command decrypts', async () => {
    const delivered = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-1', type: 'run_script', deviceId: CLAIM_DEVICE, payload: { scriptId: 's-1' }, executedAt: claimedAt },
    ]);

    expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-1']);
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('still returns the deliverable siblings (and captures) when the release itself fails', async () => {
    releaseClaimedCommandDeliveryMock.mockRejectedValueOnce(new Error('db down'));

    const delivered = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-plain', type: 'run_script', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt },
      undecryptable,
    ]);

    expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
    // Two captures: the decrypt failure (chokepoint) + the failed release.
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('release of undeliverable claimed command failed (commandId=cmd-bad'),
      }),
    );
  });

  it('captures instead of releasing when a failed row is missing its claim timestamp', async () => {
    const delivered = await prepareClaimedCommandsForDelivery([
      { ...undecryptable, executedAt: null },
    ]);

    expect(delivered).toEqual([]);
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('cannot release'),
      }),
    );
  });

  it('marks only the delivered script executions running, at their claim timestamp (#7279)', async () => {
    const execA = '11111111-1111-4111-8111-111111111111';
    const execB = '22222222-2222-4222-8222-222222222222';
    const claimed = [
      { id: 'cmd-a', type: 'script', deviceId: CLAIM_DEVICE, payload: { executionId: execA }, executedAt: claimedAt },
      // Withheld by the secret gate: never handed to the agent, never started.
      { id: 'cmd-b', type: 'script', deviceId: CLAIM_DEVICE, payload: { executionId: execB }, executedAt: claimedAt },
      // Not a script, and a script without an execution: nothing to stamp.
      { id: 'cmd-c', type: 'run_script', deviceId: CLAIM_DEVICE, payload: { executionId: execB }, executedAt: claimedAt },
      { id: 'cmd-d', type: 'script', deviceId: CLAIM_DEVICE, payload: { scriptId: 's-1' }, executedAt: claimedAt },
      { id: 'cmd-e', type: 'script', deviceId: CLAIM_DEVICE, payload: { executionId: 'legacy-non-uuid' }, executedAt: claimedAt },
    ];
    failClaimedSecretCommandsMock.mockImplementation(async (rows: unknown[]) =>
      (rows as Array<{ id: string }>).filter((row) => row.id !== 'cmd-b'));

    const delivered = await prepareClaimedCommandsForDelivery(claimed);

    expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-a', 'cmd-c', 'cmd-d', 'cmd-e']);
    expect(executionUpdateMock).toHaveBeenCalledTimes(1);
    expect(executionUpdateMock.mock.calls[0]![0]).toEqual({ status: 'running', startedAt: claimedAt });
  });

  it('still delivers when marking the execution running fails, and reports it (#7279)', async () => {
    executionUpdateMock.mockRejectedValueOnce(new Error('statement timeout'));
    const delivered = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-a', type: 'script', deviceId: CLAIM_DEVICE, payload: { executionId: '11111111-1111-4111-8111-111111111111' }, executedAt: claimedAt },
    ]);

    expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-a']);
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'statement timeout' }),
      undefined,
      expect.objectContaining({ commandId: 'cmd-a', executionId: '11111111-1111-4111-8111-111111111111' }),
    );
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
  });

  it('returns an empty array for an empty batch', async () => {
    await expect(prepareClaimedCommandsForDelivery([])).resolves.toEqual([]);
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
  });

  // ── #3409 PR4c-2: the secret-delivery claim gate ───────────────────

  describe('secret-delivery claim gate', () => {
    const secretCommand = {
      id: 'cmd-secret',
      type: 'script',
      deviceId: CLAIM_DEVICE,
      payload: { scriptId: 's-secret', secretEnvEnvelope: 'enc:v3:key-1:ciphertext' },
      executedAt: claimedAt,
    };
    const plainCommand = {
      id: 'cmd-plain',
      type: 'run_script',
      deviceId: CLAIM_DEVICE,
      payload: { scriptId: 's-1' },
      executedAt: claimedAt,
    };

    it('runs the gate on the claimed batch BEFORE anything is decrypted', async () => {
      const goodEncrypted = encryptSensitivePayloadFields('encryption_rotate_key', { password: 'pw' });
      const claimed = [
        plainCommand,
        { id: 'cmd-good', type: 'encryption_rotate_key', deviceId: CLAIM_DEVICE, payload: goodEncrypted, executedAt: claimedAt },
      ];

      const delivered = await prepareClaimedCommandsForDelivery(claimed);

      expect(failClaimedSecretCommandsMock).toHaveBeenCalledTimes(1);
      // Called with the RAW claimed rows — still sealed, never the decrypted
      // ones (the gate must never see plaintext). #5128 relaxed this from
      // reference identity to structural equality: the delivery-refresher pass
      // now runs first and rebuilds the array (payload contents are untouched
      // for every type without a registered refresher), so identity is no
      // longer meaningful. What matters — sealed, not plaintext — still holds.
      expect(failClaimedSecretCommandsMock.mock.calls[0]![0]).toStrictEqual(claimed);
      expect((claimed[1]!.payload as Record<string, unknown>).password).toBe(goodEncrypted.password);
      expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain', 'cmd-good']);
    });

    it('decrypts and delivers ONLY what the gate returned', async () => {
      failClaimedSecretCommandsMock.mockResolvedValueOnce([plainCommand]);

      const delivered = await prepareClaimedCommandsForDelivery([plainCommand, secretCommand]);

      expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
    });

    it('does NOT release a withheld command back to pending — it is terminal', async () => {
      // The gate already drove `cmd-secret` to `failed` with its payload
      // erased; releasing it would hand it straight back to the same
      // incapable agent on the next claim.
      failClaimedSecretCommandsMock.mockResolvedValueOnce([plainCommand]);

      const delivered = await prepareClaimedCommandsForDelivery([plainCommand, secretCommand]);

      expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
      expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it('still releases a DECRYPT failure among the gate survivors (#2414 is unaffected)', async () => {
      failClaimedSecretCommandsMock.mockResolvedValueOnce([plainCommand, undecryptable]);

      const delivered = await prepareClaimedCommandsForDelivery([plainCommand, undecryptable, secretCommand]);

      expect(delivered.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
      expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledTimes(1);
      expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-bad', claimedAt, 'same_transaction');
    });

    it('threads a caller-reported capability through to the gate as authoritative', async () => {
      await prepareClaimedCommandsForDelivery([secretCommand], { reportedScriptSecretEnvVersion: 0 });
      expect(failClaimedSecretCommandsMock).toHaveBeenCalledWith([secretCommand], { reportedVersion: 0 });
    });

    it('passes no reported version when the caller has none (stored-column fallback)', async () => {
      await prepareClaimedCommandsForDelivery([secretCommand]);
      expect(failClaimedSecretCommandsMock).toHaveBeenCalledWith([secretCommand], {});
    });

    it('propagates a gate contract violation instead of delivering the batch', async () => {
      // The gate throws on a misuse it cannot safely resolve (e.g. one
      // agent's self-reported capability handed to a multi-device batch).
      // Delivery must fail loudly: nothing decrypted, nothing released, and
      // no sealed secret shipped on the strength of another device's report.
      failClaimedSecretCommandsMock.mockRejectedValueOnce(new Error('reportedVersion contract violation'));

      await expect(
        prepareClaimedCommandsForDelivery([plainCommand, secretCommand], {
          reportedScriptSecretEnvVersion: 1,
        }),
      ).rejects.toThrow('reportedVersion contract violation');

      expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    });
  });
});

describe('late-binding delivery preparation (#5128 §D / OD-8)', () => {
  const original = { ...deliveryRefreshers };

  afterEach(() => {
    __resetDeliveryRefreshersForTests();
    Object.assign(deliveryRefreshers, original);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    failClaimedSecretCommandsMock.mockImplementation(async (claimed: unknown[]) => claimed);
    __resetDeliveryRefreshersForTests();
    Object.assign(deliveryRefreshers, original);
  });

  it('registerDeliveryRefresher refuses to overwrite an existing registration', () => {
    // Two modules competing for one command type would let import order decide
    // which payload an agent receives, and nothing would report it.
    expect(() => registerDeliveryRefresher('software_install', async (p) => p)).toThrow(
      /already registered for "software_install"/,
    );
    __resetDeliveryRefreshersForTests();
    expect(() => registerDeliveryRefresher('software_install', async (p) => p)).not.toThrow();
  });

  it('ships an integrity refresher for every restore-shaped command type, bare-metal recovery included', () => {
    for (const type of [
      'backup_restore', 'backup_verify', 'backup_test_restore', 'mssql_restore', 'mssql_verify',
      'hyperv_restore', 'vm_restore_from_backup', 'vm_instant_boot',
    ]) {
      expect(deliveryRefreshers[type], type).toBe(deliverBrokeredReadCommand);
    }
    for (const type of ['bmr_recover', 'bare_metal_rebuild']) {
      expect(deliveryRefreshers[type], type).toBe(deliverRecoveryCommandIntegrity);
    }
  });

  it('ships a software_install refresher out of the box, so no import order can silence it', () => {
    // Registering by side effect from the owning feature module would deliver a
    // stale installer URL in any process that happened not to import it.
    expect(typeof deliveryRefreshers.software_install).toBe('function');
  });

  it('runs the per-type refresher before decrypt so time-limited fields are fresh at delivery', async () => {
    deliveryRefreshers.software_install = async (p) => ({
      ...p,
      downloadUrl: 'https://fresh.example/installer',
    });

    const out = await prepareClaimedCommandsForDelivery([
      {
        id: 'cmd-sw',
        type: 'software_install',
        deviceId: CLAIM_DEVICE,
        payload: { s3Key: 'k', downloadUrl: 'https://stale.example' },
        executedAt: claimedAt,
      },
    ]);

    expect(out).toHaveLength(1);
    expect((out[0]!.payload as Record<string, unknown>).downloadUrl).toBe(
      'https://fresh.example/installer',
    );
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
  });

  it('a refresher failure releases the row instead of delivering a stale payload', async () => {
    deliveryRefreshers.software_install = async () => {
      throw new Error('presign down');
    };

    const out = await prepareClaimedCommandsForDelivery([
      {
        id: 'cmd-sw',
        type: 'software_install',
        deviceId: CLAIM_DEVICE,
        payload: { s3Key: 'k', downloadUrl: 'https://stale.example' },
        executedAt: claimedAt,
      },
    ]);

    expect(out).toEqual([]);
    // Released with an operator-facing reason (the raw error stays in the
    // log), so a command that never gets delivered says why.
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-sw', claimedAt, 'same_transaction', DELIVERY_PREPARATION_FAILED_MESSAGE);
    expect(JSON.stringify(releaseClaimedCommandDeliveryMock.mock.calls)).not.toContain('presign down');
  });

  it('a refresher failure on a direct push releases the row with the same reason', async () => {
    deliveryRefreshers.software_install = async () => {
      throw new Error('presign down');
    };

    const outcome = await refreshClaimedPayloadForPush(
      'software_install',
      { s3Key: 'k' },
      { commandId: 'cmd-push-fail', deviceId: CLAIM_DEVICE, type: 'software_install', claimedAt },
    );

    expect(outcome).toEqual({ ok: false, refusal: null });
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-push-fail', claimedAt, 'later', DELIVERY_PREPARATION_FAILED_MESSAGE);
  });

  it('a refresher failure never sinks its siblings in the same batch', async () => {
    deliveryRefreshers.software_install = async () => {
      throw new Error('presign down');
    };

    const out = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-plain', type: 'script', deviceId: CLAIM_DEVICE, payload: { a: 1 }, executedAt: claimedAt },
      { id: 'cmd-sw', type: 'software_install', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt },
    ]);

    expect(out.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
  });

  it('a type with no registered refresher passes through untouched', async () => {
    const out = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-plain', type: 'script', deviceId: CLAIM_DEVICE, payload: { a: 1 }, executedAt: claimedAt },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.payload).toEqual({ a: 1 });
  });

  it('a non-object payload is handed to the refresher as an empty object, not crashed on', async () => {
    const seen: unknown[] = [];
    deliveryRefreshers.software_install = async (p) => {
      seen.push(p);
      return p;
    };

    await prepareClaimedCommandsForDelivery([
      { id: 'cmd-sw', type: 'software_install', deviceId: CLAIM_DEVICE, payload: null, executedAt: claimedAt },
      { id: 'cmd-sw2', type: 'software_install', deviceId: CLAIM_DEVICE, payload: [1, 2], executedAt: claimedAt },
    ]);

    expect(seen).toEqual([{}, {}]);
  });

  it('refreshPayloadForDelivery returns null on failure so the single-push path can release', async () => {
    deliveryRefreshers.software_install = async () => {
      throw new Error('presign down');
    };
    await expect(refreshPayloadForDelivery('software_install', { s3Key: 'k' })).resolves.toBeNull();
    // Reported, not just logged: a refresher that starts failing silently
    // downgrades every enqueue-time push to a heartbeat wait, and nothing else
    // on that path surfaces it.
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    await expect(refreshPayloadForDelivery('script', { a: 1 })).resolves.toEqual({ a: 1 });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});

describe('the shipped software_install delivery refresher (#5128 OD-8)', () => {
  const SW_CTX = { commandId: 'cmd-sw', deviceId: CLAIM_DEVICE, type: 'software_install', claimedAt };

  // Exercises the REAL refresher — the other suite replaces it with a fake, so
  // without this, dropping the isS3Configured() gate, changing the TTL, or
  // reading the wrong payload key would all ship undetected.
  beforeEach(() => {
    vi.clearAllMocks();
    isS3ConfiguredMock.mockReturnValue(true);
    getPresignedUrlMock.mockResolvedValue('https://fresh.example/installer?sig=new');
    failClaimedSecretCommandsMock.mockImplementation(async (claimed: unknown[]) => claimed);
  });

  it('re-mints the download URL from the stored s3Key with a one-hour TTL', async () => {
    const refresher = deliveryRefreshers.software_install!;
    const out = await refresher({ s3Key: 'installers/app.exe', downloadUrl: 'https://stale.example' }, SW_CTX);

    expect(getPresignedUrlMock).toHaveBeenCalledWith('installers/app.exe', 3600);
    expect(out.downloadUrl).toBe('https://fresh.example/installer?sig=new');
    // The stable reference must survive so the NEXT delivery can re-mint too.
    expect(out.s3Key).toBe('installers/app.exe');
  });

  it('leaves the payload alone when there is no s3Key (EDR / stored-URL installers)', async () => {
    const refresher = deliveryRefreshers.software_install!;
    const payload = { downloadUrl: 'https://vendor.example/agent.msi' };
    const out = await refresher(payload, SW_CTX);

    expect(getPresignedUrlMock).not.toHaveBeenCalled();
    expect(out).toEqual(payload);
  });

  it('leaves the payload alone when S3 is not configured', async () => {
    isS3ConfiguredMock.mockReturnValue(false);
    const refresher = deliveryRefreshers.software_install!;
    const payload = { s3Key: 'installers/app.exe', downloadUrl: 'https://stale.example' };
    const out = await refresher(payload, SW_CTX);

    expect(getPresignedUrlMock).not.toHaveBeenCalled();
    expect(out.downloadUrl).toBe('https://stale.example');
  });

  it('propagates a presign failure so the caller releases the row rather than delivering a stale URL', async () => {
    getPresignedUrlMock.mockRejectedValue(new Error('presign down'));
    const refresher = deliveryRefreshers.software_install!;
    await expect(refresher({ s3Key: 'installers/app.exe' }, SW_CTX)).rejects.toThrow('presign down');
  });

  it('a non-string s3Key is ignored rather than passed to the signer', async () => {
    const refresher = deliveryRefreshers.software_install!;
    const out = await refresher({ s3Key: 42, downloadUrl: 'https://stale.example' }, SW_CTX);
    expect(getPresignedUrlMock).not.toHaveBeenCalled();
    expect(out.downloadUrl).toBe('https://stale.example');
  });
});

describe('storage-destination delivery refreshers', () => {
  const original = { ...deliveryRefreshers };

  beforeEach(() => {
    vi.clearAllMocks();
    failClaimedSecretCommandsMock.mockImplementation(async (claimed: unknown[]) => claimed);
    __resetDeliveryRefreshersForTests();
    Object.assign(deliveryRefreshers, original);
  });

  afterEach(() => {
    __resetDeliveryRefreshersForTests();
    Object.assign(deliveryRefreshers, original);
  });

  it('ships a refresher for every command type that reads a storage destination from its payload', () => {
    for (const type of [
      'backup_restore',
      'backup_verify',
      'backup_test_restore',
      'mssql_backup',
      'mssql_restore',
      'mssql_verify',
      'hyperv_backup',
      'hyperv_restore',
      'vault_sync',
    ]) {
      expect(typeof deliveryRefreshers[type], type).toBe('function');
    }
  });

  const vaultClaim = {
    id: 'cmd-vault', type: 'vault_sync', deviceId: CLAIM_DEVICE, executedAt: claimedAt,
    payload: { vaultId: 'vault', snapshotId: 'selected', vaultPath: '/vault' },
  };

  it('delivers an existing single-object vault sync unchanged', async () => {
    deviceAgentRowsMock.mockResolvedValue([]);
    const delivered = await prepareClaimedCommandsForDelivery([vaultClaim]);
    expect(delivered.map(cmd => cmd.payload)).toEqual([vaultClaim.payload]);
  });

  it.each([
    { stored: 1, reported: 0, outcome: 'refuse' },
    { stored: 1, reported: null, outcome: 'defer' },
    { stored: 0, reported: undefined, outcome: 'refuse' },
    { stored: 0, reported: 1, outcome: 'deliver' },
    { stored: 1, reported: undefined, outcome: 'deliver' },
  ])('checks v4 vault delivery with stored $stored and reported $reported', async ({ stored, reported, outcome }) => {
    deviceAgentRowsMock.mockResolvedValue([{ version: stored }]);
    const delivered = await prepareClaimedCommandsForDelivery(
      [vaultClaim], { reportedBackupManifestProtocolVersion: reported },
    );
    expect(delivered).toHaveLength(outcome === 'deliver' ? 1 : 0);
    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledTimes(outcome === 'refuse' ? 1 : 0);
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledTimes(outcome === 'defer' ? 1 : 0);
  });

  // #11858: vault_sync persists a destination reference; only the plain
  // destination refresher resolves it (no storage session, no integrity gate).
  it('resolves a vault sync destination reference with the destination refresher', async () => {
    const { materializeBackupStorageCredentials } = await import('./backupCommandCredentials');
    expect(deliveryRefreshers.vault_sync).toBe(materializeBackupStorageCredentials);
  });

  it('routes the eight restore-shaped types through the storage-session refresher and writes through the write-session refresher', async () => {
    const { deliverBrokeredReadCommand } = await import('./backupStorageSessions');
    const { deliverBackupWriteCommand } = await import('./backupStorageWriteDelivery');
    for (const type of [
      'backup_restore', 'backup_verify', 'backup_test_restore', 'mssql_restore',
      'mssql_verify', 'hyperv_restore', 'vm_restore_from_backup', 'vm_instant_boot',
    ]) {
      expect(deliveryRefreshers[type], type).toBe(deliverBrokeredReadCommand);
    }
    // backup_run is never queued as a command row by this server; a row that
    // exists anyway goes through the same refresher, so it can never be
    // delivered with a storage destination.
    for (const type of ['backup_run', 'mssql_backup', 'hyperv_backup']) {
      expect(deliveryRefreshers[type], type).toBe(deliverBackupWriteCommand);
    }
  });

  it.each(['off', 'on'])('preserves ordinary backup delivery bytes without seed capability (%s)', async (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    try {
      deliveryRefreshers.backup_run = async (p) => ({ ...p, storageSession: { version: 1 } });
      const delivered = await prepareClaimedCommandsForDelivery([{
        id: 'cmd-b', deviceId: CLAIM_DEVICE, type: 'backup_run', executedAt: claimedAt,
        payload: { provider: 's3', baseSnapshotId: null },
      }]);
      expect(JSON.stringify(delivered)).toBe(
        '[{"id":"cmd-b","type":"backup_run","deviceId":"99999999-9999-4999-8999-999999999999","payload":{"provider":"s3","baseSnapshotId":null,"storageSession":{"version":1}}}]',
      );
      expect(deviceAgentRowsMock).not.toHaveBeenCalled();
      expect(executionUpdateMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('delivers the pinned incremental without the automatic block after a downgrade', async () => {
    checkSeedDeliveryMock.mockResolvedValueOnce('ordinary');
    deliveryRefreshers.backup_run = async p => p;
    const ordinary = { jobId: CLAIM_DEVICE, baseSnapshotId: 'parent', baseAttestation: {manifestSha256: 'a'.repeat(64)} };
    const result = await prepareClaimedCommandsForDelivery([{
      id: 'cmd-auto', deviceId: CLAIM_DEVICE, type: 'backup_run', executedAt: claimedAt,
      payload: { ...ordinary, seed: { autoSlice: true } },
    }], { reportedBackupSeedProtocolVersion: 1 });
    expect(result[0]?.payload).toEqual(ordinary);
    expect(checkSeedDeliveryMock).toHaveBeenCalledWith(CLAIM_DEVICE, CLAIM_DEVICE, 1, ordinary.baseSnapshotId);
  });

  it.each([0, null])('refuses a seed command after a %p beat without dropping siblings', async (reported) => {
    const refresh = vi.fn(async (payload: Record<string, unknown>) => payload);
    deliveryRefreshers.backup_run = refresh;
    const jobId = '88888888-8888-4888-8888-888888888888';
    const cmd = { id: 'cmd-seed', deviceId: CLAIM_DEVICE, type: 'backup_run', executedAt: claimedAt,
      payload: { jobId, seed: { protocolVersion: 1 } } };
    const result = await prepareClaimedCommandsForDelivery([
      cmd, { ...cmd, id: 'cmd-other', payload: { provider: 'local' } },
    ], { reportedBackupSeedProtocolVersion: reported });
    expect(result.map((c) => c.id)).toEqual(['cmd-other']);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(checkSeedDeliveryMock).toHaveBeenCalledWith(jobId, CLAIM_DEVICE, reported);
    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-seed', claimedAt, 'same_transaction', 'helper_downgraded');
  });

  it('hands the helper protocol this heartbeat reported to the refresher', async () => {
    const seen: unknown[] = [];
    deliveryRefreshers.backup_restore = async (p, ctx) => {
      seen.push(ctx);
      return p;
    };

    await prepareClaimedCommandsForDelivery(
      [{ id: 'cmd-r', type: 'backup_restore', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt }],
      { reportedBackupReadProtocolVersion: 1 },
    );

    expect(seen).toEqual([
      { commandId: 'cmd-r', deviceId: CLAIM_DEVICE, type: 'backup_restore', claimedAt, reportedBackupReadProtocolVersion: 1 },
    ]);
  });

  it('hands the integrity and write helper protocols this heartbeat reported to the refresher', async () => {
    const seen: unknown[] = [];
    deliveryRefreshers.mssql_backup = async (p, ctx) => {
      seen.push(ctx);
      return p;
    };

    await prepareClaimedCommandsForDelivery(
      [{ id: 'cmd-w', type: 'mssql_backup', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt }],
      { reportedBackupReadProtocolVersion: 0, reportedBackupIntegrityProtocolVersion: 2, reportedBackupWriteProtocolVersion: 1 },
    );

    expect(seen).toEqual([
      {
        commandId: 'cmd-w',
        deviceId: CLAIM_DEVICE,
        type: 'mssql_backup',
        claimedAt,
        reportedBackupReadProtocolVersion: 0,
        reportedBackupIntegrityProtocolVersion: 2,
        reportedBackupWriteProtocolVersion: 1,
      },
    ]);
  });

  it.each([
    { reported: 1, expected: { reportedBackupHypervCheckpointProtocolVersion: 1 } },
    { reported: 0, expected: { reportedBackupHypervCheckpointProtocolVersion: 0 } },
    // A null beat is carried through (it defers a checkpoint command) rather
    // than dropped to "no report", which would fall back to the stored column.
    { reported: null, expected: { reportedBackupHypervCheckpointProtocolVersion: null } },
    { reported: undefined, expected: {} },
  ])('hands the Hyper-V checkpoint capability $reported to the refresher (#13125 W05a)', async ({ reported, expected }) => {
    const seen: unknown[] = [];
    deliveryRefreshers.hyperv_backup = async (p, ctx) => {
      seen.push(ctx);
      return p;
    };

    await prepareClaimedCommandsForDelivery(
      [{ id: 'cmd-h', type: 'hyperv_backup', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt }],
      { reportedBackupHypervCheckpointProtocolVersion: reported },
    );

    expect(seen).toEqual([
      { commandId: 'cmd-h', deviceId: CLAIM_DEVICE, type: 'hyperv_backup', claimedAt, ...expected },
    ]);
  });

  it('hands every refresher the identity of the command it is preparing', async () => {
    const seen: unknown[] = [];
    deliveryRefreshers.software_install = async (p, ctx) => {
      seen.push(ctx);
      return p;
    };

    await prepareClaimedCommandsForDelivery([
      { id: 'cmd-sw', type: 'software_install', deviceId: CLAIM_DEVICE, payload: { s3Key: 'k' }, executedAt: claimedAt },
    ]);

    expect(seen).toEqual([
      { commandId: 'cmd-sw', deviceId: CLAIM_DEVICE, type: 'software_install', claimedAt },
    ]);
  });

  it('delivers the refreshed storage destination on the claimed path', async () => {
    deliveryRefreshers.backup_restore = async (p) => {
      const { providerConfigRef: _ref, ...rest } = p;
      return { ...rest, providerConfig: { bucket: 'b', secretKey: 'fresh-at-delivery' } };
    };

    const out = await prepareClaimedCommandsForDelivery([
      {
        id: 'cmd-restore',
        type: 'backup_restore',
        deviceId: CLAIM_DEVICE,
        payload: { snapshotId: 's', provider: 's3', providerConfigRef: { configId: 'c', orgId: 'o' } },
        executedAt: claimedAt,
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0]!.payload).toEqual({
      snapshotId: 's',
      provider: 's3',
      providerConfig: { bucket: 'b', secretKey: 'fresh-at-delivery' },
    });
  });

  it('a refused delivery expires the claimed row instead of releasing it for another claim', async () => {
    const { CommandDeliveryRefusedError } = await import('./commandDeliveryRefusal');
    deliveryRefreshers.backup_restore = async () => {
      throw new CommandDeliveryRefusedError('destination no longer resolves');
    };

    const out = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-restore', type: 'backup_restore', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt },
      { id: 'cmd-plain', type: 'script', deviceId: CLAIM_DEVICE, payload: { a: 1 }, executedAt: claimedAt },
    ]);

    expect(out.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledWith(
      'cmd-restore',
      claimedAt,
      'same_transaction',
      'destination no longer resolves',
    );
  });

  it('refreshPayloadForDelivery expires a refused claim on the enqueue-time push', async () => {
    const { CommandDeliveryRefusedError } = await import('./commandDeliveryRefusal');
    deliveryRefreshers.backup_restore = async () => {
      throw new CommandDeliveryRefusedError('destination no longer resolves');
    };

    await expect(
      refreshPayloadForDelivery('backup_restore', {}, {
        commandId: 'cmd-push',
        deviceId: CLAIM_DEVICE,
        type: 'backup_restore',
        claimedAt,
      }),
    ).resolves.toBeNull();

    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledWith(
      'cmd-push',
      claimedAt,
      'later',
      'destination no longer resolves',
    );
  });
  it('a deferred delivery releases the claimed row with its reason for a later attempt, without an error report', async () => {
    const { CommandDeliveryDeferredError } = await import('./commandDeliveryRefusal');
    deliveryRefreshers.backup_restore = async () => {
      throw new CommandDeliveryDeferredError('index still being prepared');
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await prepareClaimedCommandsForDelivery([
      { id: 'cmd-restore', type: 'backup_restore', deviceId: CLAIM_DEVICE, payload: {}, executedAt: claimedAt },
      { id: 'cmd-plain', type: 'script', deviceId: CLAIM_DEVICE, payload: { a: 1 }, executedAt: claimedAt },
    ]);

    expect(out.map((cmd) => cmd.id)).toEqual(['cmd-plain']);
    expect(expireRefusedClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-restore', claimedAt, 'same_transaction', 'index still being prepared');
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('refreshPayloadForDelivery releases a deferred claim with its reason on the enqueue-time push, without an error report', async () => {
    const { CommandDeliveryDeferredError } = await import('./commandDeliveryRefusal');
    deliveryRefreshers.backup_restore = async () => {
      throw new CommandDeliveryDeferredError('index still being prepared');
    };

    await expect(
      refreshPayloadForDelivery('backup_restore', {}, {
        commandId: 'cmd-push',
        deviceId: CLAIM_DEVICE,
        type: 'backup_restore',
        claimedAt,
      }),
    ).resolves.toBeNull();

    expect(expireRefusedClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-push', claimedAt, 'later', 'index still being prepared');
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});

// #6958 Review Focus 1: a command queued for a new agent must not be delivered
// if the device reports an older agent by the time it is claimed (a downgrade
// between enqueue and delivery). The gate lives in the SHIPPED software_install
// refresher, so the heartbeat batch AND the enqueue-time push both run it.
describe('software_install claim-time agent gate (#6958)', () => {
  const OLD = '0.124.0';
  const scriptPayload = {
    deploymentId: 'dep-1',
    retryCount: 0,
    downloadUrl: 'https://dl/pkg.zip',
    fileType: 'zip',
    postInstallScript: { language: 'powershell', content: 'x', parameters: {}, timeoutSeconds: 600 },
  };
  const claim = (payload: unknown) => ({
    id: 'cmd-sw',
    type: 'software_install',
    deviceId: CLAIM_DEVICE,
    payload,
    executedAt: claimedAt,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    failClaimedSecretCommandsMock.mockImplementation(async (claimed: unknown[]) => claimed);
    isS3ConfiguredMock.mockReturnValue(false);
    deviceAgentRowsMock.mockReset();
    deviceWhereArgs.length = 0;
  });

  it('reads the agent version of the claimed command\'s OWN device', async () => {
    deviceAgentRowsMock.mockResolvedValue([{ agentVersion: MIN_AGENT_VERSION_INSTALL_SCRIPTS }]);
    const otherDevice = '88888888-8888-4888-8888-888888888888';
    await prepareClaimedCommandsForDelivery([{ ...claim(scriptPayload), deviceId: otherDevice }]);
    expect(deviceWhereArgs).toHaveLength(1);
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const query = new PgDialect().sqlToQuery(deviceWhereArgs[0] as never);
    expect(query.sql).toContain('"devices"."id"');
    expect(query.params).toEqual([otherDevice]);
  });

  it('(m) a queued script/zip install claimed while the device reports an old agent is refused, expired, never delivered', async () => {
    deviceAgentRowsMock.mockResolvedValue([{ agentVersion: OLD }]);

    const out = await prepareClaimedCommandsForDelivery([claim(scriptPayload)]);

    expect(out).toEqual([]);
    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledWith(
      'cmd-sw',
      claimedAt,
      'same_transaction',
      `agent_update_required (minimum agent ${MIN_AGENT_VERSION_INSTALL_SCRIPTS})`,
    );
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
  });

  it('(m) the enqueue-time push refuses the same command the same way', async () => {
    deviceAgentRowsMock.mockResolvedValue([{ agentVersion: 'dev' }]);

    const outcome = await refreshClaimedPayloadForPush('software_install', { ...scriptPayload }, {
      commandId: 'cmd-push', deviceId: CLAIM_DEVICE, type: 'software_install', claimedAt,
    });

    expect(outcome).toEqual({ ok: false, refusal: expect.stringMatching(/^agent_update_required/) });
    expect(expireRefusedClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-push', claimedAt, 'later', expect.stringMatching(/^agent_update_required/));
  });

  it.each([
    ['a pre-install script', { preInstallScript: { content: 'x' } }],
    ['a post-install script', { postInstallScript: { content: 'x' } }],
    ['fileType zip', { fileType: 'zip' }],
  ])('gates %s', async (_label, extra) => {
    deviceAgentRowsMock.mockResolvedValue([{ agentVersion: OLD }]);
    const out = await prepareClaimedCommandsForDelivery([claim({ deploymentId: 'd', fileType: 'exe', ...extra })]);
    expect(out).toEqual([]);
  });

  it('delivers to an agent at the minimum version', async () => {
    deviceAgentRowsMock.mockResolvedValue([{ agentVersion: MIN_AGENT_VERSION_INSTALL_SCRIPTS }]);
    const out = await prepareClaimedCommandsForDelivery([claim(scriptPayload)]);
    expect(out.map((c) => c.id)).toEqual(['cmd-sw']);
    expect(expireRefusedClaimedCommandDeliveryMock).not.toHaveBeenCalled();
  });

  it('a plain install reads no device row and is delivered to any agent', async () => {
    const out = await prepareClaimedCommandsForDelivery([claim({ deploymentId: 'd', fileType: 'msi', downloadUrl: 'https://dl/a.msi' })]);
    expect(out.map((c) => c.id)).toEqual(['cmd-sw']);
    expect(deviceAgentRowsMock).not.toHaveBeenCalled();
  });

  it('an unreadable device row is NOT treated as an old agent: released (reversible), not expired', async () => {
    deviceAgentRowsMock.mockResolvedValue([]);
    const out = await prepareClaimedCommandsForDelivery([claim(scriptPayload)]);
    expect(out).toEqual([]);
    expect(expireRefusedClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-sw', claimedAt, 'same_transaction', DELIVERY_PREPARATION_FAILED_MESSAGE);
  });
});

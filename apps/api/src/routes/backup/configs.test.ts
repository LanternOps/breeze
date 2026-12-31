import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
vi.mock('../../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
import { Hono } from 'hono';
import { configsRoutes } from './configs';
import { __setLookupForTests } from '../../services/urlSafety';
import { backupWriteRefusalMessage } from '../../services/backupStorageWriteDelivery';

const CONFIG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'for', 'returning', 'set', 'values']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const checkBackupProviderCapabilitiesMock = vi.fn();
const s3SendMock = vi.fn();
const s3ClientCtorMock = vi.fn();
const deleteMock = vi.fn(() => chainMock([]));
const recordCredentialChangeMock = vi.fn(async () => undefined);
// Tracks whether a statement runs inside withDbTransaction.
const txn = { depth: 0, log: [] as string[] };

// The local-destination probe writes to the API host's filesystem. Pass it
// through, but keep spies so a test can prove the probe never ran.
const fsSpies = vi.hoisted(() => ({ mkdir: vi.fn(), actualMkdir: undefined as unknown as (...args: any[]) => any }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsSpies.actualMkdir = actual.mkdir as any;
  fsSpies.mkdir.mockImplementation(actual.mkdir as any);
  return { ...actual, mkdir: fsSpies.mkdir };
});

vi.mock('../../services/backupStorageCredentialHistory', () => ({
  recordCredentialChange: (...args: unknown[]) => recordCredentialChangeMock(...(args as [])),
}));

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
    // Default-destination demote + promote run in one transaction so a failed
    // write can't leave the org with no default. The tx routes through the same
    // insert/update mocks, so assertions below see every statement.
    transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        select: (...args: unknown[]) => selectMock(...(args as [])),
        insert: (...args: unknown[]) => insertMock(...(args as [])),
        update: (...args: unknown[]) => updateMock(...(args as [])),
      }),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => {
    txn.depth += 1;
    try {
      return await fn();
    } finally {
      txn.depth -= 1;
    }
  }),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // `assertSafeUrl` (urlSafety) now carries the #1105 held-context tripwire, and
  // probeS3Config calls it — without this export the partial mock turns every
  // S3 "test connection" case into a module error instead of a policy result.
  assertOutsideHeldDbContext: vi.fn(),
}));

vi.mock('../../db/schema', () => ({
  backupConfigs: {
    id: 'backup_configs.id',
    orgId: 'backup_configs.org_id',
    name: 'backup_configs.name',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    configId: 'backup_snapshots.config_id',
  },
}));

vi.mock('../../jobs/backupRetention', () => ({
  // D18 W01 (§3.6): faithful enough for these tests -- identity is
  // provider + endpoint + bucket (or local path), excluding any prefix.
  normalizeStorageIdentity: (provider: string, cfg: Record<string, unknown>) =>
    `${provider}::${cfg.endpoint ?? ''}::${cfg.bucket ?? cfg.path ?? ''}`,
}));

vi.mock('../../services/backupSnapshotStorage', () => ({
  checkBackupProviderCapabilities: (...args: unknown[]) => checkBackupProviderCapabilitiesMock(...(args as [])),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1' },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      token: { sub: 'user-1' },
    });
    return next();
  }),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class S3Client {
    constructor(config: unknown) {
      s3ClientCtorMock(config);
    }
    send = s3SendMock;
    middlewareStack = { addRelativeTo: vi.fn() };
  },
  PutObjectCommand: class PutObjectCommand {
    constructor(public input: unknown) {}
  },
  DeleteObjectCommand: class DeleteObjectCommand {
    constructor(public input: unknown) {}
  },
}));

import { authMiddleware } from '../../middleware/auth';

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: CONFIG_ID,
    orgId: ORG_ID,
    name: 'Primary S3',
    type: 'file',
    provider: 's3',
    providerConfig: {
      bucket: 'backups',
      region: 'us-east-1',
      accessKey: 'key',
      secretKey: 'secret',
    },
    providerCapabilities: null,
    providerCapabilitiesCheckedAt: null,
    isActive: true,
    createdAt: new Date('2026-03-31T00:00:00.000Z'),
    updatedAt: new Date('2026-03-31T00:00:00.000Z'),
    ...overrides,
  };
}

describe('backup config routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    insertMock.mockReset();
    updateMock.mockReset();
    checkBackupProviderCapabilitiesMock.mockReset();
    s3SendMock.mockReset();
    s3ClientCtorMock.mockReset();
    __setLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    selectMock.mockImplementation(() => chainMock([]));
    insertMock.mockImplementation(() => chainMock([]));
    updateMock.mockImplementation(() => chainMock([]));
    deleteMock.mockReset();
    deleteMock.mockImplementation(() => chainMock([]));
    recordCredentialChangeMock.mockReset();
    recordCredentialChangeMock.mockImplementation(async () => { txn.log.push(`record:${txn.depth}`); });
    txn.depth = 0;
    txn.log = [];
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', configsRoutes);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __setLookupForTests(null);
    delete process.env.IS_HOSTED;
  });

  // IS_HOSTED is unset here, which is the fail-closed default: RFC1918 is
  // blocked. The self-host opt-out is exercised separately below.
  it.each([
    ['cloud metadata', '169.254.169.254'],
    ['loopback', '127.0.0.1'],
    ['RFC1918', '10.0.0.5'],
  ])('rejects an S3 endpoint resolving to %s before sending a request', async (_label, address) => {
    __setLookupForTests(async () => [{ address, family: 4 }]);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 'https://tenant-storage.example.test',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.status).toBe('failed');
    expect(body.error).toContain('S3 endpoint is not reachable');
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  it('does not reject a publicly resolving S3 endpoint', async () => {
    __setLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 'https://tenant-storage.example.test',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
    s3SendMock.mockResolvedValue({});
    checkBackupProviderCapabilitiesMock.mockResolvedValue({
      objectLock: { supported: true, error: null },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(s3SendMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the outcome of a failed connection test on the destination, with a reason code', async () => {
    __setLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    const providerConfig = { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' };
    selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig })]));
    const update: Record<string, any> = {
      set: vi.fn((values: Record<string, unknown>) => {
        update.returning = () => Promise.resolve([makeConfig({ providerConfig, ...values })]);
        return update;
      }),
      where: vi.fn(() => update),
    };
    updateMock.mockReturnValueOnce(update as never);
    s3SendMock.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND storage.example.test'), { code: 'ENOTFOUND' }));

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'failed', reason: 'host_not_found' });
    expect(body.config.lastTest).toEqual({ status: 'failed', reason: 'host_not_found', checkedAt: body.checkedAt });
  });

  // #12664: backups, restores and verifies refuse a non-HTTPS storage endpoint
  // (insecure_endpoint). The connection test must refuse it with the same
  // message, before any DNS lookup or request, or it tests green on a
  // destination every backup then fails against.
  it.each([
    ['http://minio.lan:9000'],
    ['HTTP://MINIO.LAN:9000'],
    ['  http://storage.example.test/  '],
  ])('fails the connection test for a plain-http endpoint (%s) with the backup HTTPS message', async (endpoint) => {
    process.env.IS_HOSTED = 'false';
    const lookup = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
    __setLookupForTests(lookup);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint,
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
    s3SendMock.mockResolvedValue({});
    checkBackupProviderCapabilitiesMock.mockResolvedValue({
      objectLock: { supported: true, error: null },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.status).toBe('failed');
    expect(body.error).toBe(
      'Backups to S3 storage require the storage endpoint to use HTTPS. Change the backup destination endpoint to HTTPS.',
    );
    expect(body.error).toBe(backupWriteRefusalMessage('insecure_endpoint'));
    expect(lookup).not.toHaveBeenCalled();
    expect(s3ClientCtorMock).not.toHaveBeenCalled();
    expect(s3SendMock).not.toHaveBeenCalled();
    expect(checkBackupProviderCapabilitiesMock).not.toHaveBeenCalled();
  });

  // A self-hosted install commonly backs up to MinIO or a NAS on its own LAN.
  // Without the opt-out the probe would refuse every such endpoint — a hard
  // breaking change for self-hosters — while hosted must stay strict.
  it('probes an RFC1918 S3 endpoint when self-host is affirmatively declared', async () => {
    process.env.IS_HOSTED = 'false';
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 'https://minio.lan:9000',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
    s3SendMock.mockResolvedValue({});
    checkBackupProviderCapabilitiesMock.mockResolvedValue({
      objectLock: { supported: true, error: null },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(s3SendMock).toHaveBeenCalledTimes(2);
  });

  it('rejects the same RFC1918 S3 endpoint on hosted', async () => {
    process.env.IS_HOSTED = 'true';
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 'https://minio.lan:9000',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('S3 endpoint is not reachable');
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  // The assertion that proves the self-host opt-out is not a blanket bypass.
  it.each([
    ['self-host', 'false', 'cloud metadata', '169.254.169.254'],
    ['self-host', 'false', 'link-local', '169.254.10.1'],
    ['hosted', 'true', 'cloud metadata', '169.254.169.254'],
    ['hosted', 'true', 'link-local', '169.254.10.1'],
  ])('still rejects %s %s (%s)', async (_mode, isHosted, _label, address) => {
    process.env.IS_HOSTED = isHosted;
    __setLookupForTests(async () => [{ address, family: 4 }]);
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 'https://metadata.example.test',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('S3 endpoint is not reachable');
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  it('redacts storage credentials from config list responses', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'AKIA-PLAINTEXT',
        secretKey: 'secret-plaintext',
        credentials: {
          token: 'nested-token-plaintext',
        },
      },
    })]));

    const res = await app.request('/backup/configs', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].details.bucket).toBe('backups');
    expect(body.data[0].details.accessKey).toEqual({
      redacted: true,
      hasSecret: true,
      masked: '********',
    });
    expect(JSON.stringify(body)).not.toContain('AKIA-PLAINTEXT');
    expect(JSON.stringify(body)).not.toContain('secret-plaintext');
    expect(JSON.stringify(body)).not.toContain('nested-token-plaintext');
  });

  it('redacts storage credentials from single config responses', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.details.secretKey).toEqual({
      redacted: true,
      hasSecret: true,
      masked: '********',
    });
    expect(JSON.stringify(body)).not.toContain('"secret"');
    expect(JSON.stringify(body)).not.toContain('"key"');
  });

  it('returns explicit object lock support on successful S3 config tests', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerCapabilities: {
        objectLock: {
          supported: true,
          error: null,
        },
      },
      providerCapabilitiesCheckedAt: new Date('2026-03-31T01:00:00.000Z'),
    })]));
    s3SendMock.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: {
        supported: true,
        error: null,
      },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.providerCapabilities).toEqual({
      objectLock: {
        supported: true,
        checkedAt: expect.any(String),
        error: null,
      },
    });
    expect(body.config.providerCapabilities.objectLock.supported).toBe(true);
  });

  it('rejects encryption-required configs without enforceable storage encryption', async () => {
    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'Local backups',
        provider: 'local',
        encryption: true,
        details: { path: '/tmp/backups' },
      }),
    });

    expect(res.status).toBe(400);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('creates S3 configs with explicit SSE-KMS encryption enabled', async () => {
    insertMock.mockReturnValueOnce(chainMock([makeConfig({
      encryption: true,
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'key',
        secretKey: 'secret',
        serverSideEncryption: 'aws:kms',
        kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abcd',
      },
    })]));

    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'S3 encrypted backups',
        provider: 's3',
        encryption: true,
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          serverSideEncryption: 'aws:kms',
          kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abcd',
        },
      }),
    });

    expect(res.status).toBe(201);
    const insertValues = insertMock.mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      encryption: true,
    }));
    const body = await res.json();
    expect(body.encryption).toMatchObject({
      enabled: true,
      status: 'enforced',
      mode: 's3-sse-kms',
    });
  });

  it('refuses a destination setting already in the stored encrypted format', async () => {
    const { encryptSecret } = await import('../../services/secretCrypto');
    const foreign = encryptSecret('sealed-elsewhere', { aad: 'psa_connections.credentials' });
    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'S3 backups',
        provider: 's3',
        details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: foreign },
      }),
    });

    expect(res.status).toBe(400);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('refuses an update that puts an encrypted-format value into the destination', async () => {
    const { encryptSecret } = await import('../../services/secretCrypto');
    const foreign = encryptSecret('sealed-elsewhere');
    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ details: { secretKey: foreign } }),
    });

    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('masks a destination read back through the sealed column exactly as before', async () => {
    const { backupConfigs: realBackupConfigs } = await vi.importActual<typeof import('../../db/schema')>('../../db/schema');
    const plain = {
      bucket: 'backups',
      region: 'us-east-1',
      accessKey: 'AKIA-PLAINTEXT',
      secretKey: 'secret-plaintext',
      credentials: { token: 'nested-token-plaintext' },
    };
    const stored = realBackupConfigs.providerConfig.mapToDriverValue(plain);
    expect(String(stored)).not.toContain('secret-plaintext');
    const readBack = realBackupConfigs.providerConfig.mapFromDriverValue(stored as never);

    selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: plain })]));
    const before = await (await app.request(`/backup/configs/${CONFIG_ID}`, { headers: { Authorization: 'Bearer token' } })).json();
    selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: readBack })]));
    const after = await (await app.request(`/backup/configs/${CONFIG_ID}`, { headers: { Authorization: 'Bearer token' } })).json();

    expect(after).toEqual(before);
    expect(after.details.secretKey).toEqual({ redacted: true, hasSecret: true, masked: '********' });
    expect(JSON.stringify(after)).not.toContain('plaintext');
  });

  describe('storage key history', () => {
    it('records the key of a new S3 destination', async () => {
      insertMock.mockReturnValueOnce(chainMock([makeConfig()]));
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Primary S3',
          provider: 's3',
          details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' },
        }),
      });
      expect(res.status).toBe(201);
      expect(recordCredentialChangeMock).toHaveBeenCalledWith({
        orgId: ORG_ID,
        configId: CONFIG_ID,
        previous: null,
        next: { provider: 's3', providerConfig: makeConfig().providerConfig },
      });
    });

    it('records a changed destination with its settings before and after', async () => {
      const before = makeConfig();
      const after = makeConfig({ providerConfig: { bucket: 'backups', region: 'us-east-1', accessKey: 'key2', secretKey: 'secret2' } });
      selectMock.mockReturnValueOnce(chainMock([before]));
      updateMock.mockReturnValueOnce(chainMock([after]));
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key2', secretKey: 'secret2' } }),
      });
      expect(res.status).toBe(200);
      expect(recordCredentialChangeMock).toHaveBeenCalledWith({
        orgId: ORG_ID,
        configId: CONFIG_ID,
        previous: { provider: 's3', providerConfig: before.providerConfig },
        next: { provider: 's3', providerConfig: after.providerConfig },
      });
    });

    it('locks the destination while reading it, and writes the change and its key record in one transaction', async () => {
      const before = makeConfig();
      const after = makeConfig({ providerConfig: { bucket: 'backups', region: 'us-east-1', accessKey: 'key2', secretKey: 'secret2' } });
      const selectChain = chainMock([before]);
      selectMock.mockReturnValueOnce(selectChain);
      updateMock.mockImplementationOnce(() => { txn.log.push(`update:${txn.depth}`); return chainMock([after]); });
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key2', secretKey: 'secret2' } }),
      });
      expect(res.status).toBe(200);
      expect(selectChain.for).toHaveBeenCalledWith('update');
      expect(txn.log).toEqual(['update:1', 'record:1']);
    });

    it('fails the change when its key record cannot be written (the transaction rolls both back)', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
      recordCredentialChangeMock.mockImplementationOnce(async () => { throw new Error('sealing failed'); });
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key2', secretKey: 'secret2' } }),
      });
      expect(res.status).toBe(500);
    });

    it('creates a destination and records its key in one transaction', async () => {
      insertMock.mockImplementationOnce(() => { txn.log.push(`insert:${txn.depth}`); return chainMock([makeConfig()]); });
      await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Primary S3', provider: 's3', details: { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' } }),
      });
      expect(txn.log).toEqual(['insert:1', 'record:1']);
    });

    it('records and deletes a destination in one transaction', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      deleteMock.mockImplementationOnce(() => { txn.log.push(`delete:${txn.depth}`); return chainMock([makeConfig()]); });
      await app.request(`/backup/configs/${CONFIG_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
      expect(txn.log).toEqual(['record:1', 'delete:1']);
    });

    it('records nothing for a change that does not touch the destination settings', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig({ name: 'Renamed' })]));
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(recordCredentialChangeMock).not.toHaveBeenCalled();
    });

    it('records a deleted destination before deleting it, so its key stays listed', async () => {
      const existing = makeConfig();
      const order: string[] = [];
      selectMock.mockReturnValueOnce(chainMock([existing]));
      recordCredentialChangeMock.mockImplementationOnce(async () => { order.push('record'); });
      deleteMock.mockImplementationOnce(() => { order.push('delete'); return chainMock([existing]); });
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(200);
      expect(recordCredentialChangeMock).toHaveBeenCalledWith({
        orgId: ORG_ID,
        configId: CONFIG_ID,
        previous: { provider: 's3', providerConfig: existing.providerConfig },
        next: null,
      });
      expect(order).toEqual(['record', 'delete']);
    });

    it('answers 404 for a destination that does not exist, recording nothing', async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(404);
      expect(recordCredentialChangeMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    });
  });

  it('returns explicit unsupported object lock state for local configs', async () => {
    const localRoot = await mkdtemp(join(tmpdir(), 'breeze-config-local-'));
    vi.stubEnv('BACKUP_LOCAL_ROOT', localRoot);
    const destination = join(localRoot, ORG_ID, CONFIG_ID);
    await mkdir(destination, { recursive: true });
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      provider: 'local',
      providerConfig: { path: destination },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      provider: 'local',
      providerConfig: { path: destination },
      providerCapabilities: {
        objectLock: {
          supported: false,
          error: 'Object lock is only supported for S3 providers',
        },
      },
      providerCapabilitiesCheckedAt: new Date('2026-03-31T01:00:00.000Z'),
    })]));
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: {
        supported: false,
        error: 'Object lock is only supported for S3 providers',
      },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    await rm(localRoot, { recursive: true, force: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.providerCapabilities.objectLock).toMatchObject({
      supported: false,
      error: 'Object lock is only supported for S3 providers',
    });
  });

  it('tests a local destination against its operator directory and leaves the configured path untouched', async () => {
    const localRoot = await mkdtemp(join(tmpdir(), 'breeze-config-local-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'breeze-config-elsewhere-'));
    try {
      vi.stubEnv('BACKUP_LOCAL_ROOT', localRoot);
      const operatorDirectory = join(localRoot, ORG_ID, CONFIG_ID);
      await mkdir(operatorDirectory, { recursive: true });
      const configuredPath = join(elsewhere, 'not-yet-created');
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: configuredPath } })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: configuredPath } })]));
      checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
        objectLock: { supported: false, error: 'Object lock is only supported for S3 providers' },
      });

      const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe('success');
      expect(await readdir(elsewhere)).toEqual([]);
      expect(await readdir(operatorDirectory)).toEqual([]);
    } finally {
      await rm(localRoot, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  async function testLocalDestination(configuredPath: string) {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: configuredPath } })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: configuredPath } })]));
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: { supported: false, error: 'Object lock is only supported for S3 providers' },
    });
    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });
    return { res, body: await res.json() };
  }

  it('reports a local destination as unsupported on this server when no operator storage root is configured', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'breeze-config-elsewhere-'));
    try {
      vi.stubEnv('BACKUP_LOCAL_ROOT', '');
      const { res, body } = await testLocalDestination(join(elsewhere, 'not-yet-created'));

      expect(res.status).toBe(200);
      expect(body.status).toBe('unsupported');
      expect(body.error).toContain('BACKUP_LOCAL_ROOT');
      expect(body.error).not.toContain(elsewhere);
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('reports a local destination as failed when its operator directory does not exist', async () => {
    const localRoot = await mkdtemp(join(tmpdir(), 'breeze-config-local-'));
    try {
      vi.stubEnv('BACKUP_LOCAL_ROOT', localRoot);
      const { res, body } = await testLocalDestination('/stored/endpoint/path');

      expect(res.status).toBe(400);
      expect(body.status).toBe('failed');
      expect(body.error).toContain('does not exist');
      expect(body.error).not.toContain(localRoot);
      expect(await readdir(localRoot)).toEqual([]);
    } finally {
      await rm(localRoot, { recursive: true, force: true });
    }
  });

  it('reports a local destination as failed when its operator directory cannot be used', async () => {
    const localRoot = await mkdtemp(join(tmpdir(), 'breeze-config-local-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'breeze-config-elsewhere-'));
    try {
      vi.stubEnv('BACKUP_LOCAL_ROOT', localRoot);
      await mkdir(join(localRoot, ORG_ID), { recursive: true });
      await symlink(elsewhere, join(localRoot, ORG_ID, CONFIG_ID));
      const { res, body } = await testLocalDestination('/stored/endpoint/path');

      expect(res.status).toBe(400);
      expect(body.status).toBe('failed');
      expect(body.error).toContain('cannot be used');
      expect(body.error).not.toContain(localRoot);
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(localRoot, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('returns an explicit unsupported capability result when object lock cannot be verified', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerCapabilities: {
        objectLock: {
          supported: false,
          error: 'Access denied checking object lock configuration',
        },
      },
      providerCapabilitiesCheckedAt: new Date('2026-03-31T01:00:00.000Z'),
    })]));
    s3SendMock.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: {
        supported: false,
        error: 'Access denied checking object lock configuration',
      },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.providerCapabilities.objectLock).toMatchObject({
      supported: false,
      error: 'Access denied checking object lock configuration',
    });
  });

  it('clears provider capabilities when config details change', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'archive',
        accessKey: 'key',
        secretKey: 'secret',
      },
      providerCapabilities: null,
      providerCapabilitiesCheckedAt: null,
      updatedAt: new Date('2026-03-31T02:00:00.000Z'),
    })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: { bucket: 'archive', region: 'us-east-1' },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: { bucket: 'archive', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' },
      providerCapabilities: null,
      providerCapabilitiesCheckedAt: null,
    }));
  });

  it('preserves existing secrets when clients send masked secret placeholders', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
        credentials: {
          token: 'existing-nested-token',
        },
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'archive',
        region: 'us-east-1',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
        credentials: {
          token: 'existing-nested-token',
        },
      },
      updatedAt: new Date('2026-03-31T02:00:00.000Z'),
    })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: {
          bucket: 'archive',
          region: 'us-east-1',
          secretKey: { redacted: true, hasSecret: true, masked: '********' },
          credentials: {
            token: '********',
          },
        },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: {
        bucket: 'archive',
        region: 'us-east-1',
        secretKey: 'existing-secret-key',
        credentials: {
          token: 'existing-nested-token',
        },
        accessKey: 'existing-access-key',
      },
    }));
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('existing-secret-key');
    expect(JSON.stringify(body)).not.toContain('existing-nested-token');
  });

  // Same origin-binding contract as credentialOriginBinding.ts: a
  // masked/omitted S3 credential must not be carried forward to a new storage
  // endpoint.
  it('refuses to carry masked S3 credentials forward across a storage-endpoint change', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        endpoint: 'https://storage.trusted-vendor.example',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
      },
    })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          endpoint: 'https://storage.other-origin.example',
          accessKey: { redacted: true, hasSecret: true, masked: '********' },
          secretKey: { redacted: true, hasSecret: true, masked: '********' },
        },
      }),
    });

    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('existing-secret-key');
  });

  it('allows a storage-endpoint change when the full credential set is re-entered', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        endpoint: 'https://storage.trusted-vendor.example',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        endpoint: 'https://storage.new-vendor.example',
        accessKey: 'freshly-typed-access-key',
        secretKey: 'freshly-typed-secret-key',
      },
      updatedAt: new Date('2026-03-31T02:00:00.000Z'),
    })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          endpoint: 'https://storage.new-vendor.example',
          accessKey: 'freshly-typed-access-key',
          secretKey: 'freshly-typed-secret-key',
        },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: expect.objectContaining({
        endpoint: expect.stringContaining('storage.new-vendor.example'),
        accessKey: 'freshly-typed-access-key',
        secretKey: 'freshly-typed-secret-key',
      }),
    }));
  });

  it('allows an endpoint change that keeps the same origin without re-entering credentials', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        endpoint: 'https://storage.trusted-vendor.example/old-path',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        endpoint: 'https://storage.trusted-vendor.example',
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
      },
      updatedAt: new Date('2026-03-31T02:00:00.000Z'),
    })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          endpoint: 'https://storage.trusted-vendor.example',
          accessKey: { redacted: true, hasSecret: true, masked: '********' },
          secretKey: { redacted: true, hasSecret: true, masked: '********' },
        },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: expect.objectContaining({
        accessKey: 'existing-access-key',
        secretKey: 'existing-secret-key',
      }),
    }));
  });

  it('bumps approval_generation on every PATCH (site-ceiling gate contract §3)', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig({ name: 'renamed' })]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ name: 'renamed' }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ approvalGeneration: expect.anything() }));
  });

  it('rejects S3 config creation without a region or region-bearing endpoint', async () => {
    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'MinIO backups',
        provider: 's3',
        details: {
          bucket: 'backups',
          region: '',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'minio.internal.example.com',
        },
      }),
    });

    expect(res.status).toBe(400);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('derives and persists the region from an S3-compatible endpoint on create', async () => {
    insertMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-west-004',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 's3.us-west-004.backblazeb2.com',
      },
    })]));

    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'B2 backups',
        provider: 's3',
        details: {
          bucket: 'backups',
          region: '',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 's3.us-west-004.backblazeb2.com',
        },
      }),
    });

    expect(res.status).toBe(201);
    const insertValues = insertMock.mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: expect.objectContaining({ region: 'us-west-004' }),
    }));
  });

  // #6511: the API's S3 config validator has long accepted the AWS-idiomatic
  // accessKeyId/secretAccessKey spelling, but the agent (agent/cmd/breeze-
  // backup/exec_backup.go) reads only accessKey/secretKey. A config saved
  // under just the AWS spelling validated and persisted, then every upload
  // ran with empty agent-side credentials. Canonicalize at the write
  // boundary so whichever spelling was submitted ends up stored under the
  // name the agent actually reads.
  it('canonicalizes accessKeyId/secretAccessKey to accessKey/secretKey on create', async () => {
    insertMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request('/backup/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'AWS-spelled backups',
        provider: 's3',
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKeyId: 'AKID',
          secretAccessKey: 'SAK',
        },
      }),
    });

    expect(res.status).toBe(201);
    const insertValues = insertMock.mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: expect.objectContaining({ accessKey: 'AKID', secretKey: 'SAK' }),
    }));
    const persistedConfig = insertValues.mock.calls[0]?.[0]?.providerConfig;
    expect(persistedConfig.accessKeyId).toBeUndefined();
    expect(persistedConfig.secretAccessKey).toBeUndefined();
  });

  it('canonicalizes accessKeyId/secretAccessKey to accessKey/secretKey on update', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKeyId: 'AKID2',
          secretAccessKey: 'SAK2',
        },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      providerConfig: expect.objectContaining({ accessKey: 'AKID2', secretKey: 'SAK2' }),
    }));
    const persistedConfig = updateSet.mock.calls[0]?.[0]?.providerConfig;
    expect(persistedConfig.accessKeyId).toBeUndefined();
    expect(persistedConfig.secretAccessKey).toBeUndefined();
  });

  // Review finding on this PR: a legacy config stored under ONLY
  // accessKeyId/secretAccessKey (no accessKey/secretKey, no backfill
  // migration) predates this fix and predates the web UI recognizing that
  // spelling in its redacted GET response — so an edit to an unrelated
  // field (e.g. bucket) submits a blank `accessKey: ''` the UI has no way
  // to know is meaningless. The real secret MUST survive that PATCH under
  // its original field name (matching pre-fix behavior) and end up
  // migrated to the canonical name in what gets persisted — never silently
  // wiped to an empty string, which would be unrecoverable.
  it('does not wipe a legacy accessKeyId/secretAccessKey secret when a PATCH sends a blank canonical field', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKeyId: 'REAL_LEGACY_ACCESS_KEY',
        secretAccessKey: 'REAL_LEGACY_SECRET_KEY',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        // Mirrors what a form unaware of the legacy field names would send:
        // bucket/region carried through, credentials blank (not the masked
        // "********" sentinel, since the UI never detected a stored secret).
        details: { bucket: 'archive-renamed', region: 'us-east-1', accessKey: '', secretKey: '' },
      }),
    });

    expect(res.status).toBe(200);
    const updateSet = updateMock.mock.results[0]?.value?.set;
    const persistedConfig = updateSet.mock.calls[0]?.[0]?.providerConfig;
    expect(persistedConfig.accessKey).toBe('REAL_LEGACY_ACCESS_KEY');
    expect(persistedConfig.secretKey).toBe('REAL_LEGACY_SECRET_KEY');
    expect(persistedConfig.bucket).toBe('archive-renamed');
  });

  // The connectivity-test probe must tolerate a config that was already
  // stored under the AWS spelling BEFORE this fix shipped (no backfill
  // migration) — it reads directly off the stored row, not through the
  // create/update canonicalization path.
  it('test-connection succeeds for a config stored with only accessKeyId/secretAccessKey', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKeyId: 'AKID',
        secretAccessKey: 'SAK',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
    s3SendMock.mockResolvedValue({});
    checkBackupProviderCapabilitiesMock.mockResolvedValue({
      objectLock: { supported: true, error: null },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('success');
  });

  describe('destination key prefix (#7081)', () => {
    const s3Details = { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' };

    it('rejects S3 config creation with an invalid prefix', async () => {
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Prefixed', provider: 's3', details: { ...s3Details, prefix: 'a b' } }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('Invalid key prefix');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('stores the normalized prefix on create', async () => {
      insertMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Prefixed', provider: 's3', details: { ...s3Details, prefix: '/acme/' } }),
      });

      expect(res.status).toBe(201);
      const persisted = insertMock.mock.results[0]?.value?.values.mock.calls[0]?.[0]?.providerConfig;
      expect(persisted.prefix).toBe('acme');
    });

    it('drops an empty prefix on create', async () => {
      insertMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Prefixed', provider: 's3', details: { ...s3Details, prefix: ' / ' } }),
      });

      expect(res.status).toBe(201);
      const persisted = insertMock.mock.results[0]?.value?.values.mock.calls[0]?.[0]?.providerConfig;
      expect('prefix' in persisted).toBe(false);
    });

    it('rejects S3 config updates with an invalid prefix', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { ...s3Details, prefix: 'a b' } }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid key prefix');
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('test-connection probes under the normalized stored prefix', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: { ...s3Details, prefix: '/acme/' } })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
      s3SendMock.mockResolvedValue({});
      checkBackupProviderCapabilitiesMock.mockResolvedValue({ objectLock: { supported: true, error: null } });

      const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe('success');
      const putKey = (s3SendMock.mock.calls[0]?.[0] as { input: { Key: string } }).input.Key;
      expect(putKey).toMatch(/^acme\/\.breeze-probe-/);
    });

    // W03: backups to a destination whose stored prefix is invalid are refused
    // at mint, so the connection test must fail too rather than report green.
    it('test-connection fails on a stored prefix that is invalid, without touching storage', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: { ...s3Details, prefix: 'Acme Corp//' } })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
      s3SendMock.mockResolvedValue({});
      checkBackupProviderCapabilitiesMock.mockResolvedValue({ objectLock: { supported: true, error: null } });

      const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.status).toBe('failed');
      expect(body.error).toMatch(/^Invalid key prefix: .+ Backups to this destination are refused until the prefix is corrected\.$/);
      expect(s3SendMock).not.toHaveBeenCalled();
    });

    it('accepts an update that leaves an invalid stored prefix unchanged, keeping it as stored', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: { ...s3Details, prefix: 'Acme Corp' } })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { ...s3Details, region: 'us-west-2', prefix: 'Acme Corp' } }),
      });

      expect(res.status).toBe(200);
      const persisted = updateMock.mock.results[0]?.value?.set.mock.calls[0]?.[0]?.providerConfig;
      expect(persisted).toMatchObject({ region: 'us-west-2', prefix: 'Acme Corp' });
    });

    it('refuses an update that changes an invalid stored prefix to another invalid one', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ providerConfig: { ...s3Details, prefix: 'Acme Corp' } })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { ...s3Details, prefix: 'Acme Corp 2' } }),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('Invalid key prefix');
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('stores the normalized prefix on update', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ details: { ...s3Details, prefix: '/acme/' } }),
      });

      expect(res.status).toBe(200);
      const persisted = updateMock.mock.results[0]?.value?.set.mock.calls[0]?.[0]?.providerConfig;
      expect(persisted.prefix).toBe('acme');
    });
  });

  it('rejects S3 config updates that drop the region without a derivable endpoint', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig()]));

    const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        details: { bucket: 'archive', region: '', accessKey: 'key', secretKey: 'secret' },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('region');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('derives the probe region from the endpoint when a stored region is empty', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeConfig({
      providerConfig: {
        bucket: 'backups',
        region: '',
        accessKey: 'key',
        secretKey: 'secret',
        endpoint: 's3.us-west-004.backblazeb2.com',
      },
    })]));
    updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
    s3SendMock.mockResolvedValue({});
    checkBackupProviderCapabilitiesMock.mockResolvedValue({
      objectLock: { supported: true, error: null },
    });

    const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('success');
    expect(s3ClientCtorMock).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-west-004' }),
    );
  });

  // Sentry BREEZE-P: a scheme-less or otherwise unparseable endpoint used to
  // reach the AWS SDK unmodified and throw a bare `TypeError: Invalid URL`
  // deep inside @smithy/core's endpoint resolver. These tests cover the two
  // places that guard against it: rejecting a bad endpoint at save time
  // (validateS3Details), and normalizing/erroring gracefully at probe time
  // for configs saved before that validation existed.
  describe('S3 endpoint validation (Sentry BREEZE-P)', () => {
    it('rejects S3 config creation with a genuinely malformed endpoint, with a clear message', async () => {
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Broken endpoint',
          provider: 's3',
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: 'not a valid url with spaces',
          },
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(JSON.stringify(body)).toContain('not a valid URL');
      // Deliberately case-insensitive: the raw SDK failure is the string
      // "Invalid URL", and our message is "...is not a valid URL...". A
      // case-SENSITIVE `not.toContain('Invalid URL')` can never fire against
      // our own message, so it would assert nothing.
      expect(JSON.stringify(body)).not.toMatch(/TypeError|\bInvalid URL\b/i);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('accepts a scheme-less endpoint on create (still just a host:port)', async () => {
      insertMock.mockReturnValueOnce(chainMock([makeConfig({
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'minio.internal.example.com:9000',
        },
      })]));

      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'MinIO backups',
          provider: 's3',
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: 'minio.internal.example.com:9000',
          },
        }),
      });

      expect(res.status).toBe(201);
      expect(insertMock).toHaveBeenCalled();

      // The NORMALIZED endpoint must be what lands in the database, not the
      // raw scheme-less string. providerConfig.endpoint is shipped verbatim to
      // the Go agent (jobs/backupWorker.ts -> agent/internal/backup/providers/
      // s3.go), which does no coercion of its own — so persisting the raw value
      // would let this config pass its own connectivity test while every real
      // backup run kept failing on the device.
      const insertValues = insertMock.mock.results[0]?.value?.values;
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
        providerConfig: expect.objectContaining({
          endpoint: 'https://minio.internal.example.com:9000/',
        }),
      }));
    });

    it('persists the normalized endpoint on update (PATCH), not the raw value', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig({
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'https://minio.internal.example.com:9000/',
        },
      })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: 'minio.internal.example.com:9000',
          },
        }),
      });

      expect(res.status).toBe(200);
      const updateValues = updateMock.mock.results[0]?.value?.set;
      expect(updateValues).toHaveBeenCalledWith(expect.objectContaining({
        providerConfig: expect.objectContaining({
          endpoint: 'https://minio.internal.example.com:9000/',
        }),
      }));
    });

    it('rejects a malformed endpoint on update (PATCH) — configUpdateSchema has no superRefine', async () => {
      // The ONLY guard on this path is the hand-rolled validateS3Details call
      // in the PATCH handler: configUpdateSchema cannot carry a superRefine
      // because `provider` is not part of an update payload. If that call is
      // ever removed, this test is what catches it.
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: 'not a valid url with spaces',
          },
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(JSON.stringify(body)).toContain('not a valid URL');
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('rejects a non-http(s) scheme on create (e.g. a pasted s3:// bucket URI)', async () => {
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Pasted s3 URI',
          provider: 's3',
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: 's3://my-bucket',
          },
        }),
      });

      expect(res.status).toBe(400);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('normalizes a stored scheme-less endpoint to https:// before probing', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'minio.internal.example.com:9000',
        },
      })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
      s3SendMock.mockResolvedValue({});
      checkBackupProviderCapabilitiesMock.mockResolvedValue({
        objectLock: { supported: true, error: null },
      });

      const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('success');
      expect(s3ClientCtorMock).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'https://minio.internal.example.com:9000/' }),
      );
    });

    it('surfaces a clear error (not "Invalid URL") when testing a config with a pre-existing malformed endpoint', async () => {
      // Simulates a row saved before endpoint validation existed at the
      // config-save boundary.
      selectMock.mockReturnValueOnce(chainMock([makeConfig({
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'not a valid url with spaces',
        },
      })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));
      checkBackupProviderCapabilitiesMock.mockResolvedValue({
        objectLock: { supported: false, error: null },
      });

      const res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.status).toBe('failed');
      expect(body.error).toContain('not a valid URL');
      expect(body.error).not.toBe('Invalid URL');
      expect(s3ClientCtorMock).not.toHaveBeenCalled();
    });

    it('does not persist a blank endpoint string on create (web form initial state)', async () => {
      // coerceS3EndpointUrl('') returns undefined for a blank endpoint, but
      // `if (endpoint) details.endpoint = endpoint;` used to leave the raw ''
      // from the payload sitting in `details` untouched, so blank rows kept
      // accumulating in provider_config.
      insertMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Blank endpoint',
          provider: 's3',
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: '',
          },
        }),
      });

      expect(res.status).toBe(201);
      const insertValues = insertMock.mock.results[0]?.value?.values;
      const inserted = insertValues.mock.calls[0][0];
      expect(inserted.providerConfig).not.toHaveProperty('endpoint');
    });

    it('does not persist a blank endpoint string on update (PATCH)', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig()]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          details: {
            bucket: 'backups',
            region: 'us-east-1',
            accessKey: 'key',
            secretKey: 'secret',
            endpoint: '',
          },
        }),
      });

      expect(res.status).toBe(200);
      const updateValues = updateMock.mock.results[0]?.value?.set;
      const updated = updateValues.mock.calls[0][0];
      expect(updated.providerConfig).not.toHaveProperty('endpoint');
    });
  });

  // The org DEFAULT destination is what every partner-wide and profile-linked
  // backup resolves to at job time. Demoting the current default and THEN
  // bailing out on a validation/existence error would silently leave the org
  // with no default at all — and their scheduled backups would start skipping
  // with no obvious cause. Validate first; demote+promote atomically.
  describe('network share local destinations are not supported', () => {
    it.each([
      ['a UNC path', '\\\\nas\\breeze'],
      ['an extended UNC path', '\\\\?\\UNC\\nas\\breeze'],
      ['a forward-slash UNC path', '//nas/breeze'],
      ['a device path', '\\\\.\\D:\\breeze'],
      ['a GLOBALROOT path', '\\\\?\\GLOBALROOT\\Device\\WebDavRedirector\\nas\\breeze'],
    ])('refuses to create a local destination on %s', async (_label, path) => {
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'NAS', provider: 'local', details: { path } }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/not supported/);
      expect(insertMock).not.toHaveBeenCalled();
      expect(recordCredentialChangeMock).not.toHaveBeenCalled();
    });

    it.each([
      [{ Path: '\\\\nas\\breeze' }],
      [{ PATH: '\\\\nas\\breeze' }],
      [{}],
    ])('refuses to create a local destination with settings %j', async (details) => {
      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'NAS', provider: 'local', details }),
      });

      expect(res.status).toBe(400);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('refuses to update a local destination to a differently spelled path key', async () => {
      selectMock.mockReturnValue(chainMock([makeConfig({ provider: 'local', providerConfig: { path: '/var/backups/breeze' } })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ details: { path: '/var/backups/breeze', Path: '\\\\nas\\breeze' } }),
      });

      expect(res.status).toBe(400);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('refuses to move a local destination onto a network share', async () => {
      selectMock.mockReturnValue(chainMock([makeConfig({ provider: 'local', providerConfig: { path: '/var/backups/breeze' } })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ details: { path: '\\\\nas\\breeze' } }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/not supported/);
      expect(updateMock).not.toHaveBeenCalled();
    });

    // The destination form re-sends the saved path on every save, so a
    // destination saved on a share is refused the next time it is saved.
    it('refuses to re-save a saved destination that is on a network share', async () => {
      selectMock.mockReturnValue(chainMock([makeConfig({ provider: 'local', providerConfig: { path: '\\\\nas\\breeze' } })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'NAS', details: { path: '\\\\nas\\breeze' } }),
      });

      expect(res.status).toBe(400);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('still accepts an attached-disk local destination', async () => {
      insertMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: 'D:\\BreezeBackups' } })]));

      const res = await app.request('/backup/configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Disk', provider: 'local', details: { path: 'D:\\BreezeBackups' } }),
      });

      expect(res.status).toBe(201);
    });

    it('reports a saved network share destination as unsupported without probing it', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: '\\\\nas\\breeze' } })]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig({ provider: 'local', providerConfig: { path: '\\\\nas\\breeze' } })]));
      checkBackupProviderCapabilitiesMock.mockResolvedValue({ objectLock: { supported: false, error: 'n/a' } });
      // Never create a share-named directory on this host if the probe runs.
      fsSpies.mkdir.mockImplementation(async () => { throw new Error('probe ran'); });
      let res: Response;
      try {
        res = await app.request(`/backup/configs/${CONFIG_ID}/test`, {
          method: 'POST',
          headers: { Authorization: 'Bearer token' },
        });
      } finally {
        fsSpies.mkdir.mockImplementation(fsSpies.actualMkdir);
      }

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.status).toBe('failed');
      expect(body.error).toMatch(/not supported/);
      expect(fsSpies.mkdir).not.toHaveBeenCalled();
    });
  });

  describe('default destination', () => {
    it('does not demote the current default when the target config does not exist', async () => {
      selectMock.mockReturnValue(chainMock([])); // no such config in this org

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDefault: true }),
      });

      expect(res.status).toBe(404);
      // Nothing was written — the previous default is untouched.
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('does not demote the current default when the update fails validation', async () => {
      // Existing local-provider config; enabling encryption on it is rejected.
      selectMock.mockReturnValue(
        chainMock([makeConfig({ provider: 'local', providerConfig: { path: '/backups' } })]),
      );

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDefault: true, encryption: true }),
      });

      expect(res.status).toBe(400);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('demotes the previous default when promoting a config', async () => {
      selectMock.mockReturnValue(chainMock([makeConfig()]));
      updateMock.mockReturnValue(chainMock([makeConfig({ isDefault: true })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDefault: true }),
      });

      expect(res.status).toBe(200);
      // One UPDATE demotes the old default, one promotes this config.
      expect(updateMock).toHaveBeenCalledTimes(2);
      const sets = updateMock.mock.results.flatMap((r: any) =>
        r.value.set.mock.calls.map((c: any[]) => c[0]),
      );
      expect(sets).toContainEqual(expect.objectContaining({ isDefault: false }));
      expect(sets).toContainEqual(expect.objectContaining({ isDefault: true }));
    });
  });

  describe('D18 W01 -- storage_identity_changed warning', () => {
    it('warns (does not block) when an s3 endpoint edit changes storage identity for a config with snapshots', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeConfig({
          provider: 's3',
          providerConfig: { bucket: 'b', region: 'us-east-1', endpoint: 'old.example.com' },
        })])) // current
        .mockReturnValueOnce(chainMock([{ id: 'snap-1' }])); // existingSnapshot check
      updateMock.mockReturnValueOnce(chainMock([makeConfig({
        provider: 's3',
        providerConfig: { bucket: 'b', region: 'us-east-1', endpoint: 'new.example.com' },
      })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ details: { bucket: 'b', region: 'us-east-1', endpoint: 'new.example.com' } }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.warnings).toEqual(['storage_identity_changed']);
    });

    it('always includes warnings (empty) when the edit does not change storage identity', async () => {
      selectMock.mockReturnValueOnce(chainMock([makeConfig()]));
      updateMock.mockReturnValueOnce(chainMock([makeConfig({ name: 'Renamed' })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.warnings).toEqual([]);
    });

    it('omits the warning when identity changed but the config has no snapshot rows', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeConfig({
          provider: 's3',
          providerConfig: { bucket: 'b', region: 'us-east-1', endpoint: 'old.example.com' },
        })])) // current
        .mockReturnValueOnce(chainMock([])); // existingSnapshot check -- none
      updateMock.mockReturnValueOnce(chainMock([makeConfig({
        provider: 's3',
        providerConfig: { bucket: 'b', region: 'us-east-1', endpoint: 'new.example.com' },
      })]));

      const res = await app.request(`/backup/configs/${CONFIG_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ details: { bucket: 'b', region: 'us-east-1', endpoint: 'new.example.com' } }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.warnings).toEqual([]);
    });
  });
});

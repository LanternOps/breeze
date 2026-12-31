import { PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX } from '../../middleware/provenSecondFactor';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { Readable } from 'node:stream';
import { bmrRoutes, bmrPublicRoutes, enforcePublicRateLimit, BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT } from './bmr';
import { hashRecoveryToken, issueRecoverySessionRenewal } from '../../services/recoveryBootstrap';
import { recoveryCredentialMintResourceDigest } from '../../services/mfaStepUpGrant';
import { SortedSetRedisFake } from '../../__tests__/helpers/sortedSetRedisFake';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SNAPSHOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const TOKEN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const VALID_RECOVERY_TOKEN = `brz_rec_${'a'.repeat(64)}`;
const EXPIRED_RECOVERY_TOKEN = `brz_rec_${'b'.repeat(64)}`;
const REVOKED_RECOVERY_TOKEN = `brz_rec_${'c'.repeat(64)}`;
const USED_RECOVERY_TOKEN = `brz_rec_${'d'.repeat(64)}`;
const LIMITED_RECOVERY_TOKEN = `brz_rec_${'e'.repeat(64)}`;

vi.mock('../../services', () => ({}));

// Lets a test drop the token-mode download descriptor from an otherwise real
// bootstrap (#7081 R19 guard); false = the real builder, unchanged.
const bootstrapHook = vi.hoisted(() => ({ dropDownload: false }));
vi.mock('../../services/recoveryBootstrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/recoveryBootstrap')>();
  return {
    ...actual,
    buildAuthenticatedBootstrapPayload: (...args: Parameters<typeof actual.buildAuthenticatedBootstrapPayload>) => {
      const payload = actual.buildAuthenticatedBootstrapPayload(...args);
      return bootstrapHook.dropDownload ? { ...payload, bootstrap: { ...payload.bootstrap, download: null } } : payload;
    },
  };
});

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'onConflictDoNothing', 'orderBy', 'offset', 'leftJoin', 'innerJoin']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const authorizeResilienceResourcesMock = vi.fn();
const transactionMock = vi.fn(async (callback: (tx: any) => unknown) => callback({
  select: (...args: unknown[]) => selectMock(...(args as [])),
  insert: (...args: unknown[]) => insertMock(...(args as [])),
  update: (...args: unknown[]) => updateMock(...(args as [])),
}));
let authState = {
  principal: { kind: 'user_session' as const },
  user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
  scope: 'organization' as const,
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'factor' },
};
let permissionsState: any;

const { userIsMfaProtectedMock, requireFreshMfaStepUpMock, validateStepUpGrantMock, consumeStepUpGrantMock } = vi.hoisted(() => ({
  userIsMfaProtectedMock: vi.fn(),
  requireFreshMfaStepUpMock: vi.fn(),
  validateStepUpGrantMock: vi.fn(),
  consumeStepUpGrantMock: vi.fn(),
}));
vi.mock('../auth/helpers', () => ({
  userIsMfaProtected: userIsMfaProtectedMock,
  requireFreshMfaStepUp: requireFreshMfaStepUpMock,
}));
vi.mock('../../services/authEpochs', () => ({ getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 2 })) }));
vi.mock('../../services/mfaStepUpGrant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/mfaStepUpGrant')>()),
  validateStepUpGrant: validateStepUpGrantMock,
  consumeStepUpGrant: consumeStepUpGrantMock,
}));
vi.mock('../../db', () => ({
  hasDbAccessContext: () => false,
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    transaction: (...args: unknown[]) => transactionMock(...(args as [any])),
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  // Passthrough mock, same shape as restore.test.ts: D9's org-scoping fix
  // wraps everything after the token lookup in withDbAccessContext(...),
  // and this mocked suite doesn't exercise real RLS — it just needs the
  // context param ignored and `fn` invoked so the route logic still runs.
  withDbAccessContext: vi.fn((_context: unknown, fn: () => any) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupSnapshotOrigins: {
    snapshotDbId: 'backup_snapshot_origins.snapshot_db_id',
    originSnapshotId: 'backup_snapshot_origins.origin_snapshot_id',
    originOrgId: 'backup_snapshot_origins.origin_org_id',
    originDeviceId: 'backup_snapshot_origins.origin_device_id',
    originStorageIdentity: 'backup_snapshot_origins.origin_storage_identity',
  },
  backupSnapshotFiles: {
    id: 'backup_snapshot_files.id',
    snapshotDbId: 'backup_snapshot_files.snapshot_db_id',
    backupPath: 'backup_snapshot_files.backup_path',
  },
  backupSnapshotRetirements: {
    orgId: 'backup_snapshot_retirements.org_id',
    deviceId: 'backup_snapshot_retirements.device_id',
    snapshotId: 'backup_snapshot_retirements.snapshot_id',
    storageIdentity: 'backup_snapshot_retirements.storage_identity',
  },
  bareMetalRecoveries: {
    id: 'bare_metal_recoveries.id',
    orgId: 'bare_metal_recoveries.org_id',
    deviceId: 'bare_metal_recoveries.device_id',
    snapshotId: 'bare_metal_recoveries.snapshot_id',
    recoveryTokenId: 'bare_metal_recoveries.recovery_token_id',
    identity: 'bare_metal_recoveries.identity',
    codeHash: 'bare_metal_recoveries.code_hash',
    codeExpiresAt: 'bare_metal_recoveries.code_expires_at',
    codeUsedAt: 'bare_metal_recoveries.code_used_at',
    nonceHash: 'bare_metal_recoveries.nonce_hash',
    status: 'bare_metal_recoveries.status',
    target: 'bare_metal_recoveries.target',
    plan: 'bare_metal_recoveries.plan',
    result: 'bare_metal_recoveries.result',
    failureReason: 'bare_metal_recoveries.failure_reason',
    warnings: 'bare_metal_recoveries.warnings',
    createdBy: 'bare_metal_recoveries.created_by',
    createdAt: 'bare_metal_recoveries.created_at',
    updatedAt: 'bare_metal_recoveries.updated_at',
    mediaBootedAt: 'bare_metal_recoveries.media_booted_at',
    plannedAt: 'bare_metal_recoveries.planned_at',
    restoringAt: 'bare_metal_recoveries.restoring_at',
    validatedAt: 'bare_metal_recoveries.validated_at',
    rebootedAt: 'bare_metal_recoveries.rebooted_at',
    checkedInAt: 'bare_metal_recoveries.checked_in_at',
    completedAt: 'bare_metal_recoveries.completed_at',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    jobId: 'backup_snapshots.job_id',
    configId: 'backup_snapshots.config_id',
    orgId: 'backup_snapshots.org_id',
    deviceId: 'backup_snapshots.device_id',
    snapshotId: 'backup_snapshots.snapshot_id',
    size: 'backup_snapshots.size',
    fileCount: 'backup_snapshots.file_count',
    hardwareProfile: 'backup_snapshots.hardware_profile',
    systemStateManifest: 'backup_snapshots.system_state_manifest',
    storageIdentity: 'backup_snapshots.storage_identity',
    bareMetalRestorable: 'backup_snapshots.bare_metal_restorable',
    bareMetalReasons: 'backup_snapshots.bare_metal_reasons',
  },
  restoreJobs: {
    id: 'restore_jobs.id',
    status: 'restore_jobs.status',
    recoveryTokenId: 'restore_jobs.recovery_token_id',
  },
  backupJobs: {
    id: 'backup_jobs.id',
    configId: 'backup_jobs.config_id',
    referencedFiles: 'backup_jobs.referenced_files',
  },
  backupConfigs: {
    id: 'backup_configs.id',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
    hostname: 'devices.hostname',
    osType: 'devices.os_type',
    architecture: 'devices.architecture',
    displayName: 'devices.display_name',
  },
  recoveryMediaArtifacts: {
    id: 'recovery_media_artifacts.id',
    orgId: 'recovery_media_artifacts.org_id',
    tokenId: 'recovery_media_artifacts.token_id',
    snapshotId: 'recovery_media_artifacts.snapshot_id',
    platform: 'recovery_media_artifacts.platform',
    architecture: 'recovery_media_artifacts.architecture',
    status: 'recovery_media_artifacts.status',
    storageKey: 'recovery_media_artifacts.storage_key',
    checksumSha256: 'recovery_media_artifacts.checksum_sha256',
    checksumStorageKey: 'recovery_media_artifacts.checksum_storage_key',
    signatureFormat: 'recovery_media_artifacts.signature_format',
    signatureStorageKey: 'recovery_media_artifacts.signature_storage_key',
    signingKeyId: 'recovery_media_artifacts.signing_key_id',
    metadata: 'recovery_media_artifacts.metadata',
    createdAt: 'recovery_media_artifacts.created_at',
    signedAt: 'recovery_media_artifacts.signed_at',
    completedAt: 'recovery_media_artifacts.completed_at',
  },
  recoveryBootMediaArtifacts: {
    id: 'recovery_boot_media_artifacts.id',
    orgId: 'recovery_boot_media_artifacts.org_id',
    tokenId: 'recovery_boot_media_artifacts.token_id',
    snapshotId: 'recovery_boot_media_artifacts.snapshot_id',
    bundleArtifactId: 'recovery_boot_media_artifacts.bundle_artifact_id',
    platform: 'recovery_boot_media_artifacts.platform',
    architecture: 'recovery_boot_media_artifacts.architecture',
    mediaType: 'recovery_boot_media_artifacts.media_type',
    status: 'recovery_boot_media_artifacts.status',
    storageKey: 'recovery_boot_media_artifacts.storage_key',
    checksumSha256: 'recovery_boot_media_artifacts.checksum_sha256',
    checksumStorageKey: 'recovery_boot_media_artifacts.checksum_storage_key',
    signatureFormat: 'recovery_boot_media_artifacts.signature_format',
    signatureStorageKey: 'recovery_boot_media_artifacts.signature_storage_key',
    signingKeyId: 'recovery_boot_media_artifacts.signing_key_id',
    metadata: 'recovery_boot_media_artifacts.metadata',
    createdAt: 'recovery_boot_media_artifacts.created_at',
    signedAt: 'recovery_boot_media_artifacts.signed_at',
    completedAt: 'recovery_boot_media_artifacts.completed_at',
  },
  recoveryTokens: {
    id: 'recovery_tokens.id',
    orgId: 'recovery_tokens.org_id',
    deviceId: 'recovery_tokens.device_id',
    snapshotId: 'recovery_tokens.snapshot_id',
    tokenHash: 'recovery_tokens.token_hash',
    restoreType: 'recovery_tokens.restore_type',
    targetConfig: 'recovery_tokens.target_config',
    status: 'recovery_tokens.status',
    createdAt: 'recovery_tokens.created_at',
    expiresAt: 'recovery_tokens.expires_at',
    authenticatedAt: 'recovery_tokens.authenticated_at',
    completedAt: 'recovery_tokens.completed_at',
    usedAt: 'recovery_tokens.used_at',
    negotiatedCapabilities: 'recovery_tokens.negotiated_capabilities',
  },
}));

vi.mock('../../db/schema/recoveryTokens', () => ({
  recoveryTokens: {
    id: 'recovery_tokens.id',
    orgId: 'recovery_tokens.org_id',
    deviceId: 'recovery_tokens.device_id',
    snapshotId: 'recovery_tokens.snapshot_id',
    tokenHash: 'recovery_tokens.token_hash',
    restoreType: 'recovery_tokens.restore_type',
    targetConfig: 'recovery_tokens.target_config',
    status: 'recovery_tokens.status',
    createdAt: 'recovery_tokens.created_at',
    expiresAt: 'recovery_tokens.expires_at',
    authenticatedAt: 'recovery_tokens.authenticated_at',
    completedAt: 'recovery_tokens.completed_at',
    usedAt: 'recovery_tokens.used_at',
    negotiatedCapabilities: 'recovery_tokens.negotiated_capabilities',
  },
}));

const writeRouteAuditMock = vi.fn();
const writeAuditEventMock = vi.fn();

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...(args as [])),
  writeAuditEvent: (...args: unknown[]) => writeAuditEventMock(...(args as [])),
}));

const recordAggregatedRefusalMock = vi.fn();
vi.mock('../../services/refusalAuditAggregator', () => ({
  recordAggregatedRefusal: (...args: unknown[]) => recordAggregatedRefusalMock(...(args as [])),
}));

const rateLimiterMock = vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({
  allowed: true,
  remaining: 9,
  resetAt: new Date(Date.now() + 60_000),
}));

vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => ({
    multi: vi.fn(),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
  })),
}));

const refundRateLimitEntriesMock = vi.fn(async (..._args: unknown[]) => true);

vi.mock('../../services/rate-limit', () => ({
  rateLimiter: (...args: unknown[]) => rateLimiterMock(...(args as [])),
  refundRateLimitEntries: (...args: unknown[]) => refundRateLimitEntriesMock(...args),
}));

const getAuthenticatedRecoveryDownloadTargetMock = vi.fn();

vi.mock('../../services/recoveryDownloadService', () => ({
  getAuthenticatedRecoveryDownloadTarget: (...args: unknown[]) =>
    getAuthenticatedRecoveryDownloadTargetMock(...(args as [])),
}));

const enqueueRecoveryMediaBuildMock = vi.fn(async () => 'recovery-media:1');
const capturedAuthorizationSubject = {
  authorizationPrincipalKind: 'user_session' as const,
  authorizationPrincipalId: 'user-123',
  authorizationGrantRevision: `sha256:${'a'.repeat(64)}`,
  authorizationState: 'pending' as const,
  authorizationDenialCode: null,
  authorizationCheckedAt: null,
};
const captureRecoveryAuthorizationSubjectMock = vi.fn(async (): Promise<any> => capturedAuthorizationSubject);

const resolveRestoreIntegrityMock = vi.hoisted(() => vi.fn(async (_snapshotDbId: string): Promise<unknown> => null));
vi.mock('../../services/backupRestoreIntegrity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/backupRestoreIntegrity')>()),
  resolveRestoreIntegrity: (id: string) => resolveRestoreIntegrityMock(id),
}));

// Recovery integrity enforcement is covered in backupRecoveryIntegrityGate.test.ts;
// here only how authenticate uses its answer.
const ATTESTED_BLOCK = {
  v: 1, mode: 'attested', trust: 'server_verified', snapshotId: 'snap-ext-001',
  objects: [{ role: 'manifest', key: 'snapshots/snap-ext-001/manifest.json', sha256: 'a'.repeat(64), size: 1 }],
};
const evaluateRecoveryIntegrityMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/backupRecoveryIntegrityGate', () => ({
  evaluateRecoveryIntegrity: (...args: unknown[]) => evaluateRecoveryIntegrityMock(...args),
}));

const integrityGate = vi.hoisted(() => ({ check: vi.fn(), record: vi.fn() }));
vi.mock('./restoreIntegrityGate', () => ({
  checkRestoreIntegrityRequest: (...args: unknown[]) => integrityGate.check(...args),
  recordRequestAuthorization: (...args: unknown[]) => integrityGate.record(...args),
  restoreIntegrityResponse: (c: any, check: any) => c.json(check.body, check.status),
}));

vi.mock('../../services/recoveryAuthorizationSubject', () => ({
  captureRecoveryAuthorizationSubject: (...args: unknown[]) =>
    captureRecoveryAuthorizationSubjectMock(...(args as [])),
  RecoveryAuthorizationDeniedError: class extends Error {},
}));

vi.mock('../../jobs/recoveryMediaWorker', () => ({
  enqueueRecoveryMediaBuild: (...args: unknown[]) => enqueueRecoveryMediaBuildMock(...(args as [])),
}));

const enqueueSnapshotFileIndexHydrationMock = vi.fn(async (..._args: unknown[]) => 'job-1');

vi.mock('../../jobs/backupSnapshotFileIndexWorker', () => ({
  enqueueSnapshotFileIndexHydration: (...args: unknown[]) => enqueueSnapshotFileIndexHydrationMock(...(args as [])),
}));

const lookupReleaseManifestAssetForDisplayMock = vi.fn(
  async (_assetName: string, _manifestUrl: string): Promise<{ sha256: string; size: number } | null> => null
);

vi.mock('../../services/releaseArtifactManifest', () => ({
  lookupReleaseManifestAssetForDisplay: (...args: unknown[]) =>
    lookupReleaseManifestAssetForDisplayMock(...(args as [string, string])),
}));

vi.mock('../../services/recoverySigning', () => ({
  getCurrentRecoverySigningKey: vi.fn(() => ({
    keyId: 'current',
    format: 'minisign',
    publicKey: 'RWQTESTMINISIGNPUBLICKEY',
    isCurrent: true,
  })),
  getRecoverySigningKeys: vi.fn(() => [
    {
      keyId: 'current',
      format: 'minisign',
      publicKey: 'RWQTESTMINISIGNPUBLICKEY',
      isCurrent: true,
    },
  ]),
  getRecoverySigningKey: vi.fn((keyId: string) =>
    keyId === 'current'
      ? {
          keyId: 'current',
          format: 'minisign',
          publicKey: 'RWQTESTMINISIGNPUBLICKEY',
          isCurrent: true,
        }
      : null
  ),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    if (permissionsState) {
      c.set('permissions', permissionsState);
    }
    return next();
  }),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
}));

vi.mock('../../services/resilienceSiteAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/resilienceSiteAuthorization')>();
  return {
    ...actual,
    authorizeResilienceResources: (...args: unknown[]) => authorizeResilienceResourcesMock(...args),
  };
});

import { authMiddleware } from '../../middleware/auth';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';

describe('bmr routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    evaluateRecoveryIntegrityMock.mockReset();
    evaluateRecoveryIntegrityMock.mockResolvedValue({ ok: true, integrity: ATTESTED_BLOCK });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    insertMock.mockReset();
    insertMock.mockImplementation(() => chainMock([]));
    updateMock.mockReset();
    updateMock.mockImplementation(() => chainMock([]));
    transactionMock.mockClear();
    transactionMock.mockImplementation(async (callback: (tx: any) => unknown) => callback({
      select: (...args: unknown[]) => selectMock(...(args as [])),
      insert: (...args: unknown[]) => insertMock(...(args as [])),
      update: (...args: unknown[]) => updateMock(...(args as [])),
    }));
    authState = {
      principal: { kind: 'user_session' },
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'factor' },
    };
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    permissionsState = undefined;
    rateLimiterMock.mockResolvedValue({
      allowed: true,
      remaining: 9,
      resetAt: new Date(Date.now() + 60_000),
    });
    getAuthenticatedRecoveryDownloadTargetMock.mockReset();
    captureRecoveryAuthorizationSubjectMock.mockClear();
    captureRecoveryAuthorizationSubjectMock.mockResolvedValue(capturedAuthorizationSubject);
    lookupReleaseManifestAssetForDisplayMock.mockReset();
    lookupReleaseManifestAssetForDisplayMock.mockResolvedValue(null);
    delete process.env.BMR_RECOVERY_ALLOW_QUERY_TOKEN;
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', bmrPublicRoutes);
    app.route('/backup', bmrRoutes);
  });

  it('denies source-site recovery token creation before token or metadata side effects', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        expiresInHours: 24,
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(enqueueRecoveryMediaBuildMock).not.toHaveBeenCalled();
  });

  it('denies an explicit out-of-scope recovery token device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([
      { id: DEVICE_ID, siteId: SITE_A },
    ]));

    const res = await app.request(`/backup/bmr/tokens?deviceId=${OTHER_DEVICE_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
  });

  it('narrows recovery token lists to allowed device sites for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([
        { id: DEVICE_ID, siteId: SITE_A },
        { id: OTHER_DEVICE_ID, siteId: SITE_B },
      ]))
      .mockReturnValueOnce(chainMock([
        { id: SNAPSHOT_ID },
      ]))
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([
        makeTokenSummary({ deviceId: DEVICE_ID }),
      ]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: any) => row.deviceId)).toEqual([DEVICE_ID]);
  });

  it('keeps unrestricted recovery token list behavior unchanged', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([
        makeTokenSummary({ deviceId: DEVICE_ID }),
        makeTokenSummary({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: OTHER_DEVICE_ID }),
      ]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
  });

  it('says for each listed token what it was made for, and never returns the stored object', async () => {
    const stored = {
      targetPaths: { '/home/anna': '/restore/anna', '/srv': '/restore/srv' },
      notes: 'password hunter2',
      providerConfig: { bucket: 'b', secretKey: 'S3CR3T' },
      colour: 'blue',
    };
    const rows = chainMock([
      makeTokenSummary({ restoreType: 'selective', targetConfig: stored }),
      makeTokenSummary({ targetConfig: null }),
    ]);
    // The first read is of the expired tokens.
    selectMock.mockReturnValueOnce(chainMock([])).mockReturnValueOnce(rows);

    const res = await app.request('/backup/bmr/tokens', { headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).data.map((row: any) => row.madeFor)).toEqual([
      { restoreKind: 'selective', mappedPathCount: 2 },
      { restoreKind: 'bare_metal' },
    ]);
    for (const hidden of ['targetConfig', 'anna', '/restore', 'hunter2', 'S3CR3T', 'colour', 'blue']) {
      expect(text).not.toContain(hidden);
    }
    expect(selectMock.mock.calls[1]).toEqual([expect.objectContaining({ targetConfig: 'recovery_tokens.target_config' })]);
  });

  // W09 (#6464): this route mints a bare_metal token WITHOUT going through
  // createBareMetalRecovery, so it carries the same preflight — a referenced
  // snapshot with a KNOWN storage identity is now allowed (hydration is
  // enqueued in the background instead of hard-refusing, replacing #6469).
  it('POST /bmr/tokens bare_metal: referenced snapshot with a known storage identity enqueues hydration and succeeds', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      { id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, referencedFiles: 98411, storageIdentity: 'local::/srv/backups', bareMetalRestorable: true },
    ]));
    insertMock.mockReturnValueOnce(chainMock([makeTokenSummary({ deviceId: DEVICE_ID })]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24 }),
    });

    expect(res.status).toBe(201);
    expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith(SNAPSHOT_ID, 'recovery_create');
  });

  it('POST /bmr/tokens bare_metal: referenced snapshot with UNKNOWN storage identity is still refused at creation (409 snapshot_storage_identity_unknown)', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      { id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, referencedFiles: 98411, storageIdentity: null, bareMetalRestorable: true },
    ]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24 }),
    });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('snapshot_storage_identity_unknown');
    expect(insertMock).not.toHaveBeenCalled();
  });

  // #6470: this route mints a bare_metal token WITHOUT going through
  // createBareMetalRecovery, so it never applied the restorability guard
  // that createBareMetalRecovery (bareMetalRecoveryService.ts) enforces.
  it('POST /bmr/tokens bare_metal: snapshot not bare-metal restorable is refused at creation (409 snapshot_not_bare_metal_restorable), no token minted', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      {
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        referencedFiles: 0,
        storageIdentity: 'local::/srv/backups',
        bareMetalRestorable: false,
        bareMetalReasons: ['unsupported disk layout: LVM'],
      },
    ]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24 }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('snapshot_not_bare_metal_restorable');
    expect(body.reasons).toEqual(['unsupported disk layout: LVM']);
    expect(insertMock).not.toHaveBeenCalled();
  });

  // A never-assessed snapshot (bareMetalReasons null) falls back to a
  // generic reason string, and the restorability guard runs BEFORE the
  // referencedFiles/storageIdentity preflight — an unknown storage identity
  // on a non-restorable snapshot must still surface the restorability
  // refusal, not the (unreached) storage-identity one.
  it('POST /bmr/tokens bare_metal: never-assessed snapshot with unknown storage identity is refused for restorability first, with the fallback reason', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      {
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        referencedFiles: 98411,
        storageIdentity: null,
        bareMetalRestorable: false,
        bareMetalReasons: null,
      },
    ]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24 }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('snapshot_not_bare_metal_restorable');
    expect(body.reasons).toEqual(['snapshot was not assessed for bare-metal restore']);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each(['full', 'bare_metal', 'selective'])('refuses a %s recovery token even for a promoted checkpoint', async (restoreType) => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, bareMetalRestorable: true,
      coverageKind: 'seed_checkpoint', seedPromotedAt: new Date(), seedDroppedAt: null, fileIndexStatus: 'complete',
    }]));
    insertMock.mockReturnValueOnce(chainMock([makeTokenSummary({ deviceId: DEVICE_ID })]));
    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID, restoreType, expiresInHours: 24,
        targetConfig: { targetPaths: { '/home/a.txt': '/restore/a.txt' } },
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'checkpoint_selective_only' });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each([null, 'selection_complete'])('still issues a selective token for ordinary coverage %s', async (coverageKind) => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, bareMetalRestorable: false, coverageKind,
    }]));
    insertMock.mockReturnValueOnce(chainMock([makeTokenSummary({ restoreType: 'selective' })]));
    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'selective' }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ restoreType: 'selective' });
  });

  it('POST /bmr/tokens bare_metal: a restorable snapshot still mints a token', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      {
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        referencedFiles: 0,
        storageIdentity: 'local::/srv/backups',
        bareMetalRestorable: true,
        bareMetalReasons: null,
      },
    ]));
    insertMock.mockReturnValueOnce(chainMock([makeTokenSummary({ deviceId: DEVICE_ID })]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24 }),
    });

    expect(res.status).toBe(201);
    expect(insertMock).toHaveBeenCalled();
  });

  // A file-level token is unaffected: the restore path it drives resolves
  // objects through the provider directly, with no single-prefix confinement.
  it('still issues a non-bare_metal token for a snapshot that references older snapshots', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, referencedFiles: 98411 }]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID, restoreType: 'full',
      expiresAt: new Date('2026-03-30T00:00:00.000Z'), createdAt: new Date('2026-03-29T00:00:00.000Z'),
    }]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'full', expiresInHours: 24 }),
    });

    expect(res.status).toBe(201);
  });

  it('creates a recovery token', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, bareMetalRestorable: true }]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      expiresAt: new Date('2026-03-30T00:00:00.000Z'),
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
    }]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        expiresInHours: 24,
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe(TOKEN_ID);
    expect(body.token.startsWith('brz_rec_')).toBe(true);
    expect(body.requiresRecoveryHelper).toBe(false);
  });

  it('marks a token for a snapshot that references earlier snapshots as helper-only (#12566)', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, referencedFiles: 5 }]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID, restoreType: 'full',
      expiresAt: new Date('2026-03-30T00:00:00.000Z'), createdAt: new Date('2026-03-29T00:00:00.000Z'),
    }]));

    const res = await app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'full', expiresInHours: 24 }),
    });

    expect(res.status).toBe(201);
    expect((await res.json()).requiresRecoveryHelper).toBe(true);
  });

  describe('GET /bmr/tokens device names (#14316)', () => {
    const baseRow = {
      id: TOKEN_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'full',
      status: 'active',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      expiresAt: new Date('2026-12-02T00:00:00Z'),
      authenticatedAt: null,
      completedAt: null,
      usedAt: null,
    };

    it('returns the hostname and display name of the token device', async () => {
      selectMock.mockImplementation(() => chainMock([
        { ...baseRow, deviceHostname: 'host-01', deviceDisplayName: 'Front desk PC' },
      ]));

      const res = await app.request('/backup/bmr/tokens', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].device).toEqual({ hostname: 'host-01', displayName: 'Front desk PC' });
    });

    it('returns device null when the join finds no visible device, and still lists the token', async () => {
      selectMock.mockImplementation(() => chainMock([
        { ...baseRow, deviceHostname: null, deviceDisplayName: null },
      ]));

      const res = await app.request('/backup/bmr/tokens', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(TOKEN_ID);
      expect(body.data[0].device).toBeNull();
    });
  });

  describe('GET /bmr/tokens total', () => {
    it('sends how many tokens there are beside the page', async () => {
      const listed: Array<ReturnType<typeof chainMock>> = [];
      selectMock.mockImplementation(((columns?: Record<string, unknown>) => {
        const chain = chainMock(columns && 'total' in columns ? [{ total: 205 }] : []);
        listed.push(chain);
        return chain;
      }) as any);
      const res = await app.request('/backup/bmr/tokens?limit=100&offset=100', { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      expect((await res.json()).pagination).toEqual({ limit: 100, offset: 100, count: 0, total: 205 });
      // The total counts under the very condition that selects the rows.
      const [rows, total] = listed.slice(-2).map((chain) => (chain as any).where.mock.calls[0][0]);
      expect(rows).toBeDefined();
      expect(total).toBe(rows);
    });
  });

  describe('recovery token second factor', () => {
    const post = (body: Record<string, unknown> = {}) => app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24, ...body }),
    });
    const tokenRows = () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, bareMetalRestorable: true }]));
      insertMock.mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal',
        expiresAt: new Date('2026-03-30T00:00:00.000Z'), createdAt: new Date('2026-03-29T00:00:00.000Z'),
      }]));
    };

    beforeEach(() => {
      userIsMfaProtectedMock.mockReset();
      userIsMfaProtectedMock.mockResolvedValue(true);
      requireFreshMfaStepUpMock.mockReset();
      requireFreshMfaStepUpMock.mockResolvedValue(null);
      validateStepUpGrantMock.mockReset();
      validateStepUpGrantMock.mockResolvedValue(true);
      consumeStepUpGrantMock.mockReset();
      consumeStepUpGrantMock.mockResolvedValue(true);
    });

    const GRANT = '77777777-7777-4777-8777-777777777777';
    const idpSession = () => { authState = { ...authState, token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'idp', sid: 'sid-1' } as any }; };

    it('names the action and the snapshot in the step-up request', async () => {
      idpSession();
      const res = await post();
      expect(res.status).toBe(403);
      expect((await res.json()).stepUp).toEqual({ operation: 'recovery_credential_mint', resource: { kind: 'bmr_token', snapshotId: SNAPSHOT_ID } });
    });

    it('mints a token with a step-up grant bound to this snapshot, spending it after the integrity check and before the insert', async () => {
      tokenRows();
      idpSession();
      const res = await post({ secondFactorGrant: GRANT });
      expect(res.status).toBe(201);
      expect(consumeStepUpGrantMock).toHaveBeenCalledWith(GRANT, {
        userId: 'user-123', operation: 'recovery_credential_mint', authEpoch: 1, mfaEpoch: 2, sid: 'sid-1',
        resourceDigest: recoveryCredentialMintResourceDigest({ kind: 'bmr_token', snapshotId: SNAPSHOT_ID }),
      });
      expect(integrityGate.check.mock.invocationCallOrder[0]!).toBeLessThan(consumeStepUpGrantMock.mock.invocationCallOrder[0]!);
      expect(consumeStepUpGrantMock.mock.invocationCallOrder[0]!).toBeLessThan(insertMock.mock.invocationCallOrder[0]!);
    });

    it('keeps the grant unspent when the integrity check asks for its own confirmation', async () => {
      tokenRows();
      idpSession();
      integrityGate.check.mockResolvedValueOnce({ ok: false, status: 403, body: { code: 'STEP_UP_REQUIRED', error: 'confirm' } });
      const res = await post({ secondFactorGrant: GRANT });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('STEP_UP_REQUIRED');
      expect(consumeStepUpGrantMock).not.toHaveBeenCalled();
    });

    it('mints no token when the grant cannot be spent', async () => {
      tokenRows();
      idpSession();
      consumeStepUpGrantMock.mockResolvedValue(false);
      const res = await post({ secondFactorGrant: GRANT });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('mints no token for a session admitted by tenant policy alone when the user has no factor', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      authState = { ...authState, token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'policy' } as any };
      const res = await post();
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('mints no token for a token with no factor source and no code', async () => {
      authState = { ...authState, token: { sub: 'user-123', mfa: true } as any };
      const res = await post();
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('mints a token when a policy-admitted session sends a fresh authenticator code', async () => {
      tokenRows();
      authState = { ...authState, token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'policy' } as any };
      const res = await post({ reauthMfaCode: '123456' });
      expect(res.status).toBe(201);
      expect(requireFreshMfaStepUpMock).toHaveBeenCalledWith(expect.anything(), 'user-123', '123456', PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX, expect.anything());
    });

    it('mints no token when the code is rejected', async () => {
      requireFreshMfaStepUpMock.mockImplementation(async (c: any) => c.json({ error: 'Invalid credentials' }, 400));
      authState = { ...authState, token: { sub: 'user-123', aep: 1, mep: 2, mfa: true, mfa_src: 'policy' } as any };
      const res = await post({ reauthMfaCode: '000000' });
      expect(res.status).toBe(400);
      expect(insertMock).not.toHaveBeenCalled();
    });
  });

  describe('recovery token integrity', () => {
    const tokenRows = () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, bareMetalRestorable: true }]));
      insertMock.mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal',
        expiresAt: new Date('2026-03-30T00:00:00.000Z'), createdAt: new Date('2026-03-29T00:00:00.000Z'),
      }]));
    };
    const post = (body: Record<string, unknown> = {}) => app.request('/backup/bmr/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, restoreType: 'bare_metal', expiresInHours: 24, ...body }),
    });

    it('answers a step-up request and mints no token', async () => {
      tokenRows();
      integrityGate.check.mockResolvedValueOnce({ ok: false, status: 403, body: { code: 'STEP_UP_REQUIRED', error: 'confirm' } });
      const res = await post({ stepUpGrant: '66666666-6666-4666-8666-666666666666' });
      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
      expect(integrityGate.check).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        snapshotDbId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        commandType: 'bmr_recover',
        stepUpGrant: '66666666-6666-4666-8666-666666666666',
        confirmUnattestedRestore: undefined,
      });
    });

    it('records a confirmed token\'s authorization bound to the token, in the same transaction', async () => {
      tokenRows();
      integrityGate.check.mockResolvedValueOnce({ ok: true, authorizationReason: 'unattested_legacy', confirmationMethod: 'mfa' });
      const res = await post();
      expect(res.status).toBe(201);
      expect(integrityGate.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ snapshotDbId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, commandType: 'bmr_recover' }),
        'unattested_legacy',
        { recoveryTokenId: TOKEN_ID },
        { inCurrentTransaction: true, confirmationMethod: 'mfa' },
      );
    });
  });

  it('returns enriched token metadata without the hash', async () => {
    updateMock.mockReturnValueOnce(chainMock([]));
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        targetConfig: { diskLayout: 'auto' },
        status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        expiresAt: new Date('2026-03-30T00:00:00.000Z'),
        authenticatedAt: null,
        completedAt: null,
        usedAt: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        deviceId: DEVICE_ID,
        configId: '99999999-9999-4999-8999-999999999999',
        snapshotId: 'snap-ext-001',
        label: 'Backup 2026-03-29',
        location: 's3://breeze-backups/org-001/dev-001/2026-03-29',
        timestamp: new Date('2026-03-29T12:34:56.000Z'),
        size: 1234,
        fileCount: 12,
        metadata: { providerType: 's3', storagePrefix: 's3://breeze-backups/org-001/dev-001/2026-03-29' },
        backupType: 'file',
        isIncremental: false,
        hardwareProfile: { cpuCores: 4 },
        systemStateManifest: { drivers: 3 },
      }]))
      .mockReturnValueOnce(chainMock([{
        id: '99999999-9999-4999-8999-999999999999',
        orgId: ORG_ID,
        name: 'Primary S3',
        provider: 's3',
        providerConfig: {
          bucket: 'breeze-backups',
          region: 'us-east-1',
          accessKey: 'abc',
          secretKey: 'def',
        },
        type: 'file',
        schedule: { frequency: 'daily', time: '02:00', timezone: 'UTC' },
        retention: { preset: 'standard' },
        isActive: true,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: DEVICE_ID,
        hostname: 'srv-01',
        displayName: 'Server 01',
        osType: 'windows',
        architecture: 'amd64',
      }]))
      .mockReturnValueOnce(chainMock([]))
      // #12566: the snapshot's job references files from earlier snapshots.
      .mockReturnValueOnce(chainMock([{ referencedFiles: 5 }]));

    const res = await app.request(`/backup/bmr/tokens/${TOKEN_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(TOKEN_ID);
    // Only the recovery helper can sign in for such a snapshot (#12566).
    expect(body.requiresRecoveryHelper).toBe(true);
    expect(body.tokenHash).toBeUndefined();
    expect(body.authenticatedAt).toBeNull();
    expect(body.device.hostname).toBe('srv-01');
    expect(body.bootstrap.version).toBe(1);
    expect(body.bootstrap.minHelperVersion).toBeTruthy();
    expect(body.bootstrap.commandTemplate).toContain('breeze-backup bmr-recover');
    expect(body.bootstrap.download).toMatchObject({
      type: 'breeze_proxy',
      pathPrefix: 'snapshots/snap-ext-001',
    });
    expect(body.linkedRestoreJob).toBeNull();
  });

  it('revokes a recovery token', async () => {
    updateMock.mockReturnValueOnce(chainMock([{ id: TOKEN_ID }]));

    const res = await app.request(`/backup/bmr/tokens/${TOKEN_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: TOKEN_ID, status: 'revoked' });
  });

  it('authenticates a valid recovery token', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        targetConfig: { diskLayout: 'auto' },
        status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null,
        completedAt: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null,
        snapshotId: 'snap-ext-001',
        label: 'Backup 2026-03-29',
        location: 's3://breeze-backups/org-001/dev-001/2026-03-29',
        timestamp: new Date('2026-03-29T12:34:56.000Z'),
        size: 1234,
        fileCount: 12,
        metadata: { providerType: 's3', storagePrefix: 's3://breeze-backups/org-001/dev-001/2026-03-29' },
        backupType: 'file',
        isIncremental: false,
        hardwareProfile: { cpuCores: 4 },
        systemStateManifest: { drivers: 3 },
      }]))
      .mockReturnValueOnce(chainMock([{
        configId: '99999999-9999-4999-8999-999999999999',
      }]))
      .mockReturnValueOnce(chainMock([{
        id: '99999999-9999-4999-8999-999999999999',
        orgId: ORG_ID,
        name: 'Primary S3',
        provider: 's3',
        providerConfig: {
          bucket: 'breeze-backups',
          region: 'us-east-1',
          accessKey: 'abc',
          secretKey: 'def',
        },
        type: 'file',
        schedule: { frequency: 'daily', time: '02:00', timezone: 'UTC' },
        retention: { preset: 'standard' },
        isActive: true,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: DEVICE_ID,
        hostname: 'srv-01',
        osType: 'windows',
      }]));
    updateMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tokenId).toBe(TOKEN_ID);
    expect(body.device.hostname).toBe('srv-01');
    expect(body.snapshot.id).toBe(SNAPSHOT_ID);
    expect(body.snapshot.metadata.providerType).toBe('s3');
    expect(body.version).toBe(1);
    expect(body.minHelperVersion).toBeTruthy();
    expect(body.bootstrap.version).toBe(1);
    expect(body.bootstrap.providerType).toBe('s3');
    expect(body.bootstrap.backupConfig).toMatchObject({
      id: '99999999-9999-4999-8999-999999999999',
      provider: 's3',
      name: 'Primary S3',
    });
    expect(body.bootstrap.download).toMatchObject({
      type: 'breeze_proxy',
      method: 'GET',
      pathPrefix: 'snapshots/snap-ext-001',
    });
    expect(body.bootstrap.snapshot).toMatchObject({
      id: SNAPSHOT_ID,
      snapshotId: 'snap-ext-001',
      backupType: 'file', // #5412: the helper keys ExpectSystemState on this
      metadata: {
        providerType: 's3',
        storagePrefix: 's3://breeze-backups/org-001/dev-001/2026-03-29',
      },
    });
    expect(body.authenticatedAt).toBeTruthy();
    // The decided integrity block rides on the envelope and the bootstrap.
    expect(body.integrity).toEqual(ATTESTED_BLOCK);
    expect(evaluateRecoveryIntegrityMock).toHaveBeenCalledWith({
      snapshotDbId: SNAPSHOT_ID,
      targetDeviceId: DEVICE_ID,
      clientIntegrityProtocolVersion: undefined,
      recoveryTokenId: TOKEN_ID,
    });
  });

  const authenticateRows = (snapshot: Record<string, unknown> = {}) => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null, snapshotId: 'snap-ext-001', label: 'Backup', location: null,
        timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
        metadata: { providerType: 's3' }, backupType: 'file', isIncremental: false,
        hardwareProfile: null, systemStateManifest: null, ...snapshot,
      }]))
      .mockReturnValueOnce(chainMock([{ configId: null }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]));
    updateMock.mockReturnValueOnce(chainMock([]));
  };

  // #7081 R19: a prefixed snapshot's objects live under `<prefix>/`, which
  // only the API's token-mode download resolves; the helper's direct mode
  // reads bare logical keys. So its bootstrap must carry the download
  // descriptor and never the destination's raw configuration.
  const prefixedAuthenticateRows = (root: { keyLayout: string; keyPrefix: string | null }) => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: '99999999-9999-4999-8999-999999999999', snapshotId: 'snap-ext-001', label: 'Backup', location: null,
        timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
        metadata: { providerType: 's3' }, backupType: 'file', isIncremental: false,
        hardwareProfile: null, systemStateManifest: null, ...root,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: '99999999-9999-4999-8999-999999999999', orgId: ORG_ID, name: 'Prefixed S3', provider: 's3',
        providerConfig: { bucket: 'breeze-backups', region: 'us-east-1', prefix: 'msp/acme', accessKey: 'abc', secretKey: 'def' },
        type: 'file', schedule: null, retention: null, isActive: true,
      }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]));
    updateMock.mockReturnValueOnce(chainMock([]));
  };
  const authenticate = () => app.request('/backup/bmr/recover/authenticate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
  });

  it('authenticate refuses v4 before authenticating the token', async () => {
    authenticateRows({ metadata: { manifestFormatVersion: 4 } });
    const res = await authenticate();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'client_manifest_segments_required' });
    expect(updateMock).toHaveBeenCalledTimes(1); // stale-token sweep only
  });

  it('authenticate refuses a previously issued token for a dropped checkpoint before updating it', async () => {
    authenticateRows({ coverageKind: 'seed_checkpoint', seedDroppedAt: new Date() });
    const res = await authenticate();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'checkpoint_selective_only' });
    expect(updateMock).toHaveBeenCalledTimes(1); // stale-token sweep only
  });

  it('authenticate (#7081): a prefixed snapshot gets a token-mode download with the logical path and no raw destination config', async () => {
    prefixedAuthenticateRows({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' });
    const res = await authenticate();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bootstrap.download).toMatchObject({ type: 'breeze_proxy', pathPrefix: 'snapshots/snap-ext-001' });
    expect(JSON.stringify(body)).not.toMatch(/providerConfig|secretKey|accessKey|msp\/acme/);
  });

  it('authenticate (#7081): a prefixed snapshot whose bootstrap lacks a token-mode download is refused 409 recovery_requires_token_mode', async () => {
    bootstrapHook.dropDownload = true;
    try {
      prefixedAuthenticateRows({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' });
      const res = await authenticate();
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toEqual({
        error: 'recovery_requires_token_mode',
        code: 'recovery_requires_token_mode',
        message: 'This snapshot uses a key prefix and can only be recovered with token-mode download. Update the recovery media.',
      });
      // A refusal of its own, not a contradiction of the token's authentication.
      expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'bmr.recovery.bootstrap_refused',
        result: 'failure',
        details: expect.objectContaining({ reason: 'recovery_requires_token_mode' }),
      }));
      expect(writeAuditEventMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'bmr.recovery.authenticate', result: 'failure',
      }));
    } finally {
      bootstrapHook.dropDownload = false;
    }
  });

  it('authenticate (#7081): a legacy snapshot without a download descriptor is unchanged', async () => {
    bootstrapHook.dropDownload = true;
    try {
      prefixedAuthenticateRows({ keyLayout: 'legacy_flat', keyPrefix: null });
      const res = await authenticate();
      expect(res.status).toBe(200);
      expect((await res.json()).bootstrap.download).toBeNull();
    } finally {
      bootstrapHook.dropDownload = false;
    }
  });

  it('authenticate: the bootstrap carries the decided integrity block (override for a confirmed unattested restore)', async () => {
    const block = { v: 1, mode: 'unattested_override', snapshotId: 'snap-ext-001', authorizationId: 'auth-1' };
    evaluateRecoveryIntegrityMock.mockResolvedValueOnce({ ok: true, integrity: block });
    authenticateRows();

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, integrityProtocolVersion: 2 }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.integrity).toEqual(block);
    expect(body.bootstrap.integrity).toEqual(block);
    expect(evaluateRecoveryIntegrityMock).toHaveBeenCalledWith(expect.objectContaining({ clientIntegrityProtocolVersion: 2 }));
  });

  it('authenticate: an integrity refusal is a terminal 409 and the token is not authenticated', async () => {
    evaluateRecoveryIntegrityMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      body: { error: 'recovery_client_update_required', message: 'This recovery tool is too old to check backup integrity.' },
    });
    authenticateRows();

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'recovery_client_update_required',
      message: 'This recovery tool is too old to check backup integrity.',
    });
    // Only the stale-token sweep updates; the token itself is never flipped.
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('authenticate: an integrity lookup failure never returns a bootstrap', async () => {
    evaluateRecoveryIntegrityMock.mockRejectedValueOnce(new Error('statement timeout'));
    authenticateRows();

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, integrityProtocolVersion: 2 }),
    });

    expect(res.status).toBe(500);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('authenticate: legacy client (no capabilities) on a referenced snapshot is refused before the status flips', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null, negotiatedCapabilities: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null, snapshotId: 'snap-ext-001', label: 'Backup', location: null,
        timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
        metadata: { providerType: 's3', providerConfig: { bucket: 'my-bucket' } },
        backupType: 'file', isIncremental: true, hardwareProfile: null,
        systemStateManifest: null, storageIdentity: 's3::::my-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ configId: null }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]))
      // readSnapshotFileIndexState: snapshot row (status complete) + referencedFiles + origins
      .mockReturnValueOnce(chainMock([{
        status: 'complete', manifestSha256: 'a'.repeat(64), externalCount: 3, error: null,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', storageIdentity: 's3::::my-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ referencedFiles: 5 }]))
      .mockReturnValueOnce(chainMock([{ originSnapshotId: 'older' }]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('client_capability_required');
    expect(updateMock.mock.calls.some((c: any[]) => c[0]?.status === 'authenticated')).toBe(false);
  });

  // #12566: a browser Preview with the same token must not be able to use up
  // the allowance the recovery helper needs to renew its download session.
  describe('authenticate: session renewal and refused sign-ins (#12566)', () => {
    const TOKEN_HASH = hashRecoveryToken(VALID_RECOVERY_TOKEN);
    const SIGN_IN_KEY = `bmr:authenticate:token:${TOKEN_HASH}`;
    const RENEWAL_KEY = `bmr:authenticate-renewal:token:${TOKEN_HASH}`;
    const REFUSED_KEY = `bmr:authenticate-refused:token:${TOKEN_HASH}`;
    const rateLimitKeys = () => rateLimiterMock.mock.calls.map((call) => (call as unknown[])[1]);

    beforeEach(() => {
      vi.stubEnv('APP_ENCRYPTION_KEY', 'test-only-app-encryption-key-32chars!');
      refundRateLimitEntriesMock.mockClear();
      refundRateLimitEntriesMock.mockResolvedValue(true);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // The token's snapshot references earlier snapshots and the helper
    // already negotiated the capability, so a capability-less sign-in (the
    // browser Preview) is refused with capability_downgrade.
    const downgradeRows = (snapshotStorageIdentity = 's3::::my-bucket') => {
      selectMock
        .mockReturnValueOnce(chainMock([{
          id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
          restoreType: 'bare_metal', targetConfig: null, status: 'authenticated',
          createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
          authenticatedAt: new Date('2026-03-29T01:00:00.000Z'), completedAt: null,
          negotiatedCapabilities: ['snapshot-file-membership-v1'],
        }]))
        .mockReturnValueOnce(chainMock([{
          id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          configId: null, snapshotId: 'snap-ext-001', label: 'Backup', location: null,
          timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
          metadata: { providerType: 's3', providerConfig: { bucket: 'my-bucket' } },
          backupType: 'file', isIncremental: true, hardwareProfile: null,
          systemStateManifest: null, storageIdentity: snapshotStorageIdentity,
        }]))
        .mockReturnValueOnce(chainMock([{ configId: null }]))
        .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]))
        .mockReturnValueOnce(chainMock([{
          status: 'complete', manifestSha256: 'a'.repeat(64), externalCount: 3, error: null,
          jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', storageIdentity: snapshotStorageIdentity,
        }]))
        .mockReturnValueOnce(chainMock([{ referencedFiles: 5 }]))
        .mockReturnValueOnce(chainMock([{ originSnapshotId: 'older' }]));
    };

    const authenticate = (body: Record<string, unknown>) =>
      app.request('/backup/bmr/recover/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, integrityProtocolVersion: 2, ...body }),
      });

    it('returns a session renewal credential bound to the token on a successful sign-in', async () => {
      authenticateRows();
      const res = await authenticate({});

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.bootstrap.sessionRenewal).toMatch(/^brz_rsr_[A-Za-z0-9_-]{43}$/);
      expect(body.bootstrap.sessionRenewal).toBe(issueRecoverySessionRenewal(TOKEN_HASH));
      expect(body.sessionRenewal).toBe(body.bootstrap.sessionRenewal);
    });

    it('charges a renewal that carries the credential to its own bucket, never the first sign-in bucket', async () => {
      authenticateRows();
      const res = await authenticate({ sessionRenewal: issueRecoverySessionRenewal(TOKEN_HASH) });

      expect(res.status).toBe(200);
      expect(rateLimiterMock).toHaveBeenCalledWith(expect.anything(), RENEWAL_KEY, 3, 3600, 1, { refundOnReject: true });
      expect(rateLimitKeys()).not.toContain(SIGN_IN_KEY);
    });

    it('charges a request with a wrong or foreign credential to the first sign-in bucket', async () => {
      authenticateRows();
      const foreign = issueRecoverySessionRenewal(hashRecoveryToken(`brz_rec_${'f'.repeat(64)}`));
      const res = await authenticate({ sessionRenewal: foreign });

      expect(res.status).toBe(200);
      expect(rateLimitKeys()).toContain(SIGN_IN_KEY);
      expect(rateLimitKeys()).not.toContain(RENEWAL_KEY);
    });

    it('answers 429 with Retry-After before any token lookup when the renewal bucket is full', async () => {
      rateLimiterMock.mockImplementation(async (...args: unknown[]) => ({
        allowed: args[1] !== RENEWAL_KEY,
        remaining: 0,
        resetAt: new Date(Date.now() + 120_000),
      }));
      const res = await authenticate({ sessionRenewal: issueRecoverySessionRenewal(TOKEN_HASH) });

      expect(res.status).toBe(429);
      expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(selectMock).not.toHaveBeenCalled();
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.authenticate',
          reason: 'rate_limited_token',
          sample: { sessionRenewal: 'true' },
        }),
      );
    });

    // Refusals before any token row is found carry no org: counted per
    // source, never one audit row per request.
    it('its own per-source limit: refused with no per-request audit row, counted per source instead', async () => {
      rateLimiterMock.mockImplementation(async (...args: unknown[]) => ({
        allowed: !String(args[1]).startsWith('bmr:authenticate:') || String(args[1]).startsWith('bmr:authenticate:token:'),
        remaining: 0,
        resetAt: new Date(Date.now() + 30_000),
      }));
      const res = await authenticate({});
      expect(res.status).toBe(429);
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'bmr.recovery.authenticate', reason: 'rate_limited', resourceType: 'recovery_token' }),
      );
    });

    it('a malformed token: refused with no per-request audit row, counted per source instead', async () => {
      const res = await authenticate({ token: 'not-a-recovery-token' });
      expect(res.status).toBe(401);
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'bmr.recovery.authenticate', reason: 'invalid_token_format' }),
      );
    });

    it('an unknown token: refused with no per-request audit row, counted per source instead', async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      const res = await authenticate({});
      expect(res.status).toBe(401);
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'bmr.recovery.authenticate', reason: 'invalid_token' }),
      );
    });

    it('moves a capability refusal on a proven-valid token out of the first sign-in bucket', async () => {
      rateLimiterMock.mockImplementation(async (...args: unknown[]) => ({
        allowed: true,
        remaining: 2,
        resetAt: new Date(Date.now() + 60_000),
        entries: args[1] === SIGN_IN_KEY ? ['sign-in-entry'] : ['other-entry'],
      }));
      downgradeRows();
      const res = await authenticate({});

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('capability_downgrade');
      expect(rateLimitKeys()).toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).toHaveBeenCalledWith(expect.anything(), SIGN_IN_KEY, ['sign-in-entry']);
    });

    it('keeps the first sign-in charge when the refused bucket is already full', async () => {
      rateLimiterMock.mockImplementation(async (...args: unknown[]) => ({
        allowed: args[1] !== REFUSED_KEY,
        remaining: 0,
        resetAt: new Date(Date.now() + 60_000),
        entries: ['entry'],
      }));
      downgradeRows();
      const res = await authenticate({});

      expect(res.status).toBe(409);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });

    // Only the two capability refusals move. Every other refusal on a token
    // that was found keeps its first-sign-in charge.
    const chargeEverything = () => rateLimiterMock.mockImplementation(async () => ({
      allowed: true,
      remaining: 2,
      resetAt: new Date(Date.now() + 60_000),
      entries: ['entry'],
    }));

    it('keeps the charge for an expired token', async () => {
      chargeEverything();
      selectMock.mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null,
      }]));
      const res = await authenticate({});

      expect(res.status).toBe(401);
      expect(rateLimitKeys()).not.toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });

    it('keeps the charge for an integrity refusal', async () => {
      chargeEverything();
      evaluateRecoveryIntegrityMock.mockResolvedValueOnce({
        ok: false,
        status: 409,
        body: { error: 'recovery_client_update_required', message: 'too old' },
      });
      authenticateRows();
      const res = await authenticate({});

      expect(res.status).toBe(409);
      expect(rateLimitKeys()).not.toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });

    it('keeps the charge for a negotiation refusal outside the two capability codes', async () => {
      chargeEverything();
      // The helper reports the capability, but the destination drifted.
      downgradeRows('s3::::another-bucket');
      const res = await authenticate({ capabilities: ['snapshot-file-membership-v1'] });

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('storage_identity_drift');
      expect(rateLimitKeys()).not.toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });

    it('never moves a refused renewal out of the renewal bucket', async () => {
      chargeEverything();
      downgradeRows();
      const res = await authenticate({ sessionRenewal: issueRecoverySessionRenewal(TOKEN_HASH) });

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('capability_downgrade');
      expect(rateLimitKeys()).toContain(RENEWAL_KEY);
      expect(rateLimitKeys()).not.toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });

    it('never refunds a sign-in with an unknown token', async () => {
      rateLimiterMock.mockImplementation(async () => ({
        allowed: true,
        remaining: 2,
        resetAt: new Date(Date.now() + 60_000),
        entries: ['entry'],
      }));
      selectMock.mockReturnValueOnce(chainMock([]));
      const res = await authenticate({});

      expect(res.status).toBe(401);
      expect(rateLimitKeys()).toContain(SIGN_IN_KEY);
      expect(rateLimitKeys()).not.toContain(REFUSED_KEY);
      expect(refundRateLimitEntriesMock).not.toHaveBeenCalled();
    });
  });

  it('authenticate (#6490): a SELF-CONTAINED snapshot whose live destination drifted from its pinned identity is refused before the status flips', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null, negotiatedCapabilities: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null, snapshotId: 'snap-ext-001', label: 'Backup', location: null,
        timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
        // Resolved destination is now `new-bucket`; the snapshot was written to `old-bucket`.
        metadata: { providerType: 's3', providerConfig: { bucket: 'new-bucket' } },
        backupType: 'file', isIncremental: false, hardwareProfile: null,
        systemStateManifest: null, storageIdentity: 's3::::old-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ configId: null }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]))
      // readSnapshotFileIndexState: snapshot row (no index) + referencedFiles NULL (self-contained)
      .mockReturnValueOnce(chainMock([{
        status: 'none', manifestSha256: null, externalCount: null, error: null,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', storageIdentity: 's3::::old-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ referencedFiles: null }]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('storage_identity_drift');
    expect(body.message).toContain('backup destination for this device has changed');
    expect(JSON.stringify(body)).not.toContain('old-bucket');
    expect(updateMock.mock.calls.some((c: any[]) => c[0]?.status === 'authenticated')).toBe(false);
  });

  it('authenticate: capable client on a complete index is granted and bootstrap.download.capabilities/bootstrap.snapshot.fileIndex are populated', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal', targetConfig: null, status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'), expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: null, completedAt: null, negotiatedCapabilities: null,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null, snapshotId: 'snap-ext-001', label: 'Backup', location: null,
        timestamp: new Date('2026-03-29T12:34:56.000Z'), size: 1234, fileCount: 12,
        metadata: { providerType: 's3', providerConfig: { bucket: 'my-bucket' } },
        backupType: 'file', isIncremental: true, hardwareProfile: null,
        systemStateManifest: null, storageIdentity: 's3::::my-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ configId: null }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, hostname: 'srv-01', osType: 'windows' }]))
      .mockReturnValueOnce(chainMock([{
        status: 'complete', manifestSha256: 'a'.repeat(64), externalCount: 3, error: null,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', storageIdentity: 's3::::my-bucket',
      }]))
      .mockReturnValueOnce(chainMock([{ referencedFiles: 5 }]))
      .mockReturnValueOnce(chainMock([{ originSnapshotId: 'older' }]));
    updateMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, capabilities: ['snapshot-file-membership-v1'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bootstrap.download.capabilities).toEqual(['snapshot-file-membership-v1']);
    expect(body.bootstrap.snapshot.fileIndex.status).toBe('complete');
  });

  it('rejects an expired recovery token', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: null,
      status: 'active',
      createdAt: new Date('2026-03-28T00:00:00.000Z'),
      expiresAt: new Date('2026-03-28T01:00:00.000Z'),
      authenticatedAt: null,
      completedAt: null,
    }]));
    updateMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: EXPIRED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('Token has expired');
  });

  it('rejects malformed recovery tokens before lookup', async () => {
    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'not-a-valid-token' }),
    });

    expect(res.status).toBe(401);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('should reject authentication with revoked token', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: null,
      status: 'revoked',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2099-04-01T00:00:00.000Z'),
      authenticatedAt: null,
      completedAt: null,
    }]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: REVOKED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('Token is revoked');
  });

  it('should reject authentication with already-completed token', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: null,
      status: 'used',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2099-04-01T00:00:00.000Z'),
      authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
      completedAt: new Date('2026-03-29T13:00:00.000Z'),
      usedAt: new Date('2026-03-29T12:00:00.000Z'),
    }]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: USED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('Token is used');
  });

  it('normalizes legacy used tokens without completion into authenticated state', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        targetConfig: null,
        status: 'used',
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        expiresAt: new Date('2099-04-01T00:00:00.000Z'),
        authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
        completedAt: null,
        usedAt: new Date('2026-03-29T12:00:00.000Z'),
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null,
        snapshotId: 'snap-ext-001',
        label: 'Backup 2026-03-29',
        location: 's3://breeze-backups/org-001/dev-001/2026-03-29',
        timestamp: new Date('2026-03-29T12:34:56.000Z'),
        size: 1234,
        fileCount: 12,
        metadata: { providerType: 's3', storagePrefix: 's3://breeze-backups/org-001/dev-001/2026-03-29' },
        backupType: 'file',
        isIncremental: false,
        hardwareProfile: null,
        systemStateManifest: null,
      }]))
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: DEVICE_ID,
        hostname: 'srv-01',
        osType: 'windows',
      }]));

    updateMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: USED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(200);
    const updateSetArgs = updateMock.mock.results
      .map((entry) => entry.value?.set?.mock?.calls?.[0]?.[0])
      .filter(Boolean);
    expect(updateSetArgs).toContainEqual(expect.objectContaining({ status: 'authenticated' }));
  });

  it('re-authenticating an already-authenticated token slides the download session window', async () => {
    // KIT W04b proof (2026-09-12): a 105k-file rebuild ran past
    // RECOVERY_DOWNLOAD_SESSION_TTL (1 h from authenticated_at). Downloads
    // then 401'd with "Re-authenticate to continue", the console
    // re-authenticated (200), but authenticated_at was left at its original
    // value, so the window never moved and every later download still 401'd.
    const staleAuthenticatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        targetConfig: null,
        status: 'authenticated',
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() + 21 * 60 * 60 * 1000),
        authenticatedAt: staleAuthenticatedAt,
        completedAt: null,
        usedAt: staleAuthenticatedAt,
      }]))
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        configId: null,
        snapshotId: 'snap-ext-001',
        label: 'Backup 2026-03-29',
        location: 's3://breeze-backups/org-001/dev-001/2026-03-29',
        timestamp: new Date('2026-03-29T12:34:56.000Z'),
        size: 1234,
        fileCount: 12,
        metadata: { providerType: 's3', storagePrefix: 's3://breeze-backups/org-001/dev-001/2026-03-29' },
        backupType: 'system_image',
        isIncremental: false,
        hardwareProfile: null,
        systemStateManifest: null,
      }]))
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: DEVICE_ID,
        hostname: 'srv-01',
        osType: 'linux',
      }]));

    updateMock.mockReturnValueOnce(chainMock([]));

    const before = Date.now();
    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_RECOVERY_TOKEN }),
    });
    expect(res.status).toBe(200);

    const updateSetArgs = updateMock.mock.results
      .map((entry) => entry.value?.set?.mock?.calls?.[0]?.[0])
      .filter(Boolean) as Array<{ authenticatedAt?: Date }>;
    const slid = updateSetArgs.find((args) => args.authenticatedAt instanceof Date);
    expect(slid, 'authenticated_at must be rewritten on re-authentication').toBeDefined();
    expect(slid!.authenticatedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);

    const body = await res.json() as { authenticatedAt: string; bootstrap: { download: { expiresAt: string } } };
    expect(new Date(body.authenticatedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    // The returned download window must be a fresh hour, not the stale one.
    expect(new Date(body.bootstrap.download.expiresAt).getTime()).toBeGreaterThan(before + 50 * 60 * 1000);
  });

  it('rate limits public authenticate requests', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: LIMITED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(429);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
    expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'bmr.recovery.authenticate', reason: 'rate_limited' }),
    );
  });

  it('rate limits repeated authenticate attempts for the same token', async () => {
    rateLimiterMock
      .mockResolvedValueOnce({
        allowed: true,
        remaining: 9,
        resetAt: new Date(Date.now() + 60_000),
      })
      .mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 60_000),
      });

    const res = await app.request('/backup/bmr/recover/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: LIMITED_RECOVERY_TOKEN }),
    });

    expect(res.status).toBe(429);
  });

  it('records recovery completion for an authenticated token', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: { diskLayout: 'auto' },
      status: 'authenticated',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
      completedAt: null,
      usedAt: null,
    }]));
    const restoreJobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    let insertedValues: Record<string, unknown> | null = null;
    const insertChain = chainMock([{
      id: restoreJobId,
      orgId: ORG_ID,
      snapshotId: SNAPSHOT_ID,
      deviceId: DEVICE_ID,
      restoreType: 'bare_metal',
      status: 'completed',
    }]);
    insertChain.values = vi.fn((value: Record<string, unknown>) => {
      insertedValues = value;
      return insertChain;
    });
    insertMock.mockReturnValueOnce(insertChain);
    updateMock.mockReturnValue(chainMock([]));

    const res = await app.request('/backup/bmr/recover/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: VALID_RECOVERY_TOKEN,
        result: {
          status: 'completed',
          filesRestored: 500,
          bytesRestored: 1048576,
          stateApplied: true,
          driversInjected: 2,
          validated: true,
          warnings: ['driver warning'],
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.restoreJobId).toBe(restoreJobId);
    expect(body.status).toBe('completed');
    expect(insertedValues).toMatchObject({
      restoredSize: 1048576,
      restoredFiles: 500,
      targetConfig: {
        diskLayout: 'auto',
        result: {
          status: 'completed',
          filesRestored: 500,
          bytesRestored: 1048576,
          stateApplied: true,
          driversInjected: 2,
          validated: true,
          warnings: ['driver warning'],
          error: null,
        },
      },
    });
  });

  // D14: failedFiles is the per-file failure count for a partially-successful
  // recovery (mirrors errorCount on the ordinary backup-result path) and must
  // land in the persisted restore job's targetConfig.result JSON alongside the
  // other completion fields.
  it('persists failedFiles from a partial recovery completion', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: { diskLayout: 'auto' },
      status: 'authenticated',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
      completedAt: null,
      usedAt: null,
    }]));
    const restoreJobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    let insertedValues: Record<string, unknown> | null = null;
    const insertChain = chainMock([{
      id: restoreJobId,
      orgId: ORG_ID,
      snapshotId: SNAPSHOT_ID,
      deviceId: DEVICE_ID,
      restoreType: 'bare_metal',
      status: 'partial',
    }]);
    insertChain.values = vi.fn((value: Record<string, unknown>) => {
      insertedValues = value;
      return insertChain;
    });
    insertMock.mockReturnValueOnce(insertChain);
    updateMock.mockReturnValue(chainMock([]));

    const res = await app.request('/backup/bmr/recover/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: VALID_RECOVERY_TOKEN,
        result: {
          status: 'partial',
          filesRestored: 9_800,
          failedFiles: 47,
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(insertedValues).toMatchObject({
      targetConfig: {
        result: {
          status: 'partial',
          failedFiles: 47,
        },
      },
    });
  });

  it('persists the recovery result code and the null default for a helper that omits it', async () => {
    const tokenRow = {
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: { diskLayout: 'auto' },
      status: 'authenticated',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
      completedAt: null,
      usedAt: null,
    };
    const restoreJobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    const complete = async (result: Record<string, unknown>) => {
      selectMock.mockReturnValueOnce(chainMock([tokenRow]));
      let insertedValues: Record<string, unknown> | null = null;
      const insertChain = chainMock([{ id: restoreJobId, status: 'completed' }]);
      insertChain.values = vi.fn((value: Record<string, unknown>) => {
        insertedValues = value;
        return insertChain;
      });
      insertMock.mockReturnValueOnce(insertChain);
      updateMock.mockReturnValue(chainMock([]));
      const res = await app.request('/backup/bmr/recover/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, result }),
      });
      expect(res.status).toBe(200);
      return insertedValues as unknown as { targetConfig: { result: Record<string, unknown> } };
    };

    const withCode = await complete({
      status: 'completed',
      filesRestored: 120,
      code: 'system_state_requires_rebuild',
      warnings: ['system_state_requires_rebuild: system state is applied by a bare-metal rebuild; this recovery restored files only'],
    });
    expect(withCode.targetConfig.result).toMatchObject({
      status: 'completed',
      code: 'system_state_requires_rebuild',
    });

    const withoutCode = await complete({ status: 'completed', filesRestored: 120 });
    expect(withoutCode.targetConfig.result.code).toBeNull();
  });

  // #5408: a recovery token is consumed by the first SUCCESSFUL completion,
  // not by a failed attempt. The recovery binary reports every run to
  // /complete — including one that died mid-download on a network drop — and
  // that report used to mark the token used, so the retry answered
  // "Token is used" and the operator had to go back to the console.
  describe('failed recovery attempts do not consume the token (#5408)', () => {
    const FAILED_JOB_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const authenticatedTokenRow = () => ({
      id: TOKEN_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      snapshotId: SNAPSHOT_ID,
      restoreType: 'bare_metal',
      targetConfig: { diskLayout: 'auto' },
      status: 'authenticated',
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
      completedAt: null,
      usedAt: null,
    });

    // Records every UPDATE issued after the request starts, keyed by the
    // mocked table's id column so the route's own writes can be told apart
    // from the expiry sweep (expireUnusedRecoveryTokens) that runs first.
    function captureUpdateSets(returning: unknown[] = []) {
      const sets: Array<{ table: string; set: Record<string, unknown> }> = [];
      updateMock.mockImplementation(((table: { id?: string }) => {
        const chain = chainMock(returning);
        chain.set = vi.fn((value: Record<string, unknown>) => {
          sets.push({ table: String(table?.id ?? ''), set: value });
          return chain;
        });
        return chain;
      }) as never);
      return sets;
    }
    const setsOn = (sets: Array<{ table: string; set: Record<string, unknown> }>, prefix: string) =>
      sets.filter((entry) => entry.table.startsWith(prefix)).map((entry) => entry.set);

    function postComplete(result: Record<string, unknown>) {
      return app.request('/backup/bmr/recover/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, result }),
      });
    }

    it('records a failed attempt without marking the token used or retiring its media', async () => {
      selectMock.mockReturnValueOnce(chainMock([authenticatedTokenRow()]));
      insertMock.mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'failed' }]));
      const sets = captureUpdateSets();

      const res = await postComplete({ status: 'failed', error: 'download failed: connection reset by peer' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: FAILED_JOB_ID, status: 'failed', tokenConsumed: false });
      // The only recovery_tokens write is the expiry sweep; nothing consumes the token.
      expect(setsOn(sets, 'recovery_tokens.')).toEqual([{ status: 'expired' }]);
      expect(setsOn(sets, 'recovery_media_artifacts.')).toEqual([]);
      expect(setsOn(sets, 'restore_jobs.')).toEqual([]);
      expect(writeAuditEventMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.complete',
          resourceId: TOKEN_ID,
          result: 'failure',
          details: expect.objectContaining({ status: 'failed', tokenConsumed: false }),
        }),
      );
    });

    it('consumes the token when a retry after a failed attempt succeeds, reusing the restore job', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([authenticatedTokenRow()]))
        // the per-token restore job left by the earlier failed attempt
        .mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'failed' }]));
      // unique(recovery_token_id) conflict: the failed attempt's row exists
      insertMock.mockReturnValueOnce(chainMock([]));
      const sets = captureUpdateSets([{ id: FAILED_JOB_ID, status: 'completed' }]);

      const res = await postComplete({ status: 'completed', filesRestored: 500, bytesRestored: 1048576 });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: FAILED_JOB_ID, status: 'completed', tokenConsumed: true });
      // The failed attempt's restore job now carries this attempt's outcome...
      expect(setsOn(sets, 'restore_jobs.')).toEqual([expect.objectContaining({
        status: 'completed',
        restoredFiles: 500,
        restoredSize: 1048576,
        targetConfig: expect.objectContaining({
          result: expect.objectContaining({ status: 'completed', error: null }),
        }),
      })]);
      // ...and the token is now spent, with its recovery media retired.
      expect(setsOn(sets, 'recovery_tokens.')).toContainEqual(
        expect.objectContaining({ status: 'used', completedAt: expect.any(Date) }),
      );
      expect(setsOn(sets, 'recovery_media_artifacts.')).toEqual([{ status: 'expired' }]);
      expect(writeAuditEventMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.complete',
          result: 'success',
          details: expect.objectContaining({ status: 'completed', tokenConsumed: true }),
        }),
      );
    });

    it('a partial completion still consumes the token', async () => {
      selectMock.mockReturnValueOnce(chainMock([authenticatedTokenRow()]));
      insertMock.mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'partial' }]));
      const sets = captureUpdateSets();

      const res = await postComplete({ status: 'partial', filesRestored: 9_800, failedFiles: 47 });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: FAILED_JOB_ID, status: 'partial', tokenConsumed: true });
      expect(setsOn(sets, 'recovery_tokens.')).toContainEqual(
        expect.objectContaining({ status: 'used', completedAt: expect.any(Date) }),
      );
      expect(setsOn(sets, 'recovery_media_artifacts.')).toEqual([{ status: 'expired' }]);
    });

    it('reports the winning row when a concurrent completion moved the failed job first', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([authenticatedTokenRow()]))
        .mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'failed' }]))
        // guarded overwrite matched 0 rows -> re-read the row that won
        .mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'completed' }]));
      insertMock.mockReturnValueOnce(chainMock([]));
      captureUpdateSets([]);

      const res = await postComplete({ status: 'completed', filesRestored: 10 });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: FAILED_JOB_ID, status: 'completed', tokenConsumed: true });
    });

    it('a failed report racing a successful completion reports the token as consumed', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([authenticatedTokenRow()]))
        .mockReturnValueOnce(chainMock([{ id: FAILED_JOB_ID, status: 'completed' }]))
        // the concurrent completion already spent the token
        .mockReturnValueOnce(chainMock([{ status: 'used', completedAt: new Date('2026-03-29T13:00:00.000Z') }]));
      insertMock.mockReturnValueOnce(chainMock([]));
      const sets = captureUpdateSets();

      const res = await postComplete({ status: 'failed', error: 'late failure report' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: FAILED_JOB_ID, status: 'completed', tokenConsumed: true });
      expect(setsOn(sets, 'restore_jobs.')).toEqual([]);
      expect(writeAuditEventMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.complete',
          result: 'failure',
          details: expect.objectContaining({ tokenConsumed: true }),
          errorMessage: expect.stringContaining('already consumed'),
        }),
      );
    });

    it('does not overwrite a pre-existing non-failed restore job for the token', async () => {
      const pendingJobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      selectMock
        .mockReturnValueOnce(chainMock([authenticatedTokenRow()]))
        .mockReturnValueOnce(chainMock([{ id: pendingJobId, status: 'pending' }]));
      insertMock.mockReturnValueOnce(chainMock([]));
      const sets = captureUpdateSets();

      const res = await postComplete({ status: 'failed' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restoreJobId: pendingJobId, status: 'pending', tokenConsumed: false });
      expect(setsOn(sets, 'restore_jobs.')).toEqual([]);
      expect(setsOn(sets, 'recovery_tokens.')).toEqual([{ status: 'expired' }]);
    });
  });

  it('returns the existing restore job for repeated completion calls', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        targetConfig: { diskLayout: 'auto' },
        status: 'used',
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        expiresAt: new Date('2026-04-01T00:00:00.000Z'),
        authenticatedAt: new Date('2026-03-29T12:00:00.000Z'),
        completedAt: new Date('2026-03-29T13:00:00.000Z'),
        usedAt: new Date('2026-03-29T13:00:00.000Z'),
      }]))
      .mockReturnValueOnce(chainMock([{
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        status: 'completed',
      }]));

    const res = await app.request('/backup/bmr/recover/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: VALID_RECOVERY_TOKEN,
        result: { status: 'completed' },
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      restoreJobId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      status: 'completed',
      tokenConsumed: true,
    });
  });

  it('streams authenticated recovery downloads through the public endpoint', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
      unavailable: false,
      type: 'stream',
      contentType: 'application/json',
      contentLength: 2,
      stream: Readable.from(Buffer.from('{}')),
    });

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
    expect(getAuthenticatedRecoveryDownloadTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: TOKEN_ID }),
      'snapshots/snap-ext-001/manifest.json'
    );
    expect(res.headers.get('Content-Length')).toBe('2');
  });

  // #6489: a local-provider `.gz` object is gunzipped server-side, so its
  // decompressed length isn't known up front — the service returns
  // `contentLength: null`. The route must omit the header rather than send
  // a lying/placeholder one (e.g. `Content-Length: null`).
  it('omits Content-Length for a decompressed local .gz recovery download whose length is not known up front', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
      unavailable: false,
      type: 'stream',
      contentType: 'application/octet-stream',
      contentLength: null,
      stream: Readable.from(Buffer.from('decompressed payload')),
    });

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/files/payload.dat.gz',
      { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('decompressed payload');
    expect(res.headers.get('Content-Length')).toBeNull();
  });

  it('rate limits repeated recovery downloads for the same token', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    expect(res.status).toBe(429);
    expect(getAuthenticatedRecoveryDownloadTargetMock).not.toHaveBeenCalled();
    expect(res.headers.get('Retry-After')).toBeTruthy();
  });

  it.each([
    ['a missing object or intermediate directory (ENOENT)', Object.assign(new Error("ENOENT: no such file or directory, open '/srv/internal/path'"), { code: 'ENOENT' })],
    ['an intermediate path component that is a file (ENOTDIR)', Object.assign(new Error("ENOTDIR: not a directory, open '/srv/internal/path'"), { code: 'ENOTDIR' })],
  ])('answers 404 with a generic body for %s (file-only recovery has no system-state/)', async (_label, err) => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: true,
      remaining: 9_999,
      resetAt: new Date(Date.now() + 60_000),
    });
    getAuthenticatedRecoveryDownloadTargetMock.mockRejectedValueOnce(err);
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/system-state/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain('/srv/internal');
    expect(text).not.toContain('ENOENT');
    expect(JSON.parse(text)).toEqual({ error: 'Recovery object not found' });
  });

  it('still answers 500 for an unexpected storage failure', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: true,
      remaining: 9_999,
      resetAt: new Date(Date.now() + 60_000),
    });
    getAuthenticatedRecoveryDownloadTargetMock.mockRejectedValueOnce(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    );
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );
    expect(res.status).toBe(500);
  });

  // D13: a bare-metal recovery fetches one object PER FILE
  // (getAuthenticatedRecoveryDownloadTarget is called once per download
  // request), so a legitimate 10,000+ file recovery must not be throttled by
  // the per-token limit. Pin the raised constants directly rather than only
  // asserting the 429 shape above, so a regression back toward the old
  // 100/minute limit fails loudly here instead of silently reappearing in
  // production telemetry.
  it('sizes the per-token download rate limit for a large bare-metal recovery, not a 100-object window', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: true,
      remaining: 9_999,
      resetAt: new Date(Date.now() + 60_000),
    });
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
      unavailable: false,
      type: 'stream',
      contentType: 'application/json',
      contentLength: 2,
      stream: Readable.from(Buffer.from('{}')),
    });
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));

    await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^bmr:download:token:/),
      10_000,
      60
    );
  });

  // Before this fix, `/bmr/recover/download` had no per-IP limiter (unlike
  // authenticate/complete) and ran a system-wide expired-token UPDATE
  // unconditionally on every request, before any validation.
  it('rate limits recovery downloads per source IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    expect(res.status).toBe(429);
    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^bmr:download:/),
      expect.any(Number),
      60,
    );
    expect(getAuthenticatedRecoveryDownloadTargetMock).not.toHaveBeenCalled();
  });

  it('bounds the expired-token sweep to at most once per throttle window', async () => {
    selectMock.mockReturnValue(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValue({
      unavailable: false,
      type: 'stream',
      contentType: 'application/json',
      contentLength: 2,
      stream: Readable.from(Buffer.from('{}')),
    });

    await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      'bmr:expire-sweep',
      1,
      expect.any(Number),
    );
  });

  it('skips the expiry sweep write when the sweep throttle gate denies', async () => {
    // First call is the per-IP gate (allowed), second is the sweep throttle
    // gate (denied) — the route must skip the sweep, not fail the request.
    rateLimiterMock
      .mockResolvedValueOnce({ allowed: true, remaining: 9, resetAt: new Date(Date.now() + 60_000) })
      .mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 60_000) });
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
      unavailable: false,
      type: 'stream',
      contentType: 'application/json',
      contentLength: 2,
      stream: Readable.from(Buffer.from('{}')),
    });

    const res = await app.request(
      '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json',
      { headers: { 'X-Recovery-Token': VALID_RECOVERY_TOKEN } },
    );

    // The request itself still succeeds — only the sweep is skipped.
    expect(res.status).toBe(200);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects recovery download query tokens by default', async () => {
    const res = await app.request(
      `/backup/bmr/recover/download?token=${VALID_RECOVERY_TOKEN}&path=snapshots/snap-ext-001/manifest.json`
    );

    expect(res.status).toBe(400);
    // The per-IP backstop runs before any token validation (it must — it
    // exists precisely to bound requests that never reach a valid token),
    // so it (and the throttled expiry-sweep gate) is expected to fire here.
    // What must NOT happen is the expensive per-token lookup.
    expect(getAuthenticatedRecoveryDownloadTargetMock).not.toHaveBeenCalled();
  });

  it('allows recovery download query tokens only behind the compatibility flag', async () => {
    process.env.BMR_RECOVERY_ALLOW_QUERY_TOKEN = 'true';
    selectMock.mockReturnValueOnce(chainMock([{
      id: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      status: 'authenticated',
      authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
      expiresAt: new Date('2026-04-01T00:00:00.000Z'),
    }]));
    getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
      unavailable: false,
      type: 'stream',
      contentType: 'application/json',
      contentLength: 2,
      stream: Readable.from(Buffer.from('{}')),
    });

    const res = await app.request(
      `/backup/bmr/recover/download?token=${VALID_RECOVERY_TOKEN}&path=snapshots/snap-ext-001/manifest.json`
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
  });

  describe('recovery download requests without a proven token', () => {
    const DOWNLOAD = '/backup/bmr/recover/download?path=snapshots/snap-ext-001/manifest.json';
    const unverifiedCalls = () =>
      rateLimiterMock.mock.calls.filter((call) => String(call[1]).startsWith('bmr:download-unverified:'));

    it.each([
      ['no token', {}, 400, 'token_missing', 'missing'],
      ['a malformed token', { Authorization: 'Bearer not-a-recovery-token' }, 401, 'token_malformed', 'authorization'],
      ['an unknown token', { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` }, 401, 'token_unknown', 'authorization'],
    ] as const)('%s: refused with no per-request audit row, counted per source instead', async (_label, headers, status, reason, tokenSource) => {
      const res = await app.request(DOWNLOAD, { headers });
      expect(res.status).toBe(status);
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.download',
          reason,
          resourceType: 'recovery_token',
          sample: { path: 'snapshots/snap-ext-001/manifest.json', tokenSource },
        }),
      );
    });

    it('a disabled query token is counted, not written', async () => {
      const res = await app.request(`/backup/bmr/recover/download?token=${VALID_RECOVERY_TOKEN}&path=a.json`);
      expect(res.status).toBe(400);
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reason: 'query_token_disabled' }),
      );
    });

    // A resolvable source: the TCP peer, with proxy headers not trusted.
    const PEER_ENV = { incoming: { socket: { remoteAddress: '203.0.113.7' } } };
    let previousTrustProxy: string | undefined;
    beforeEach(() => {
      previousTrustProxy = process.env.TRUST_PROXY_HEADERS;
      process.env.TRUST_PROXY_HEADERS = 'false';
    });
    afterEach(() => {
      if (previousTrustProxy === undefined) delete process.env.TRUST_PROXY_HEADERS;
      else process.env.TRUST_PROXY_HEADERS = previousTrustProxy;
    });

    it('charges a small per-source budget before the token lookup', async () => {
      await app.request(DOWNLOAD, { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } }, PEER_ENV);
      expect(unverifiedCalls()).toHaveLength(1);
      expect(BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT).toBe(120);
      expect(unverifiedCalls()[0]!.slice(1)).toEqual(['bmr:download-unverified:203.0.113.7', 120, 60, 1, { refundOnReject: true }]);
    });

    it('an unresolved client from an untrusted peer is charged on that peer, widened', async () => {
      process.env.TRUST_PROXY_HEADERS = 'true';
      await app.request(DOWNLOAD, { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } }, PEER_ENV);
      expect(unverifiedCalls()[0]!.slice(1)).toEqual(['bmr:download-unverified:peer:203.0.113.7', 120 * 20, 60, 1, { refundOnReject: true }]);
    });

    it('with no client address and no socket peer, the request is charged to one shared unresolved budget, widened', async () => {
      process.env.TRUST_PROXY_HEADERS = 'true';
      await app.request(DOWNLOAD, { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } });
      expect(unverifiedCalls()).toHaveLength(1);
      expect(unverifiedCalls()[0]!.slice(1)).toEqual(['bmr:download-unverified:unresolved', 120 * 20, 60, 1, { refundOnReject: true }]);
    });

    it('a forwarded header from a caller whose proxy headers are not trusted does not change its budget', async () => {
      await app.request(
        DOWNLOAD,
        { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}`, 'X-Forwarded-For': '198.51.100.77' } },
        PEER_ENV,
      );
      expect(unverifiedCalls()[0]!.slice(1)).toEqual(['bmr:download-unverified:203.0.113.7', 120, 60, 1, { refundOnReject: true }]);
    });

    it('under demand held above the budget, still admits the budget in every window and stores no more than it', async () => {
      const { rateLimiter: realRateLimiter } =
        await vi.importActual<typeof import('../../services/rate-limit')>('../../services/rate-limit');
      const redis = new SortedSetRedisFake();
      rateLimiterMock.mockImplementation((_redis: unknown, ...rest: unknown[]) =>
        (realRateLimiter as unknown as (...args: unknown[]) => Promise<Record<string, unknown>>)(redis, ...rest),
      );
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
        const WINDOWS = 3;
        const PER_WINDOW = BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT * 2;
        const stepMs = 60_000 / PER_WINDOW;
        const acceptedPerWindow: number[] = [];
        let largestStoredState = 0;
        for (let w = 0; w < WINDOWS; w += 1) {
          let accepted = 0;
          for (let i = 0; i < PER_WINDOW; i += 1) {
            const res = await app.request(DOWNLOAD, {}, PEER_ENV);
            // Admitted requests carry no token and are refused for that (400).
            if (res.status === 400) accepted += 1;
            else expect(res.status).toBe(429);
            largestStoredState = Math.max(
              largestStoredState,
              await redis.zcard('bmr:download-unverified:203.0.113.7'),
            );
            vi.advanceTimersByTime(stepMs);
          }
          acceptedPerWindow.push(accepted);
        }
        expect(acceptedPerWindow).toEqual(Array(WINDOWS).fill(BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT));
        expect(largestStoredState).toBeLessThanOrEqual(BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT);
      } finally {
        vi.useRealTimers();
      }
    });

    it('once that budget is spent the source gets 429 and no token is looked up', async () => {
      rateLimiterMock.mockImplementation(async (_redis: unknown, key: unknown) => ({
        allowed: !String(key).startsWith('bmr:download-unverified:'),
        remaining: 0,
        resetAt: new Date(Date.now() + 30_000),
      }));
      const res = await app.request(DOWNLOAD, { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } }, PEER_ENV);
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBeTruthy();
      expect(selectMock).not.toHaveBeenCalled();
      expect(writeAuditEventMock).not.toHaveBeenCalled();
      // Counted in memory with the other refusals, so the refusals stay visible.
      expect(recordAggregatedRefusalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'bmr.recovery.download',
          reason: 'source_budget_exceeded',
          sample: { path: 'snapshots/snap-ext-001/manifest.json', tokenSource: 'authorization' },
        }),
      );
    });

    it('a token that exists gives its charge back, so a restore never spends the budget', async () => {
      rateLimiterMock.mockImplementation(async (_redis: unknown, key: unknown) => ({
        allowed: true,
        remaining: 9,
        resetAt: new Date(Date.now() + 60_000),
        ...(String(key).startsWith('bmr:download-unverified:') ? { entries: ['charge-1'] } : {}),
      }));
      selectMock.mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        snapshotId: SNAPSHOT_ID,
        status: 'authenticated',
        authenticatedAt: new Date('2026-03-31T13:00:00.000Z'),
        expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      }]));
      getAuthenticatedRecoveryDownloadTargetMock.mockResolvedValueOnce({
        unavailable: false,
        type: 'stream',
        contentType: 'application/json',
        contentLength: 2,
        stream: Readable.from(Buffer.from('{}')),
      });

      const res = await app.request(DOWNLOAD, { headers: { Authorization: `Bearer ${VALID_RECOVERY_TOKEN}` } }, PEER_ENV);

      expect(res.status).toBe(200);
      expect(refundRateLimitEntriesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringMatching(/^bmr:download-unverified:/),
        ['charge-1'],
      );
      // A valid token's download keeps its own audit row, as before.
      expect(writeAuditEventMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'bmr.recovery.download', result: 'success' }),
      );
      expect(recordAggregatedRefusalMock).not.toHaveBeenCalled();
    });
  });

  it('creates a recovery media build job', async () => {
    updateMock.mockReturnValueOnce(chainMock([]));
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        status: 'active',
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        expiresAt: new Date('2026-04-01T00:00:00.000Z'),
      }]))
      .mockReturnValueOnce(chainMock([]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: 'media-artifact-1',
      orgId: ORG_ID,
      tokenId: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      platform: 'linux',
      architecture: 'amd64',
      status: 'pending',
      storageKey: null,
      checksumSha256: null,
      metadata: {},
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      completedAt: null,
    }]));

    const res = await app.request('/backup/bmr/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        tokenId: TOKEN_ID,
        platform: 'linux',
        architecture: 'amd64',
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.id).toBe('media-artifact-1');
    expect(body.status).toBe('pending');
    expect(enqueueRecoveryMediaBuildMock).toHaveBeenCalledWith('media-artifact-1');
    expect(captureRecoveryAuthorizationSubjectMock).toHaveBeenCalledWith(authState, ORG_ID, 'media');
    const insertChain = insertMock.mock.results.at(-1)!.value;
    expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining(capturedAuthorizationSubject));
    expect(transactionMock).toHaveBeenCalledTimes(1);
  });

  it('observes an existing pending media build without replacing its authorization subject', async () => {
    updateMock.mockReturnValueOnce(chainMock([]));
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        status: 'active',
      }]))
      .mockReturnValueOnce(chainMock([{
        id: 'media-artifact-1',
        orgId: ORG_ID,
        tokenId: TOKEN_ID,
        snapshotId: SNAPSHOT_ID,
        platform: 'linux',
        architecture: 'amd64',
        status: 'pending',
        storageKey: null,
        checksumSha256: null,
        metadata: {},
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        completedAt: null,
        authorizationPrincipalKind: 'oauth_grant',
        authorizationPrincipalId: 'grant-original',
        authorizationGrantRevision: 'sha256:original',
      }]));

    const res = await app.request('/backup/bmr/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ tokenId: TOKEN_ID, platform: 'linux', architecture: 'amd64' }),
    });

    expect(res.status).toBe(202);
    expect(captureRecoveryAuthorizationSubjectMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
    expect(enqueueRecoveryMediaBuildMock).not.toHaveBeenCalled();
  });

  it('atomically replaces the durable subject when a different authorized caller retries failed media', async () => {
    authState = {
      ...authState,
      principal: { kind: 'oauth_grant', grantId: 'grant-new', clientId: 'client-1' } as any,
    };
    const replacement = {
      ...capturedAuthorizationSubject,
      authorizationPrincipalKind: 'oauth_grant' as const,
      authorizationPrincipalId: 'grant-new',
      authorizationGrantRevision: `sha256:${'b'.repeat(64)}`,
    };
    captureRecoveryAuthorizationSubjectMock.mockResolvedValueOnce(replacement);
    updateMock.mockReturnValueOnce(chainMock([]));
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        status: 'active',
      }]))
      .mockReturnValueOnce(chainMock([{
        id: 'media-artifact-1',
        orgId: ORG_ID,
        tokenId: TOKEN_ID,
        snapshotId: SNAPSHOT_ID,
        platform: 'linux',
        architecture: 'amd64',
        status: 'failed',
        metadata: {},
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        completedAt: new Date('2026-03-29T00:10:00.000Z'),
      }]));
    updateMock.mockReturnValueOnce(chainMock([{
      id: 'media-artifact-1',
      orgId: ORG_ID,
      tokenId: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      platform: 'linux',
      architecture: 'amd64',
      status: 'pending',
      metadata: {},
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      completedAt: null,
      ...replacement,
    }]));

    const res = await app.request('/backup/bmr/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ tokenId: TOKEN_ID, platform: 'linux', architecture: 'amd64' }),
    });

    expect(res.status).toBe(202);
    expect(captureRecoveryAuthorizationSubjectMock).toHaveBeenCalledWith(authState, ORG_ID, 'media');
    const updateChain = updateMock.mock.results.at(-1)!.value;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining(replacement));
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(enqueueRecoveryMediaBuildMock).toHaveBeenCalledWith('media-artifact-1');
  });

  it('clears the stale metadata.error when rebuilding a previously-failed media artifact (#5411)', async () => {
    updateMock.mockReturnValueOnce(chainMock([]));
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{
        id: TOKEN_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_ID,
        restoreType: 'bare_metal',
        status: 'active',
      }]))
      .mockReturnValueOnce(chainMock([{
        id: 'media-artifact-1',
        orgId: ORG_ID,
        tokenId: TOKEN_ID,
        snapshotId: SNAPSHOT_ID,
        platform: 'linux',
        architecture: 'amd64',
        status: 'failed',
        metadata: { error: 'ENOSPC: no space left on device' },
        createdAt: new Date('2026-03-29T00:00:00.000Z'),
        completedAt: new Date('2026-03-29T00:10:00.000Z'),
      }]));
    updateMock.mockReturnValueOnce(chainMock([{
      id: 'media-artifact-1',
      orgId: ORG_ID,
      tokenId: TOKEN_ID,
      snapshotId: SNAPSHOT_ID,
      platform: 'linux',
      architecture: 'amd64',
      status: 'pending',
      metadata: {},
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      completedAt: null,
    }]));

    const res = await app.request('/backup/bmr/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ tokenId: TOKEN_ID, platform: 'linux', architecture: 'amd64' }),
    });

    expect(res.status).toBe(202);
    const updateChain = updateMock.mock.results.at(-1)!.value;
    const setCall = updateChain.set.mock.calls.at(-1)![0];
    expect(setCall.metadata).not.toHaveProperty('error');
    expect(enqueueRecoveryMediaBuildMock).toHaveBeenCalledWith('media-artifact-1');
  });

  it('lists recovery signing keys', async () => {
    const res = await app.request('/backup/bmr/signing-keys', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([
      expect.objectContaining({
        keyId: 'current',
        format: 'minisign',
      }),
    ]);
  });

  it('returns the current recovery signing key', async () => {
    const res = await app.request('/backup/bmr/signing-key', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(expect.objectContaining({
      keyId: 'current',
      format: 'minisign',
      publicKey: 'RWQTESTMINISIGNPUBLICKEY',
    }));
  });

  // W04b: the per-token ISO builder (POST /bmr/boot-media, etc.) is retired.
  // GET /bmr/boot-media now advertises the release-built Linux recovery ISO
  // catalog instead — see agent/recovery-media/ and
  // routes/agents/download.ts's /download/recovery-iso/linux/:arch.
  it('returns the linux recovery media catalog with manifest checksums', async () => {
    lookupReleaseManifestAssetForDisplayMock.mockImplementation(async (assetName: string) => {
      if (assetName === 'breeze-recovery-linux-amd64.iso') {
        return { sha256: 'a'.repeat(64), size: 419430400 };
      }
      return null;
    });

    const res = await app.request('/backup/bmr/boot-media', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([
      expect.objectContaining({
        platform: 'linux',
        arch: 'amd64',
        filename: 'breeze-recovery-linux-amd64.iso',
        downloadUrl: '/api/v1/agents/download/recovery-iso/linux/amd64',
        sha256: 'a'.repeat(64),
        size: 419430400,
      }),
      expect.objectContaining({
        platform: 'linux',
        arch: 'arm64',
        filename: 'breeze-recovery-linux-arm64.iso',
        downloadUrl: '/api/v1/agents/download/recovery-iso/linux/arm64',
        sha256: null,
        size: null,
      }),
    ]);
  });

  // Server-only images pair with an older binaries release: the recovery ISO
  // catalog must advertise that release's media (version + manifest), never the
  // server's own version — which has no recovery assets at all.
  it('server-only image: the catalog follows the paired binaries release', async () => {
    const saved = { ...process.env };
    try {
      process.env.BINARY_SOURCE = 'github';
      process.env.BREEZE_VERSION = '0.118.2';
      process.env.BREEZE_BINARIES_VERSION = '0.118.0';
      delete process.env.BINARY_VERSION;
      delete process.env.BINARY_GITHUB_REPOSITORY;
      delete process.env.GITHUB_REPO;
      lookupReleaseManifestAssetForDisplayMock.mockResolvedValue(null);

      const res = await app.request('/backup/bmr/boot-media', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      for (const entry of body.data) expect(entry.version).toBe('0.118.0');
      expect(lookupReleaseManifestAssetForDisplayMock).toHaveBeenCalled();
      for (const [, manifestUrl] of lookupReleaseManifestAssetForDisplayMock.mock.calls) {
        expect(manifestUrl).toContain('/releases/download/v0.118.0/');
      }
    } finally {
      process.env = saved;
    }
  });

  it('degrades to null checksums when the release manifest cannot be resolved', async () => {
    lookupReleaseManifestAssetForDisplayMock.mockResolvedValue(null);

    const res = await app.request('/backup/bmr/boot-media', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    for (const entry of body.data) {
      expect(entry.sha256).toBeNull();
      expect(entry.size).toBeNull();
    }
  });

  describe('POST /bmr/recover/binary-signature (launch-script binary verification)', () => {
    it('returns the binary signature (never the public key) for a valid, non-terminal token and a signed artifact', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: TOKEN_ID, orgId: ORG_ID, status: 'active' }]))
        .mockReturnValueOnce(chainMock([{
          status: 'ready',
          metadata: {
            binarySignatureBase64: 'c2lnbmF0dXJlLWJ5dGVz',
            binarySignatureKeyId: 'key-1',
            binarySignaturePublicKey: 'RWRUZXN0UHViS2V5MTIzNA==',
          },
        }]));

      const res = await app.request('/backup/bmr/recover/binary-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, platform: 'linux', architecture: 'amd64' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // The trust root for this endpoint's caller (run-recovery.sh/.ps1)
      // is a public key baked into the bundle at build time, never one
      // this route hands back — see recoveryMediaService.ts's
      // buildLaunchScript. Serving the key over the same connection the
      // caller is trying to verify would make verification depend on that
      // same server, so the key never comes from this route.
      expect(body).toMatchObject({
        signature: 'c2lnbmF0dXJlLWJ5dGVz',
        keyId: 'key-1',
      });
      expect(body.publicKey).toBeUndefined();
    });

    it('fails closed (404) when the artifact has no signature available (legacy_unsigned)', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: TOKEN_ID, orgId: ORG_ID, status: 'active' }]))
        .mockReturnValueOnce(chainMock([{ status: 'legacy_unsigned', metadata: {} }]));

      const res = await app.request('/backup/bmr/recover/binary-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, platform: 'linux', architecture: 'amd64' }),
      });

      expect(res.status).toBe(404);
    });

    it('fails closed (404) when no matching artifact exists', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: TOKEN_ID, orgId: ORG_ID, status: 'active' }]))
        .mockReturnValueOnce(chainMock([]));

      const res = await app.request('/backup/bmr/recover/binary-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, platform: 'linux', architecture: 'amd64' }),
      });

      expect(res.status).toBe(404);
    });

    it('rejects an invalid token format without any DB lookup', async () => {
      const res = await app.request('/backup/bmr/recover/binary-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'not-a-real-token', platform: 'linux', architecture: 'amd64' }),
      });

      expect(res.status).toBe(401);
      expect(selectMock).not.toHaveBeenCalled();
    });

    it('rejects a revoked token', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: TOKEN_ID, orgId: ORG_ID, status: 'revoked' }]));

      const res = await app.request('/backup/bmr/recover/binary-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: VALID_RECOVERY_TOKEN, platform: 'linux', architecture: 'amd64' }),
      });

      expect(res.status).toBe(401);
    });
  });
});

// #5409 — when the trusted-proxy config doesn't resolve a client IP,
// getTrustedClientIp returns the literal 'unknown'. Every recovering machine
// then shared ONE 10/min bucket. The fallback must be a distinct, roomier
// bucket (the per-token limit is the real brute-force control) and 429s carry
// Retry-After.
describe('enforcePublicRateLimit — unresolved client IP (#5409)', () => {
  function fakeCtx(remoteAddress?: string) {
    const headers: Record<string, string> = {};
    return {
      req: { header: () => undefined },
      env: remoteAddress ? { incoming: { socket: { remoteAddress } } } : undefined,
      header: (k: string, v: string) => { headers[k] = v; },
      json: (body: unknown, status: number) => ({ body, status, headers }),
    };
  }

  beforeEach(() => {
    rateLimiterMock.mockReset();
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 9, resetAt: new Date(Date.now() + 60_000) });
  });

  it('does not key on the literal "unknown" bucket and widens the limit', async () => {
    const result = await enforcePublicRateLimit(fakeCtx(), 'authenticate', 10);
    expect(result).toBeNull();
    const [, key, limit, window] = rateLimiterMock.mock.calls[0] as unknown as [unknown, string, number, number];
    expect(key).toBe('bmr:authenticate:unresolved');
    expect(limit).toBe(200);
    expect(window).toBe(60);
  });

  it('uses only a small multiplier for exchange (no effective per-token bound)', async () => {
    await enforcePublicRateLimit(fakeCtx(), 'exchange', 10);
    const [, key, limit] = rateLimiterMock.mock.calls[0] as unknown as [unknown, string, number];
    expect(key).toBe('bmr:exchange:unresolved');
    expect(limit).toBe(30);
  });

  it('keeps the strict per-IP limit when the IP resolves', async () => {
    const prev = process.env.TRUST_PROXY_HEADERS;
    process.env.TRUST_PROXY_HEADERS = 'false';
    try {
      await enforcePublicRateLimit(fakeCtx('203.0.113.7'), 'authenticate', 10);
    } finally {
      if (prev === undefined) delete process.env.TRUST_PROXY_HEADERS;
      else process.env.TRUST_PROXY_HEADERS = prev;
    }
    const [, key, limit] = rateLimiterMock.mock.calls[0] as unknown as [unknown, string, number];
    expect(key).toBe('bmr:authenticate:203.0.113.7');
    expect(limit).toBe(10);
  });

  it('returns 429 with Retry-After from the unresolved bucket', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 30_000) });
    const res: any = await enforcePublicRateLimit(fakeCtx(), 'complete', 5);
    expect(res.status).toBe(429);
    expect(Number(res.headers['Retry-After'])).toBeGreaterThanOrEqual(29);
  });

  // The recovery helper sends its report again after a 429. Several machines
  // behind one address must not lock each other out with their own retries.
  it('gives the slot of a refused completion report back, and only of that action', async () => {
    const actions = ['authenticate', 'complete', 'exchange', 'download', 'progress', 'binary-signature'] as const;
    const prev = process.env.TRUST_PROXY_HEADERS;
    process.env.TRUST_PROXY_HEADERS = 'false';
    try {
      for (const action of actions) {
        await enforcePublicRateLimit(fakeCtx('203.0.113.7'), action, 5);
      }
    } finally {
      if (prev === undefined) delete process.env.TRUST_PROXY_HEADERS;
      else process.env.TRUST_PROXY_HEADERS = prev;
    }
    const refunds = (rateLimiterMock.mock.calls as unknown[][]).map((call) =>
      Boolean((call[5] as { refundOnReject?: boolean } | undefined)?.refundOnReject));
    expect(refunds).toEqual(actions.map((action) => action === 'complete'));
    const [, , limit, window, cost] = rateLimiterMock.mock.calls[1] as unknown as [unknown, string, number, number, number];
    expect([limit, window, cost]).toEqual([5, 60, 1]);
  });
});

function makeTokenSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: TOKEN_ID,
    deviceId: DEVICE_ID,
    snapshotId: SNAPSHOT_ID,
    restoreType: 'bare_metal',
    status: 'active',
    createdAt: new Date('2026-03-29T00:00:00.000Z'),
    expiresAt: new Date('2026-03-30T00:00:00.000Z'),
    authenticatedAt: null,
    completedAt: null,
    usedAt: null,
    ...overrides,
  };
}

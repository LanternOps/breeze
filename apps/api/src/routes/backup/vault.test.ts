import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { vaultRoutes } from './vault';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VAULT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';

vi.mock('../../services', () => ({}));

const queueCommandForExecutionMock = vi.fn();
const writeRouteAuditMock = vi.fn();

/**
 * The string operands drizzle placed into a SQL predicate — column names (the
 * schema is stubbed with strings in this file) and the values compared against
 * them. Walks ONLY `queryChunks`, never the whole object graph, so it cannot
 * pick up unrelated metadata and quietly pass against unfixed code.
 */
function predicateOperands(node: unknown, acc: string[] = []): string[] {
  if (typeof node === 'string') {
    acc.push(node);
    return acc;
  }
  if (node === null || typeof node !== 'object') return acc;
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) for (const chunk of chunks) predicateOperands(chunk, acc);
  return acc;
}

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'for', 'leftJoin']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
let authState = {
  user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
  scope: 'organization' as const,
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: 'user-123' },
};
let permissionsState: any;

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    transaction: (fn: (tx: unknown) => unknown) => fn({
      select: (...args: unknown[]) => selectMock(...(args as [])),
      update: (...args: unknown[]) => updateMock(...(args as [])),
    }),
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupSnapshots: {
    deviceId: 'backup_snapshots.device_id',
    orgId: 'backup_snapshots.org_id',
    snapshotId: 'backup_snapshots.snapshot_id',
    metadata: 'backup_snapshots.metadata',
  },
  localVaults: {
    id: 'local_vaults.id',
    orgId: 'local_vaults.org_id',
    deviceId: 'local_vaults.device_id',
    vaultPath: 'local_vaults.vault_path',
    vaultType: 'local_vaults.vault_type',
    isActive: 'local_vaults.is_active',
    retentionCount: 'local_vaults.retention_count',
    lastSyncAt: 'local_vaults.last_sync_at',
    lastSyncStatus: 'local_vaults.last_sync_status',
    lastSyncSnapshotId: 'local_vaults.last_sync_snapshot_id',
    syncSizeBytes: 'local_vaults.sync_size_bytes',
    lastSyncError: 'local_vaults.last_sync_error',
    createdAt: 'local_vaults.created_at',
    updatedAt: 'local_vaults.updated_at',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
    hostname: 'devices.hostname',
    displayName: 'devices.display_name',
  },
}));

const buildVaultConfigurePayloadMock = vi.fn();
const resolveVaultSyncSourceMock = vi.fn();
vi.mock('../../services/vaultDeviceCommands', () => ({
  buildVaultConfigurePayload: (...args: unknown[]) => buildVaultConfigurePayloadMock(...(args as [])),
  resolveVaultSyncSource: (...args: unknown[]) => resolveVaultSyncSourceMock(...(args as [])),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...(args as [])),
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: (...args: unknown[]) => queueCommandForExecutionMock(...(args as [])),
  CommandTypes: {
    VAULT_SYNC: 'VAULT_SYNC',
    VAULT_CONFIGURE: 'VAULT_CONFIGURE',
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    if (permissionsState) {
      c.set('permissions', permissionsState);
    }
    return next();
  }),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
}));

import { authMiddleware } from '../../middleware/auth';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';

function makeVault(overrides: Record<string, unknown> = {}) {
  return {
    id: VAULT_ID,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    vaultPath: 'D:/Backups/Vault',
    vaultType: 'local',
    isActive: true,
    retentionCount: 7,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncSnapshotId: null,
    syncSizeBytes: null,
    lastSyncError: null,
    createdAt: new Date('2026-03-01T00:00:00.000Z'),
    updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('vault routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    insertMock.mockReset();
    insertMock.mockImplementation(() => chainMock([]));
    updateMock.mockReset();
    updateMock.mockImplementation(() => chainMock([]));
    authState = {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    permissionsState = undefined;
    buildVaultConfigurePayloadMock.mockResolvedValue({ vaultPath: 'D:/Backups/Vault', retentionCount: 7, enabled: true });
    resolveVaultSyncSourceMock.mockImplementation(async (_deviceId: string, _orgId: string, snapshotId?: string) => ({
      ok: true, snapshotId: snapshotId ?? 'snap-latest', destination: null,
    }));
    queueCommandForExecutionMock.mockResolvedValue({ command: { id: 'command-default' } });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup/vault', vaultRoutes);
  });

  it('returns an empty vault list', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/vault', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
  });

  it('denies an explicit out-of-scope vault device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([{ siteId: SITE_B }]));

    const res = await app.request(`/backup/vault?deviceId=${OTHER_DEVICE_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('narrows vault lists to allowed device sites for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([
        { id: DEVICE_ID, siteId: SITE_A },
        { id: OTHER_DEVICE_ID, siteId: SITE_B },
      ]))
      .mockReturnValueOnce(chainMock([makeVault({ deviceId: DEVICE_ID })]));

    const res = await app.request('/backup/vault', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data.map((row: any) => row.deviceId)).toEqual([DEVICE_ID]);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('keeps unrestricted vault list behavior unchanged', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeVault({ deviceId: DEVICE_ID }),
      makeVault({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: OTHER_DEVICE_ID }),
    ]));

    const res = await app.request('/backup/vault', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('creates a vault config', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    insertMock.mockReturnValueOnce(chainMock([makeVault()]));

    const res = await app.request('/backup/vault', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        vaultPath: 'D:/Backups/Vault',
        vaultType: 'local',
        retentionCount: 7,
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe(VAULT_ID);
    expect(body.vaultPath).toBe('D:/Backups/Vault');
  });

  it('rejects an unrestricted-site create when the device is outside the resolved org', async () => {
    // An unset allowedSiteIds ceiling must not skip device ownership validation.
    // The old early return allowed this caller-org/victim-device pair to reach INSERT.
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/vault', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: OTHER_DEVICE_ID,
        vaultPath: 'D:/Backups/Vault',
        vaultType: 'local',
        retentionCount: 7,
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('updates a vault config', async () => {
    updateMock.mockReturnValueOnce(chainMock([makeVault({ vaultPath: 'E:/Vault' })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ vaultPath: 'E:/Vault' }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).vaultPath).toBe('E:/Vault');
  });

  it('hides PATCH from a caller with an empty site ceiling before database or audit work', async () => {
    permissionsState = { allowedSiteIds: [] };
    updateMock.mockReturnValueOnce(chainMock([makeVault({ vaultPath: 'E:/Vault' })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ vaultPath: 'E:/Vault' }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Vault not found' });
    expect(updateMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('locks the current selected-site device before PATCH and then applies the vault CAS', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const vaultLookup = chainMock([{ deviceId: DEVICE_ID }]);
    const deviceLock = chainMock([{ id: DEVICE_ID }]);
    selectMock.mockReturnValueOnce(vaultLookup).mockReturnValueOnce(deviceLock);
    updateMock.mockReturnValueOnce(chainMock([makeVault({ vaultPath: 'E:/Vault' })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ vaultPath: 'E:/Vault' }),
    });

    expect(res.status).toBe(200);
    expect(deviceLock.for).toHaveBeenCalledWith('update');
    expect(selectMock).toHaveBeenCalledTimes(2);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('deactivates a vault config', async () => {
    updateMock.mockReturnValueOnce(chainMock([makeVault({ isActive: false })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, id: VAULT_ID, deviceConfig: { status: 'queued' } });
  });

  // W03-D12 (#6757) regression: the shared updateVaultWithinCurrentSite takes
  // the site allowlist, not the permissions object — an unrestricted caller
  // WITH a permissions object (every real user) must still deactivate.
  it('deactivates a vault for an unrestricted caller that carries a permissions object', async () => {
    permissionsState = { allowedSiteIds: undefined };
    updateMock.mockReturnValueOnce(chainMock([makeVault({ isActive: false })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
  });

  it('locks the current selected-site device before DELETE for a site-restricted caller (W03-D12)', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const vaultLookup = chainMock([{ deviceId: DEVICE_ID }]);
    const deviceLock = chainMock([{ id: DEVICE_ID }]);
    selectMock.mockReturnValueOnce(vaultLookup).mockReturnValueOnce(deviceLock);
    updateMock.mockReturnValueOnce(chainMock([makeVault({ isActive: false })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(deviceLock.for).toHaveBeenCalledWith('update');
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('hides DELETE from a caller with an empty site ceiling before database or audit work', async () => {
    permissionsState = { allowedSiteIds: [] };
    updateMock.mockReturnValueOnce(chainMock([makeVault({ isActive: false })]));

    const res = await app.request(`/backup/vault/${VAULT_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Vault not found' });
    expect(updateMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it.each([null, 0, 1, 2])('gates a v4 vault sync on manifest protocol %s', async (version) => {
    const lookup = chainMock([{ version }]);
    selectMock.mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]))
      .mockReturnValueOnce(lookup);
    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST', headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(version === 1 ? 200 : 409);
    expect(predicateOperands(lookup.where.mock.calls[0][0])).toEqual(expect.arrayContaining([
      DEVICE_ID, ORG_ID, 'snap-latest',
    ]));
    if (version !== 1) {
      expect(await res.json()).toMatchObject({ code: 'manifest_v4_helper_update_required' });
      expect(updateMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    } else {
      expect(queueCommandForExecutionMock).toHaveBeenCalledOnce();
    }
  });

  it('dispatches a vault sync command', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    updateMock.mockReturnValueOnce(chainMock([]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1' } });

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-001' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(VAULT_ID);
    expect(body.status).toBe('pending');
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'VAULT_SYNC',
      { vaultId: VAULT_ID, vaultPath: 'D:/Backups/Vault', snapshotId: 'snap-ext-001' },
      expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID })
    );
  });

  it('binds both sync status writes to (id, orgId, deviceId), not id alone', async () => {
    const pendingChain = chainMock([]);
    const failedChain = chainMock([]);
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    updateMock
      .mockReturnValueOnce(pendingChain)
      .mockReturnValueOnce(failedChain);
    queueCommandForExecutionMock.mockResolvedValueOnce({ error: 'Device not found' });

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-003' }),
    });

    expect(res.status).toBe(502);
    // The vault was read in a separate statement, so `id` alone is a
    // check-then-act window: both writes must repeat the axes we authorized.
    // drizzle-orm is NOT mocked in this file, so assert on the values actually
    // bound into the predicate rather than on a stub's shape.
    for (const chain of [pendingChain, failedChain]) {
      expect(chain.where).toHaveBeenCalledTimes(1);
      const operands = predicateOperands(chain.where.mock.calls[0]![0]);
      expect(operands).toEqual(expect.arrayContaining([
        'local_vaults.id', VAULT_ID,
        'local_vaults.org_id', ORG_ID,
        'local_vaults.device_id', DEVICE_ID,
      ]));
    }
  });

  // #3531: the web client posts NO body to this route, while `fetchWithAuth`
  // still sets `Content-Type: application/json`. Under the strict json
  // validator Hono called `c.req.json()` on that empty body and threw
  // `400 Malformed JSON in request body` BEFORE the handler ran, so every
  // Sync Now click failed — silently, because the old UI swallowed the error.
  it('queues a sync when the client posts NO body (the web client never sends one)', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    updateMock.mockReturnValueOnce(chainMock([]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-2' } });

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      // Exactly what fetchWithAuth sends: JSON content-type, no body at all.
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('pending');
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'VAULT_SYNC',
      { vaultId: VAULT_ID, vaultPath: 'D:/Backups/Vault', snapshotId: 'snap-latest' },
      expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID })
    );
  });

  it('fails a sync when dispatch rejects the expected organization before reporting pending', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    updateMock.mockReturnValue(chainMock([]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ error: 'Device not found' });

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-002' }),
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to dispatch sync command to agent' });
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'VAULT_SYNC',
      { vaultId: VAULT_ID, vaultPath: 'D:/Backups/Vault', snapshotId: 'snap-ext-002' },
      expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID })
    );
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it("keeps the failed sync status and answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
    const pendingWrite = chainMock([]);
    const failedWrite = chainMock([]);
    updateMock.mockReturnValueOnce(pendingWrite).mockReturnValueOnce(failedWrite);
    queueCommandForExecutionMock.mockResolvedValueOnce({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-002' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(failedWrite.set).toHaveBeenCalledWith(expect.objectContaining({
      lastSyncStatus: 'failed',
      lastSyncError: 'Failed to dispatch sync command to agent',
    }));
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("still answers not-found, not 409, for a sync of a vault outside the caller's organization", async () => {
    queueCommandForExecutionMock.mockResolvedValue({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-002' }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Vault not found' });
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('still answers 403, not 409, for a sync of a vault whose device is on a site the caller cannot reach', async () => {
    queueCommandForExecutionMock.mockResolvedValue({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([makeVault()]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_B }]));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: 'snap-ext-002' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('denies vault status for a site-restricted caller when the vault device is out-of-site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([makeVault({ deviceId: OTHER_DEVICE_ID })]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_B }]));

    const res = await app.request(`/backup/vault/${VAULT_ID}/status`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).not.toHaveProperty('lastSyncError');
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('returns vault status for a site-restricted caller when the vault device is in an allowed site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([makeVault({ deviceId: DEVICE_ID })]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));

    const res = await app.request(`/backup/vault/${VAULT_ID}/status`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(VAULT_ID);
  });

  it('should get vault status', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeVault({
        lastSyncAt: new Date('2026-03-28T12:00:00.000Z'),
        lastSyncStatus: 'completed',
        lastSyncSnapshotId: 'snap-ext-001',
        syncSizeBytes: 1073741824,
        lastSyncError: null,
      })]))
      .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));

    const res = await app.request(`/backup/vault/${VAULT_ID}/status`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(VAULT_ID);
    expect(body.deviceId).toBe(DEVICE_ID);
    expect(body.lastSyncError).toBeNull();
    expect(body.isActive).toBe(true);
    expect(body.lastSyncStatus).toBe('completed');
    expect(body.lastSyncSnapshotId).toBe('snap-ext-001');
    expect(body.syncSizeBytes).toBe(1073741824);
  });
  // #8385: the vault configured in the UI never reached the device because no
  // route queued vault_configure.
  describe('pushes the device vault configuration (#8385)', () => {
    it('queues vault_configure after creating a vault', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      insertMock.mockReturnValueOnce(chainMock([makeVault()]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'cfg-1' } });

      const res = await app.request('/backup/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, vaultPath: 'D:/Backups/Vault', retentionCount: 7 }),
      });

      expect(res.status).toBe(201);
      expect((await res.json()).deviceConfig).toEqual({ status: 'queued' });
      expect(buildVaultConfigurePayloadMock).toHaveBeenCalledWith(DEVICE_ID, ORG_ID);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'VAULT_CONFIGURE',
        { vaultPath: 'D:/Backups/Vault', retentionCount: 7, enabled: true },
        expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID }),
      );
    });

    it('reports a failed configuration push instead of hiding it, while keeping the saved vault', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      insertMock.mockReturnValueOnce(chainMock([makeVault()]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ error: 'Device not found' });

      const res = await app.request('/backup/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, vaultPath: 'D:/Backups/Vault', retentionCount: 7 }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe(VAULT_ID);
      expect(body.deviceConfig).toEqual({ status: 'failed', error: 'Device not found' });
    });

    it("marks the configuration push TENANT_INACTIVE when the device's organization or partner is not active, while keeping the saved vault", async () => {
      selectMock.mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      insertMock.mockReturnValueOnce(chainMock([makeVault()]));
      queueCommandForExecutionMock.mockResolvedValueOnce({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/backup/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, vaultPath: 'D:/Backups/Vault', retentionCount: 7 }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe(VAULT_ID);
      expect(body.deviceConfig).toEqual({
        status: 'failed',
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        code: 'TENANT_INACTIVE',
      });
    });

    it.each([
      ['PATCH', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' }, body: JSON.stringify({ retentionCount: 4 }) }],
      ['DELETE', { method: 'DELETE', headers: { Authorization: 'Bearer token' } }],
    ])("%s marks the configuration push TENANT_INACTIVE when the device's organization or partner is not active", async (_m, init) => {
      updateMock.mockReturnValueOnce(chainMock([makeVault()]));
      queueCommandForExecutionMock.mockResolvedValueOnce({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request(`/backup/vault/${VAULT_ID}`, init as RequestInit);

      expect(res.status).toBe(200);
      expect((await res.json()).deviceConfig).toEqual({
        status: 'failed',
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        code: 'TENANT_INACTIVE',
      });
    });

    it('queues vault_configure after updating a vault', async () => {
      updateMock.mockReturnValueOnce(chainMock([makeVault({ vaultPath: 'E:/Vault' })]));
      buildVaultConfigurePayloadMock.mockResolvedValueOnce({ vaultPath: 'E:/Vault', retentionCount: 7, enabled: true });

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ vaultPath: 'E:/Vault' }),
      });

      expect(res.status).toBe(200);
      expect((await res.json()).deviceConfig).toEqual({ status: 'queued' });
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'VAULT_CONFIGURE',
        { vaultPath: 'E:/Vault', retentionCount: 7, enabled: true },
        expect.objectContaining({ expectedOrgId: ORG_ID }),
      );
    });

    it('PATCH { isActive: false } deactivates the vault and pushes the device configuration', async () => {
      const updateChain = chainMock([makeVault({ isActive: false })]);
      updateMock.mockReturnValueOnce(updateChain);
      buildVaultConfigurePayloadMock.mockResolvedValueOnce({ enabled: false });

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ isActive: false }),
      });

      expect(res.status).toBe(200);
      expect((await res.json()).isActive).toBe(false);
      expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ isActive: false }));
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        DEVICE_ID, 'VAULT_CONFIGURE', { enabled: false }, expect.objectContaining({ expectedOrgId: ORG_ID }),
      );
    });

    it('queues vault_configure after deleting (deactivating) a vault', async () => {
      updateMock.mockReturnValueOnce(chainMock([makeVault({ isActive: false })]));
      buildVaultConfigurePayloadMock.mockResolvedValueOnce({ enabled: false });

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).deviceConfig).toEqual({ status: 'queued' });
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        DEVICE_ID, 'VAULT_CONFIGURE', { enabled: false }, expect.objectContaining({ expectedOrgId: ORG_ID }),
      );
    });

    it.each([
      ['PATCH', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' }, body: JSON.stringify({ retentionCount: 4 }) }],
      ['DELETE', { method: 'DELETE', headers: { Authorization: 'Bearer token' } }],
    ])('%s still succeeds and reports deviceConfig failed when building the push throws', async (_m, init) => {
      updateMock.mockReturnValueOnce(chainMock([makeVault()]));
      buildVaultConfigurePayloadMock.mockRejectedValueOnce(new Error('db hiccup'));

      const res = await app.request(`/backup/vault/${VAULT_ID}`, init as RequestInit);

      expect(res.status).toBe(200);
      expect((await res.json()).deviceConfig).toEqual({
        status: 'failed',
        error: 'Failed to send the vault configuration to the device',
      });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('does not queue vault_configure when the update matched no vault', async () => {
      updateMock.mockReturnValueOnce(chainMock([]));

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ vaultPath: 'E:/Vault' }),
      });

      expect(res.status).toBe(404);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });
  });

  describe('sync snapshot default (#8385)', () => {
    it("syncs the device's newest snapshot when the caller names none", async () => {
      const pendingChain = chainMock([]);
      selectMock
        .mockReturnValueOnce(chainMock([makeVault()]))
        .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      updateMock.mockReturnValueOnce(pendingChain);
      queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'sync-1' } });

      const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).snapshotId).toBe('snap-latest');
      expect(resolveVaultSyncSourceMock).toHaveBeenCalledWith(DEVICE_ID, ORG_ID, undefined);
      expect(pendingChain.set).toHaveBeenCalledWith(expect.objectContaining({
        lastSyncStatus: 'pending',
        lastSyncSnapshotId: 'snap-latest',
      }));
    });

    it('refuses a sync with no snapshot to sync, without marking the vault pending', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeVault()]))
        .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      resolveVaultSyncSourceMock.mockResolvedValueOnce({
        ok: false, status: 400, error: 'No backup snapshot to sync yet: run a file backup on this device first',
      });

      const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/no backup snapshot/i);
      expect(updateMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('resolves the named snapshot on this device in this org', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeVault()]))
        .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));

      const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: 'snap-chosen' }),
      });

      expect(res.status).toBe(200);
      expect(resolveVaultSyncSourceMock).toHaveBeenCalledWith(DEVICE_ID, ORG_ID, 'snap-chosen');
    });

    // #11858: Sync now read the helper's default store, not the device's
    // policy-linked local destination.
    it('names the destination the snapshot was written to in the command', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeVault()]))
        .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      updateMock.mockReturnValueOnce(chainMock([]));
      const ref = { configId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', orgId: ORG_ID };
      resolveVaultSyncSourceMock.mockResolvedValueOnce({
        ok: true, snapshotId: 'snap-dest', destination: { provider: 'local', providerConfigRef: ref },
      });

      const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'VAULT_SYNC',
        { vaultId: VAULT_ID, vaultPath: 'D:/Backups/Vault', snapshotId: 'snap-dest', provider: 'local', providerConfigRef: ref },
        expect.objectContaining({ expectedOrgId: ORG_ID }),
      );
    });

    it('refuses a sync whose snapshot destination no longer resolves, without marking the vault pending', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([makeVault()]))
        .mockReturnValueOnce(chainMock([{ siteId: SITE_A }]));
      resolveVaultSyncSourceMock.mockResolvedValueOnce({
        ok: false, status: 422, error: 'Backup destination configuration not found for this snapshot',
      });

      const res = await app.request(`/backup/vault/${VAULT_ID}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(422);
      expect((await res.json()).error).toBe('Backup destination configuration not found for this snapshot');
      expect(updateMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });
  });

  // #8385 UI bug 3: the Device column showed a UUID prefix because the list
  // never carried a device name.
  describe('network share vaults are not supported', () => {
    it.each([
      ['an SMB share type', { vaultType: 'smb', vaultPath: 'D:/Backups/Vault' }],
      ['a UNC path', { vaultType: 'local', vaultPath: '\\\\nas\\vault' }],
      ['an extended UNC path', { vaultType: 'usb', vaultPath: '\\\\?\\UNC\\nas\\vault' }],
      ['a forward-slash UNC path', { vaultPath: '//nas/vault' }],
      ['a GLOBALROOT device path', { vaultType: 'local', vaultPath: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Vault' }],
      ['a relative path', { vaultType: 'usb', vaultPath: 'Vault' }],
    ])('refuses to create a vault with %s', async (_label, target) => {
      selectMock.mockReturnValue(chainMock([{ siteId: SITE_A }]));
      insertMock.mockReturnValue(chainMock([makeVault(target)]));

      const res = await app.request('/backup/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, retentionCount: 7, ...target }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/not supported/);
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it.each([
      ['an SMB share type', { vaultType: 'smb' }],
      ['a UNC path', { vaultPath: '\\\\nas\\vault' }],
    ])('refuses to update a vault to %s', async (_label, target) => {
      updateMock.mockReturnValue(chainMock([makeVault(target)]));

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(target),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/not supported/);
      expect(updateMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('still deactivates a saved SMB share vault', async () => {
      updateMock.mockReturnValueOnce(chainMock([makeVault({ vaultType: 'smb', vaultPath: '\\\\nas\\vault', isActive: false })]));

      const res = await app.request(`/backup/vault/${VAULT_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
    });
  });

  it('returns each vault device name (display name, else hostname)', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      { ...makeVault(), deviceDisplayName: 'File Server', deviceHostname: 'fs01' },
      { ...makeVault({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: OTHER_DEVICE_ID }), deviceDisplayName: null, deviceHostname: 'ws02' },
    ]));

    const res = await app.request('/backup/vault', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.map((row: any) => row.deviceName)).toEqual(['File Server', 'ws02']);
    expect(data.map((row: any) => row.deviceHostname)).toEqual(['fs01', 'ws02']);
    expect(data[0]).not.toHaveProperty('deviceDisplayName');
  });
});

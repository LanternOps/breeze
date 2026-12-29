import { describe, it, expect, vi, beforeEach } from 'vitest';

import { PgDialect } from 'drizzle-orm/pg-core';

function expectWarningOnly() {
  const fields = mockDb.select.mock.calls.find(([selection]) => selection?.errorLog)?.[0];
  expect(fields).not.toHaveProperty('seedResult');
  expect(new PgDialect().sqlToQuery(fields.warning).sql).toContain(`"seed_result"->>'warning'`);
}

const actorGate = vi.hoisted(() => ({ refusal: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('./backupRestoreActorGate', () => ({
  restoreIntegrityRefusalForActor: (...args: unknown[]) => actorGate.refusal(...(args as [])),
}));
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));
vi.mock('./commandQueue', () => ({
  CommandTypes: { BACKUP_RESTORE: 'backup_restore' },
}));
// The org/cross-site restore authorization is covered by
// aiToolsRestoreAuthorization.test.ts and aiToolsRestoreScope.integration.test.ts;
// here it is stubbed so the select sequences below stay the handler's own.
vi.mock('./aiToolsRestoreAuthorization', () => ({
  authorizeAiRestore: vi.fn(async () => ({ ok: true })),
}));
vi.mock('./aiDispatch', () => ({
  aiQueueCommandForExecution: vi.fn(async () => ({ command: { id: 'c1', status: 'sent' } })),
}));
vi.mock('./backupJobCreation', () => ({ createManualBackupJobIfIdle: vi.fn() }));
vi.mock('../jobs/backupEnqueue', () => ({ enqueueBackupDispatch: vi.fn() }));
vi.mock('./backupStoredBytes', () => ({
  sumStoredSnapshotBytes: vi.fn(async () => ({ totalBytes: 0, count: 0 })),
}));
// The vendor-backup leg (#10404) reads the unified backup read model, whose
// SQL is covered by its own tests; stubbed empty here.
const readModel = vi.hoisted(() => ({
  summarizeBackupHealth: vi.fn(async () => ({ endpoints: { total: 0, covered: 0, uncovered: 0 }, byHealth: {}, byStatus: {}, byRecency: {} })),
  listBackupHealthRows: vi.fn(async () => ({ rows: [], nextCursor: null })),
  getProviderCoverageForDevices: vi.fn(async () => new Map()),
}));
vi.mock('./backupHealthReadModel', () => readModel);

import { db } from '../db';
import { registerBackupTools } from './aiToolsBackup';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

const mockDb = db as unknown as { select: ReturnType<typeof vi.fn>; insert: ReturnType<typeof vi.fn> };

function handlerFor(name: string): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerBackupTools(reg);
  const tool = reg.get(name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  return tool.handler;
}

function makeAuth(allowedSiteIds?: string[]): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: {} as any,
    partnerId: null,
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    allowedSiteIds,
    canAccessSite: (siteId) => (!allowedSiteIds ? true : !!siteId && allowedSiteIds.includes(siteId)),
    aiOrigin: { kind: 'ai_assistant', sessionId: 'test-session' },
  };
}

// device lookups in backup select { id, ... , siteId }
function deviceFirstThen(deviceRow: Record<string, unknown> | undefined, rest: () => unknown) {
  let call = 0;
  mockDb.select.mockImplementation(() => {
    call++;
    if (call === 1) return { from: () => ({ where: () => ({ limit: () => Promise.resolve(deviceRow ? [deviceRow] : []) }) }) };
    return rest();
  });
}

describe('backup tools — per-device site scoping', () => {
  beforeEach(() => vi.clearAllMocks());

  it('get_backup_status denies a device in a forbidden site', async () => {
    deviceFirstThen({ id: 'd1', siteId: 'site-B' }, () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) }));
    const result = await handlerFor('get_backup_status')({ deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('access denied');
    expect(readModel.getProviderCoverageForDevices).not.toHaveBeenCalled();
  });

  it('get_backup_status allows a device in an allowed site (unrestricted unaffected)', async () => {
    // Subsequent queries (jobs/snapshots) have varied shapes; make a chainable
    // thenable that resolves to [] regardless of orderBy/limit/where chaining.
    const empty: any = Promise.resolve([]);
    empty.where = () => empty; empty.orderBy = () => empty; empty.limit = () => empty; empty.from = () => empty;
    deviceFirstThen({ id: 'd1', siteId: 'site-Z' }, () => ({ from: () => empty }));
    const result = await handlerFor('get_backup_status')({ deviceId: 'd1' }, makeAuth(undefined));
    const parsed = JSON.parse(result);
    expect(parsed.deviceId).toBe('d1');
    expectWarningOnly();
  });

  it('browse_snapshots denies a device in a forbidden site', async () => {
    deviceFirstThen({ id: 'd1', hostname: 'h', siteId: 'site-B' }, () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) }));
    const result = await handlerFor('browse_snapshots')({ deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('access denied');
  });

  it('trigger_backup denies a device in a forbidden site', async () => {
    deviceFirstThen({ id: 'd1', status: 'online', siteId: 'site-B' }, () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }));
    const result = await handlerFor('trigger_backup')({ deviceId: 'd1', configId: 'cfg1' }, makeAuth(['site-A']));
    expect(result).toContain('access denied');
  });

  it('restore_snapshot denies a device in a forbidden site', async () => {
    deviceFirstThen({ id: 'd1', siteId: 'site-B' }, () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }));
    const result = await handlerFor('restore_snapshot')({ snapshotId: 's1', deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('access denied');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });
});

describe('query_backups list_jobs — site narrowing (device-keyed jobs)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('site-restricted caller with no in-scope devices gets empty jobs, without scanning all jobs', async () => {
    let jobsRan = false;
    mockDb.select.mockImplementation((cols?: unknown) => {
      // resolveSiteAllowedDeviceIds selects { id, siteId }
      if (cols && typeof cols === 'object' && 'id' in (cols as object) && 'siteId' in (cols as object) && Object.keys(cols as object).length === 2) {
        return { from: () => ({ where: () => Promise.resolve([{ id: 'd1', siteId: 'site-FORBIDDEN' }]) }) };
      }
      jobsRan = true;
      return { from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ id: 'job-unscoped' }]) }) }) }) }) }) };
    });
    const result = await handlerFor('query_backups')({ action: 'list_jobs' }, makeAuth(['site-A']));
    const parsed = JSON.parse(result);
    expect(parsed.showing).toBe(0);
    expect(jobsRan).toBe(false);
  });

  it('unrestricted caller lists jobs normally (no regression)', async () => {
    mockDb.select.mockImplementation(() => ({
      from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ id: 'job1' }]) }) }) }) }) }),
    }));
    const result = await handlerFor('query_backups')({ action: 'list_jobs' }, makeAuth(undefined));
    const parsed = JSON.parse(result);
    expect(parsed.showing).toBe(1);
    expectWarningOnly();
  });

  it('fails closed (empty, no query) for a site-restricted caller whose org never resolves', async () => {
    let jobsRan = false;
    mockDb.select.mockImplementation(() => {
      jobsRan = true;
      return { from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ id: 'job-unscoped' }]) }) }) }) }) }) };
    });
    const auth = { ...makeAuth(['site-A']), orgId: null, accessibleOrgIds: [] };
    const result = await handlerFor('query_backups')({ action: 'list_jobs' }, auth);
    const parsed = JSON.parse(result);
    expect(parsed.showing).toBe(0);
    expect(parsed.jobs).toEqual([]);
    expect(jobsRan).toBe(false);
  });
});

describe('restore_snapshot — cross-site snapshot authorization (source device site)', () => {
  beforeEach(() => vi.clearAllMocks());

  const snapshotRow = {
    id: 's1', orgId: 'org-1', providerSnapshotId: 'provider-xyz', deviceId: 'src-dev',
    configId: 'cfg-1', metadata: {}, size: 1024, hardwareProfile: {},
  };
  const providerConfigRow = { provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } };

  // Return the queued selects in order.
  function seqSelect(results: Array<unknown[]>) {
    let call = 0;
    mockDb.select.mockImplementation(() => {
      const rows = results[call++] ?? [];
      return { from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }) };
    });
  }

  it('denies a Site-A target + Site-B snapshot (cross-site restore) and does not insert', async () => {
    seqSelect([
      [{ id: 'd1', siteId: 'site-A' }], // target device (allowed)
      [snapshotRow],                    // snapshot row (source deviceId = src-dev)
      [{ siteId: 'site-B' }],           // snapshot source device → forbidden site
    ]);
    const result = await handlerFor('restore_snapshot')({ snapshotId: 's1', deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('access denied');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('allows a same-site restore (Site-A target + Site-A snapshot) and inserts a restore job', async () => {
    seqSelect([
      [{ id: 'd1', orgId: 'org-1', siteId: 'site-A' }],   // target device (allowed)
      [snapshotRow],                      // snapshot row
      [{ siteId: 'site-A' }],             // snapshot source device → same site, allowed
      [{ id: 'd1', status: 'online' }],   // target device online check
      [providerConfigRow],                // backup destination config lookup
    ]);
    const now = new Date();
    const rj = {
      id: 'rj', deviceId: 'd1', snapshotId: 's1', restoreType: 'full', selectedPaths: [],
      status: 'pending', targetPath: null, targetConfig: null, createdAt: now, startedAt: null,
      completedAt: null, updatedAt: now, restoredSize: null, restoredFiles: null, commandId: null,
    };
    (db as any).insert = vi.fn(() => ({ values: () => ({ returning: () => Promise.resolve([rj]) }) }));
    (db as any).update = vi.fn(() => ({ set: () => ({ where: () => ({ returning: () => Promise.resolve([{ ...rj, status: 'running', commandId: 'c1' }]) }) }) }));
    const result = await handlerFor('restore_snapshot')({ snapshotId: 's1', deviceId: 'd1' }, makeAuth(['site-A']));
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect((db as any).insert).toHaveBeenCalled();
  });

  it('unrestricted caller restores without a source-device query (no regression)', async () => {
    // Unrestricted: loader skips the source-device gate. Selects: target, snapshot, target-online.
    seqSelect([
      [{ id: 'd1', orgId: 'org-1', siteId: 'site-Z' }], // target device
      [snapshotRow],                    // snapshot row
      [{ id: 'd1', status: 'online' }], // target device online check
      [providerConfigRow],              // backup destination config lookup
    ]);
    const now = new Date();
    const rj = {
      id: 'rj', deviceId: 'd1', snapshotId: 's1', restoreType: 'full', selectedPaths: [],
      status: 'pending', targetPath: null, targetConfig: null, createdAt: now, startedAt: null,
      completedAt: null, updatedAt: now, restoredSize: null, restoredFiles: null, commandId: null,
    };
    (db as any).insert = vi.fn(() => ({ values: () => ({ returning: () => Promise.resolve([rj]) }) }));
    (db as any).update = vi.fn(() => ({ set: () => ({ where: () => ({ returning: () => Promise.resolve([{ ...rj, status: 'running', commandId: 'c1' }]) }) }) }));
    const result = await handlerFor('restore_snapshot')({ snapshotId: 's1', deviceId: 'd1' }, makeAuth(undefined));
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    // Only a destination reference is queued; the stored credential is
    // resolved when the command is delivered.
    const { aiQueueCommandForExecution } = await import('./aiDispatch');
    const queuedPayload = vi.mocked(aiQueueCommandForExecution).mock.lastCall![4] as Record<string, unknown>;
    expect(queuedPayload).toMatchObject({
      provider: 's3',
      providerConfigRef: { configId: 'cfg-1', orgId: 'org-1' },
    });
    expect(queuedPayload).not.toHaveProperty('providerConfig');
    expect(JSON.stringify(queuedPayload)).not.toContain('breeze-backups');
  });
});

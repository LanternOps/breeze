import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Mock the DB so we can drive cascade behavior deterministically. The
// integration test exercises the real Postgres flow.
const mockState = vi.hoisted(() => ({
  /** queued execute() responses (FIFO). Each can be either an array
   *  (matches `result.length`) or `{ rowCount }` for delete results. */
  executeResponses: [] as Array<unknown>,
  /** captured SQL strings (best-effort .toString()) for verification. */
  executedSql: [] as string[],
  /** captured fkEdges to return for topological lookup. */
  fkEdges: [] as Array<{ child_table: string; parent_table: string }>,
  /** rows the W08 attachment object pre-clear SELECT returns (default: none). */
  attachmentKeyRows: [] as Array<{ storage_key: string }>,
  softwareKeyRows: [] as Array<{ storageKey: string | null }>,
  /** rows the execution-plane W01 artifact blob pre-clear SELECT returns. */
  artifactKeyRows: [] as Array<{ blob_key: string }>,
  /** when set, the artifact key SELECT rejects with this instead of returning rows. */
  artifactKeyError: null as unknown,
  /** rows the legal-hold precheck SELECT returns (default: none, i.e. no hold). */
  legalHoldRows: [] as Array<{ id: string }>,
  isolationRows: [] as Array<{ isolationId: string; deviceId: string }>,
}));

function sqlToText(q: unknown): string {
  // Drizzle's sql template stringifies as `[object Object]`; reach into
  // `queryChunks` for the literal text fragments. Nested sql.raw()
  // chunks have their own queryChunks → recurse.
  if (q && typeof q === 'object' && 'queryChunks' in q) {
    const chunks = (q as { queryChunks: unknown[] }).queryChunks;
    return chunks
      .map((c) => {
        if (c && typeof c === 'object') {
          if ('value' in c && Array.isArray((c as { value: unknown[] }).value)) {
            return ((c as { value: string[] }).value).join('');
          }
          if ('queryChunks' in c) return sqlToText(c);
        }
        return '';
      })
      .join(' ')
      // sql.raw() identifiers are separate chunks, so the join above leaves
      // runs of whitespace; collapse them so assertions read like the SQL.
      .replace(/\s+/g, ' ');
  }
  return String(q);
}

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn(<T,>(fn: () => Promise<T>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    execute: vi.fn((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      mockState.executedSql.push(text);
      if (/SELECT id FROM (?:organizations|devices).*FOR (?:NO KEY )?UPDATE/is.test(text)) return Promise.resolve([]);
      // Topological query: if it asks for FK edges, return those.
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      // Legal-hold precheck — a plain SELECT, not a DELETE, so it must not
      // consume a queued rowCount response. Default: no hold in effect.
      if (text.includes('legal_hold')) {
        return Promise.resolve(mockState.legalHoldRows ?? []);
      }
      // SET LOCAL statements don't consume the queue (they're bookkeeping
      // for the audit_logs DELETE bypass).
      if (text.includes('SET LOCAL')) {
        return Promise.resolve({ rowCount: 0 });
      }
      // W08 #3902: the attachment object pre-clear is a SELECT, not a DELETE.
      // It must NOT consume a queued rowCount response, or every existing
      // `executeResponses` fixture silently shifts by one and the row-count
      // assertions below start measuring the wrong statements.
      if (text.includes('AS storage_key')) {
        return Promise.resolve(mockState.attachmentKeyRows);
      }
      // Execution plane W01: the artifact blob pre-clear is a SELECT too, and
      // for the same reason must not consume a queued rowCount response.
      if (text.includes('SELECT blob_key')) {
        if (mockState.artifactKeyError) return Promise.reject(mockState.artifactKeyError);
        return Promise.resolve(mockState.artifactKeyRows);
      }
      if (text.includes('SELECT v.s3_key')) {
        return Promise.resolve(mockState.softwareKeyRows);
      }
      if (text.includes('FROM software_deployments d')) {
        return Promise.resolve([{ count: 0 }]);
      }
      if (text.includes('FROM software_inventory i')) {
        return Promise.resolve([{ count: 0 }]);
      }
      if (text.includes('SELECT m.id FROM software_install_methods')) {
        return Promise.resolve([]);
      }
      if (/^\s*SELECT id FROM software_catalog/i.test(text)) {
        return Promise.resolve([]);
      }
      // Step 1c (foreign site-owned topology alerts of this org's devices):
      // six statements that must not shift the queued rowCount fixtures. Its
      // behaviour is proven against real Postgres in
      // topologySiteAlertOriginDeviceDeletion.integration.test.ts.
      if (text.includes('topology_site_id IS NOT NULL')) {
        return Promise.resolve([]);
      }
      const next = mockState.executeResponses.shift();
      if (next === undefined) {
        return Promise.resolve({ rowCount: 0 });
      }
      return Promise.resolve(next as any);
    }),
    insert: vi.fn(() => ({
      values: vi.fn(() => Promise.resolve(undefined)),
    })),
    // The shared-identity detach runs in one transaction; hand the callback
    // this same mock so its statements go through `execute` above.
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const mod = await import('../db');
      return fn(mod.db);
    }),
  },
}));

const authLifecycleMocks = vi.hoisted(() => ({
  advanceUserEpochs: vi.fn(async () => ({})),
  revokeAllRefreshFamilies: vi.fn(async () => undefined),
  runPostCommitCleanup: vi.fn(async () => ({ redisOk: true, permissionCacheOk: true, oauthOk: true })),
}));
vi.mock('./authLifecycle', () => authLifecycleMocks);

// PAM ownership epochs W5 (#8207): evidence holds are exercised in
// orgEvidenceHold's own tests; here every org is un-held so the lookups do not
// consume the queued db.execute row-count fixtures below.
vi.mock('./orgEvidenceHold', async (importActual) => ({
  ...(await importActual<typeof import('./orgEvidenceHold')>()),
  findEvidenceHold: vi.fn(async () => null),
  listHoldsBySurvivor: vi.fn(async () => []),
  listHeldLineage: vi.fn(async () => []),
}));

const { deleteObjectKeysMock } = vi.hoisted(() => ({ deleteObjectKeysMock: vi.fn() }));
vi.mock('./ticketAttachmentStorage', () => ({
  deleteObjectKeys: deleteObjectKeysMock,
}));

// Execution plane W01: the artifact blob store. Only `delete` is used by the
// erasure pre-clear.
const { artifactBlobDeleteMock } = vi.hoisted(() => ({ artifactBlobDeleteMock: vi.fn(async (_key: string) => undefined) }));
vi.mock('./artifacts/blobStorage', () => ({
  getBlobStorage: () => ({ delete: artifactBlobDeleteMock }),
}));

const { deleteSoftwareObjectsMock } = vi.hoisted(() => ({ deleteSoftwareObjectsMock: vi.fn() }));
vi.mock('./s3Storage', () => ({
  deleteObjects: deleteSoftwareObjectsMock,
}));

// W08 #3902: the erasure-failed forensic audit is asserted directly, so the
// audit writer is mocked rather than left to fall through to the mocked db.
const { createAuditLogMock } = vi.hoisted(() => ({ createAuditLogMock: vi.fn(async () => undefined) }));
vi.mock('./auditService', () => ({
  createAuditLog: createAuditLogMock,
}));

// Backup storage fence capture and the policy-level legal-hold sources are
// proven against real Postgres (backupErasureFence.integration.test.ts). Here
// the fence step is a no-op, so the queued rowCount fixtures below line up
// exactly as they did before the fence step existed.
const { captureFenceMock } = vi.hoisted(() => ({
  captureFenceMock: vi.fn(async () => ({ snapshotPrefixes: 0, recoveryMediaKeys: 0, unresolvedIdentity: 0 })),
}));
vi.mock('./backupErasureFence', () => ({
  captureBackupErasureFence: captureFenceMock,
  // Sets a transaction-local GUC the on-delete fence trigger reads; no row
  // effect, so it must not consume a queued rowCount response.
  setBackupErasureContext: vi.fn(async () => undefined),
}));
vi.mock('./erasureBackupLegalHold', () => ({
  findActiveBackupLegalHold: vi.fn(async () => ((mockState.legalHoldRows ?? []).length > 0 ? 'snapshot' : null)),
  findPolicyBackupLegalHoldInContext: vi.fn(async () => null),
}));

// #8117: helper screenshot files are removed after the ai_screenshots step
// commits. The file side is proven on a real directory in
// screenshotStorage.files.test.ts; here only the hand-off is asserted.
const { removeScreenshotFilesMock } = vi.hoisted(() => ({
  removeScreenshotFilesMock: vi.fn(async (_keys: readonly string[], _context: string) => ({ removed: 0, missing: 0, failed: 0 })),
}));
vi.mock('./screenshotFiles', () => ({
  removeScreenshotFiles: removeScreenshotFilesMock,
}));

// Patch compliance report CSVs are removed after the patch_compliance_reports
// step commits. The file side is proven on a real directory in
// patchReportRetention.test.ts / patchReportFiles.test.ts; here only the
// hand-off is asserted.
const { removePatchReportFilesMock } = vi.hoisted(() => ({
  removePatchReportFilesMock: vi.fn(async (_reports: ReadonlyArray<{ id: string; outputPath: string | null }>, _context: string) => ({ removed: 0, missing: 0, failed: 0, unresolvable: 0 })),
}));
vi.mock('./patchReportFiles', () => ({
  removePatchReportFiles: removePatchReportFilesMock,
}));

// Live AI sandboxes are destroyed before the walk deletes their rows; the
// teardown itself is unit-tested in workspace/orgSandboxTeardown.test.ts.
const { destroyOrgLiveSandboxesMock, countOrgSandboxesPendingDestroyMock } = vi.hoisted(() => ({
  destroyOrgLiveSandboxesMock: vi.fn(async (_orgId: string) => ({ destroyed: 0, failed: 0 })),
  countOrgSandboxesPendingDestroyMock: vi.fn(async (_orgId: string) => 0),
}));
vi.mock('./workspace/orgSandboxTeardown', () => ({
  destroyOrgLiveSandboxes: destroyOrgLiveSandboxesMock,
  countOrgSandboxesPendingDestroy: countOrgSandboxesPendingDestroyMock,
}));

import {
  getOrgCascadeDeleteOrder,
  cascadeDeleteOrg,
  assertIsolationErasureSafe,
  topologicalCascadeOrder,
  TenantCascadeRefusalError,
  __tenantCascadeTestHooks,
  __testOnly,
} from './tenantCascade';
import { db, withDbTransaction, withSystemDbAccessContext } from '../db';

const cascadeOrder = getOrgCascadeDeleteOrder();
/** Drops any queued pending-sandbox count a case did not use, back to none pending. */
function resetPendingCount(): void {
  countOrgSandboxesPendingDestroyMock.mockReset();
  countOrgSandboxesPendingDestroyMock.mockImplementation(async () => 0);
}
// Captured before any test swaps it out, so a later suite can delegate to it.
const defaultExecuteImpl = vi.mocked(db.execute).getMockImplementation()!;
const defaultSystemContextImpl = vi.mocked(withSystemDbAccessContext).getMockImplementation()!;

describe('getOrgCascadeDeleteOrder()', () => {
  it('has every entry as a safe identifier', () => {
    for (const t of cascadeOrder) {
      expect(t).toMatch(/^[a-z_][a-z0-9_]*$/);
    }
  });

  it('has no duplicates', () => {
    const set = new Set(cascadeOrder);
    expect(set.size).toBe(cascadeOrder.length);
  });

  it('places `organizations` last (it is the id-keyed root)', () => {
    expect(cascadeOrder.at(-1)).toBe('organizations');
  });

  it('includes topology_layout in localeCompare order', () => {
    expect(cascadeOrder).toContain('topology_layout');
    const sorted = [...cascadeOrder].sort((a, b) => a.localeCompare(b));
    // organizations is intentionally last; ignore it for the order check
    const withoutOrgs = cascadeOrder.filter((t) => t !== 'organizations');
    const sortedWithoutOrgs = sorted.filter((t) => t !== 'organizations');
    expect(withoutOrgs).toEqual(sortedWithoutOrgs);
  });

  it('registers report_schedule_recipients in localeCompare order', () => {
    const order = getOrgCascadeDeleteOrder();
    const recipients = order.indexOf('report_schedule_recipients');
    const reports = order.indexOf('reports');

    expect(recipients).toBeGreaterThan(-1);
    expect(reports).toBeGreaterThan(recipients);
    expect(
      order.filter((name) => name !== 'organizations'),
    ).toEqual(
      order
        .filter((name) => name !== 'organizations')
        .sort((a, b) => a.localeCompare(b)),
    );
  });

  it('routes append-only ML feedback labels through the audit-admin delete path', () => {
    expect(cascadeOrder).toContain('ml_feedback_events');
    expect(__testOnly.AUDIT_ADMIN_REQUIRED_TABLES.has('ml_feedback_events')).toBe(true);
  });

  it('routes append-only peripheral delivery evidence through the audit-admin delete path', () => {
    expect(cascadeOrder).toContain('peripheral_policy_delivery_events');
    expect(__testOnly.AUDIT_ADMIN_REQUIRED_TABLES.has('peripheral_policy_delivery_events')).toBe(true);
  });

  it('registers health evidence and latest projection for ordinary tenant erasure', () => {
    expect(cascadeOrder).toContain('agent_health_observations');
    expect(cascadeOrder).toContain('automation_action_results');
    expect(cascadeOrder).toContain('device_agent_health_latest');
    expect(__testOnly.AUDIT_ADMIN_REQUIRED_TABLES.has('agent_health_observations')).toBe(false);
    expect(__testOnly.AUDIT_ADMIN_REQUIRED_TABLES.has('device_agent_health_latest')).toBe(false);
    expect(cascadeOrder).toContain('software_inventory_observations');
    expect(cascadeOrder).toContain('device_software_inventory_state');
    expect(__testOnly.AUDIT_ADMIN_REQUIRED_TABLES.has('software_inventory_observations')).toBe(false);
  });

  it('includes the canonical tenant tables', () => {
    const set = new Set(cascadeOrder);
    for (const required of [
      'devices',
      'users',
      'sites',
      'alerts',
      'audit_logs',
      'agent_logs',
      'ml_feedback_events',
      'monitor_conversion_outputs',
      'monitor_conversions',
      'organizations',
    ]) {
      expect(set.has(required), `missing required table ${required}`).toBe(true);
    }
  });
});

describe('topologicalCascadeOrder', () => {
  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
  });

  it('returns the same set as getOrgCascadeDeleteOrder()', async () => {
    mockState.fkEdges = []; // no FKs → any order is valid, default is alpha
    const order = await topologicalCascadeOrder();
    expect(new Set(order)).toEqual(new Set(cascadeOrder));
    expect(order.length).toBe(cascadeOrder.length);
  });

  it('places a child before its parent when an FK edge exists', async () => {
    // devices.user_id → users.id is contrived but illustrates the
    // direction; if it existed, devices would have to come before users.
    mockState.fkEdges = [{ child_table: 'devices', parent_table: 'users' }];
    const order = await topologicalCascadeOrder();
    const devicesIdx = order.indexOf('devices');
    const usersIdx = order.indexOf('users');
    expect(devicesIdx).toBeLessThan(usersIdx);
  });

  it('throws on FK cycles', async () => {
    mockState.fkEdges = [
      { child_table: 'devices', parent_table: 'users' },
      { child_table: 'users', parent_table: 'devices' },
    ];
    await expect(topologicalCascadeOrder()).rejects.toThrow(/cycle/i);
  });

  // #4247: the ai_agent_runs -> report_runs -> ai_run_artifacts -> ai_agent_runs
  // cycle is broken at the SET NULL artifact_id edge, and ONLY while it is SET NULL.
  const cycle = (artifactDelType: string) => [
    { child_table: 'ai_agent_runs', parent_table: 'report_runs', conname: 'ai_agent_runs_report_run_id_fkey', confdeltype: 'n' },
    { child_table: 'report_runs', parent_table: 'ai_run_artifacts', conname: 'report_runs_artifact_id_ai_run_artifacts_id_fk', confdeltype: artifactDelType },
    { child_table: 'ai_run_artifacts', parent_table: 'ai_agent_runs', conname: 'ai_run_artifacts_run_org_fk', confdeltype: 'c' },
  ];

  it('breaks the report_runs artifact cycle at the SET NULL edge', async () => {
    mockState.fkEdges = cycle('n');
    const order = await topologicalCascadeOrder();
    expect(order.indexOf('ai_run_artifacts')).toBeLessThan(order.indexOf('ai_agent_runs'));
    expect(order.indexOf('ai_agent_runs')).toBeLessThan(order.indexOf('report_runs'));
  });

  it.each(['a', 'c', 'r'])('re-detects the cycle when the break edge is no longer SET NULL (confdeltype %s)', async (t) => {
    mockState.fkEdges = cycle(t);
    await expect(topologicalCascadeOrder()).rejects.toThrow(/cycle/i);
  });

  it('ignores edges between cascade and non-cascade tables', async () => {
    mockState.fkEdges = [
      { child_table: 'something_not_in_list', parent_table: 'users' },
      { child_table: 'devices', parent_table: 'also_not_in_list' },
    ];
    const order = await topologicalCascadeOrder();
    expect(order.length).toBe(cascadeOrder.length);
  });
});

describe('cascadeDeleteOrg', () => {
  afterEach(resetPendingCount);

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    vi.mocked(db.execute).mockClear();
    createAuditLogMock.mockClear();
  });

  it.each(['requested', 'dispatched', 'applying', 'applied', 'verified', 'release_requested', 'released_locally', 'self_released'])(
    'refuses erasure while an episode is %s, before any deletion', async () => {
      mockState.isolationRows = [{ isolationId: '22222222-2222-4222-8222-222222222222', deviceId: '33333333-3333-4333-8333-333333333333' }];
      await expect(cascadeDeleteOrg(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000002',
      )).rejects.toMatchObject({ code: 'isolation_unresolved', message: 'Release network isolation first' });
      expect(mockState.executedSql.some(text => /^\s*delete/i.test(text))).toBe(false);
      expect(createAuditLogMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.erasure.started' }));
    },
  );

  it.each(['released', 'expired', 'failed', 'uninstalled', 'acknowledged'])('allows erasure after isolation is %s', async () => {
    mockState.isolationRows = [];
    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );
    expect(stats.orgId).toBe('00000000-0000-0000-0000-000000000001');
    expect(mockState.executedSql.some(text => /^\s*delete/i.test(text))).toBe(true);
  });

  it('refuses an order that deletes the backup settings before the snapshots, before deleting anything', async () => {
    // The clear at that step removes the backup links the legal-hold re-check reads.
    mockState.fkEdges = [{ child_table: 'config_policy_backup_settings', parent_table: 'backup_snapshots' }];
    await expect(cascadeDeleteOrg('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002'))
      .rejects.toThrow('cascade order deletes config_policy_backup_settings before backup_snapshots');
    expect(mockState.executedSql.some((text) => /^\s*delete/i.test(text))).toBe(false);
  });

  it('refuses erasure while a backup snapshot is under legal hold, before deleting anything', async () => {
    mockState.legalHoldRows = [{ id: 'snap-1' }];

    await expect(
      cascadeDeleteOrg(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000002',
        'admin@example.com',
      ),
    ).rejects.toThrow(TenantCascadeRefusalError);

    // No DELETE statement of any kind was issued.
    expect(mockState.executedSql.some((text) => /^\s*delete/i.test(text))).toBe(false);
    // The refusal itself is audited.
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.refused_legal_hold',
        result: 'failure',
        resourceId: '00000000-0000-0000-0000-000000000001',
      }),
    );
  });

  it('marks a refusal raised mid-walk with the progress already committed', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];
    let steps = 0;
    __tenantCascadeTestHooks.afterTableStep = async () => {
      steps += 1;
      if (steps === 3) throw new TenantCascadeRefusalError('legal_hold_active' as never, 'held mid-walk');
    };
    try {
      const err = await cascadeDeleteOrg(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000002',
      ).then(() => null, (e: unknown) => e);

      expect(err).toBeInstanceOf(TenantCascadeRefusalError);
      const progress = (err as TenantCascadeRefusalError).progress;
      expect(progress).not.toBeNull();
      expect(Object.keys(progress!.tablesDeleted).length).toBeGreaterThanOrEqual(3);
      expect(typeof progress!.totalRowsDeleted).toBe('number');
    } finally {
      delete __tenantCascadeTestHooks.afterTableStep;
    }
  });

  it('destroys the org\'s live AI sandboxes before the walk deletes any row', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];
    let deletesBeforeTeardown = -1;
    destroyOrgLiveSandboxesMock.mockImplementationOnce(async () => {
      deletesBeforeTeardown = mockState.executedSql.filter((text) => /^\s*delete/i.test(text)).length;
      return { destroyed: 1, failed: 0 };
    });

    await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );

    expect(destroyOrgLiveSandboxesMock).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001', undefined);
    expect(deletesBeforeTeardown).toBe(0);
  });

  it('refuses straight after the sandbox teardown, before anything is deleted, while a sandbox is still to destroy', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];
    deleteObjectKeysMock.mockClear();
    destroyOrgLiveSandboxesMock.mockClear();
    countOrgSandboxesPendingDestroyMock.mockClear();
    countOrgSandboxesPendingDestroyMock.mockResolvedValueOnce(1);

    const err = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    ).then(() => null, (e: unknown) => e);

    expect(countOrgSandboxesPendingDestroyMock).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001');
    expect(countOrgSandboxesPendingDestroyMock.mock.invocationCallOrder[0]!)
      .toBeGreaterThan(destroyOrgLiveSandboxesMock.mock.invocationCallOrder.at(-1)!);
    expect(err).toBeInstanceOf(TenantCascadeRefusalError);
    expect((err as TenantCascadeRefusalError).code).toBe('sandbox_destroy_pending');
    expect((err as TenantCascadeRefusalError).progress, 'nothing was deleted').toBeNull();
    expect(mockState.executedSql.some((text) => /^\s*delete/i.test(text))).toBe(false);
    expect(deleteObjectKeysMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tenant.erasure.refused_sandbox_pending',
      details: expect.objectContaining({ reason: 'sandbox_destroy_pending', tablesDeleted: {}, totalRowsDeleted: 0 }),
      result: 'failure',
    }));
  });

  it('still stops before the ai_run_workspaces step when a sandbox appears after the teardown, as a partial erasure', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];
    countOrgSandboxesPendingDestroyMock.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    const err = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    ).then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(TenantCascadeRefusalError);
    expect((err as TenantCascadeRefusalError).code).toBe('sandbox_destroy_pending');
    expect((err as TenantCascadeRefusalError).progress).not.toBeNull();
    expect(mockState.executedSql.some((text) => /delete\s+from\s+"?ai_run_workspaces/i.test(text))).toBe(false);
    expect(mockState.executedSql.some((text) => /delete\s+from\s+"?organizations/i.test(text))).toBe(false);
  });

  it('a survivor whose held shells this run already erased reports a failed sandbox destroy as a failure, not a refusal', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];
    const survivor = '00000000-0000-0000-0000-000000000001';
    const shell = '00000000-0000-0000-0000-0000000000c1';
    const { listHoldsBySurvivor } = await import('./orgEvidenceHold');
    vi.mocked(listHoldsBySurvivor).mockResolvedValueOnce([
      { loserOrgId: shell, survivorOrgId: survivor, mergeEventId: 'merge-1', reason: 'merge' } as never,
    ]);
    countOrgSandboxesPendingDestroyMock.mockImplementation(async (orgId: string) => (orgId === survivor ? 1 : 0));

    const err = await cascadeDeleteOrg(survivor, '00000000-0000-0000-0000-000000000002')
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err, 'a held shell is already gone, so this is not a clean refusal').not.toBeInstanceOf(TenantCascadeRefusalError);
    expect((err as Error).message).toContain('held shell');
    expect(mockState.executedSql.some((text) => /delete\s+from\s+"?ai_run_workspaces/i.test(text) && text.includes(survivor))).toBe(false);
  });

  it('a refusal at entry carries no progress', async () => {
    mockState.legalHoldRows = [{ id: 'snap-1' }];
    const err = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    ).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TenantCascadeRefusalError);
    expect((err as TenantCascadeRefusalError).progress).toBeNull();
  });

  it('proceeds normally when no backup snapshot is under legal hold', async () => {
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.executeResponses = [];

    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );

    expect(stats.orgId).toBe('00000000-0000-0000-0000-000000000001');
    expect(
      (createAuditLogMock.mock.calls as unknown as Array<[{ action?: string }]>).some(
        ([arg]) => arg?.action === 'tenant.erasure.refused_legal_hold',
      ),
    ).toBe(false);
  });

  it('issues a DELETE for every cascade table plus the audit + cleanup SQL', async () => {
    // Default to 0 rows for every DELETE; the function should still
    // walk through every table.
    mockState.executeResponses = []; // empty queue → 0 rowCount default
    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
      'admin@example.com',
    );

    // tablesDeleted should contain every cascade table (plus device_commands).
    expect(Object.keys(stats.tablesDeleted)).toEqual(
      expect.arrayContaining([
        ...cascadeOrder,
        'device_commands',
      ]),
    );
    expect(stats.totalRowsDeleted).toBe(0);
    expect(stats.orgId).toBe('00000000-0000-0000-0000-000000000001');
    expect(stats.performedBy).toBe('00000000-0000-0000-0000-000000000002');
    expect(stats.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('sums rowCount across tables into totalRowsDeleted', async () => {
    // Provide a non-zero rowCount for the first few execute() calls;
    // device_commands is cleared first then the cascade walk begins.
    mockState.executeResponses = [
      // Shared-identity detach runs before the pre-clears: the users UPDATE
      // and the partner_users.org_ids cleanup. Neither is a deletion, so
      // neither is summed into totalRowsDeleted.
      [{ id: 'user-b' }, { id: 'user-a' }], // users detached (RETURNING id)
      { rowCount: 1 }, // partner_users.org_ids
      { rowCount: 5 }, // device_commands
      // One extra: the accounting_entity_mappings entry also runs a
      // retained-count SELECT (the payment mappings that still owe QuickBooks a
      // delete), which consumes a queued response but is deliberately NOT summed
      // into totalRowsDeleted — it deletes nothing.
      // Three more: the step on tickets locks the tickets, the organization and
      // the tickets again.
      ...Array(cascadeOrder.length + 4).fill({ rowCount: 3 }),
    ];
    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );
    // 5 from device_commands + 3 for each queued response that was a deletion
    // (the ticket mail has several of its own, so the queue ends before the walk).
    expect(stats.totalRowsDeleted).toBe(5 + 3 * cascadeOrder.length);
    expect(stats.usersDetached).toBe(2);
    // Detached users go through the same session cutoff as a membership
    // removal: epoch + refresh families in the transaction, cleanup after.
    expect(authLifecycleMocks.advanceUserEpochs.mock.calls.map((c) => (c as unknown[])[1])).toEqual(['user-a', 'user-b']);
    expect(authLifecycleMocks.revokeAllRefreshFamilies).toHaveBeenCalledTimes(2);
    expect(authLifecycleMocks.runPostCommitCleanup.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['user-a', 'user-b']);
  });

  it('tolerates a missing associated system-scoped table (42P01, FLAT shape)', async () => {
    // The flat shape — SQLSTATE on the error itself. Kept, but note it does
    // NOT exercise what production actually throws: see the wrapped-shape test
    // below, which is the one that fails against a top-level `.code` read.
    //
    // Override the default mock to make ONLY the device_commands DELETE
    // throw 42P01; everything else returns 0.
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('device_commands')) {
        const err: any = new Error('relation "device_commands" does not exist');
        err.code = '42P01';
        return Promise.reject(err);
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );
    expect(stats.totalRowsDeleted).toBe(0);
  });

  /**
   * The shape production ACTUALLY throws.
   *
   * `drizzle-orm/postgres-js` catches the postgres-js `PostgresError` and
   * rethrows a `DrizzleQueryError` whose own `.code` is undefined — the
   * SQLSTATE is on `.cause`. The flat fixture above passes whether
   * `isUndefinedTable` reads `err.code` or unwraps, so it proved nothing; this
   * one fails against the top-level read.
   *
   * What that broken read cost: `isUndefinedTable` returns false for a
   * genuinely missing table, so the `!isUndefinedTable(err)` branch fires,
   * writes an erasure-FAILED forensic audit, and throws — aborting a GDPR org
   * erasure partway through on any deployment that simply does not have one of
   * the optional tables. The helper exists to tolerate exactly that.
   */
  it('tolerates a missing associated table when the SQLSTATE is WRAPPED (DrizzleQueryError)', async () => {
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('device_commands')) {
        // Faithful to Drizzle: own `.code` undefined, SQLSTATE on `.cause`.
        const cause: any = new Error('relation "device_commands" does not exist');
        cause.code = '42P01';
        const wrapped: any = new Error('Failed query: delete from device_commands');
        wrapped.name = 'DrizzleQueryError';
        wrapped.cause = cause;
        return Promise.reject(wrapped);
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    // Must COMPLETE. Against the top-level read this rejects instead.
    const stats = await cascadeDeleteOrg(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    );
    expect(stats.totalRowsDeleted).toBe(0);
  });

  it('re-throws and aborts cascade on a non-42P01 error', async () => {
    // FK edge query returns []; the first DELETE call AFTER the associated
    // pre-clears (ASSOCIATED_SYSTEM_SCOPED_TABLES; counted below, not named
    // here, because the list keeps growing) throws a
    // non-42P01 — i.e. the first ordered cascade-table DELETE, which is the
    // path that wraps errors with `DELETE from "<table>"` context.
    const associatedCount = __testOnly.ASSOCIATED_SYSTEM_SCOPED_TABLES.length;
    let callIdx = 0;
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve([]);
      }
      // W08 #3902: the attachment object pre-clear SELECT runs before the
      // associated-table loop; excluded from the index so `associatedCount + 1`
      // still names the FIRST ordered cascade-table DELETE.
      if (text.includes('AS storage_key')) {
        return Promise.resolve([]);
      }
      callIdx += 1;
      if (callIdx === associatedCount + 1) {
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    await expect(
      cascadeDeleteOrg(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000002',
      ),
    ).rejects.toThrow(/DELETE from "/);
  });
});

describe('quoteIdent', () => {
  it('quotes safe identifiers', () => {
    expect(__testOnly.quoteIdent('devices')).toBe('"devices"');
    expect(__testOnly.quoteIdent('audit_logs')).toBe('"audit_logs"');
  });

  it('refuses unsafe identifiers', () => {
    expect(() => __testOnly.quoteIdent('devices; DROP TABLE users')).toThrow();
    expect(() => __testOnly.quoteIdent('"injected"')).toThrow();
    expect(() => __testOnly.quoteIdent('123_starts_with_digit')).toThrow();
  });
});

describe('ticket_attachments registration (W08 #3902)', () => {
  it('is in the org cascade list between ticket_alert_links and ticket_email_links', () => {
    const order = getOrgCascadeDeleteOrder();
    const i = order.indexOf('ticket_attachments');
    expect(i).toBeGreaterThan(-1);
    expect(order.indexOf('ticket_alert_links')).toBeLessThan(i);
    expect(i).toBeLessThan(order.indexOf('ticket_email_links'));
    expect(i).toBeLessThan(order.indexOf('tickets')); // FK child before parent
  });
});

/**
 * W08 #3902 / spec D9 — attachment OBJECTS are cleared before the row cascade.
 * The rows are the only index to the object keys, so the reverse order would
 * leave customer bytes in the bucket that nothing can find.
 */
describe('cascadeDeleteOrg attachment object pre-clear (W08 #3902)', () => {
  const ORG = '00000000-0000-0000-0000-000000000001';
  const BY = '00000000-0000-0000-0000-000000000002';

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.attachmentKeyRows = [];
    mockState.softwareKeyRows = [];
    vi.mocked(db.execute).mockClear();
    deleteObjectKeysMock.mockReset();
    deleteObjectKeysMock.mockResolvedValue(undefined);
    deleteSoftwareObjectsMock.mockReset();
    deleteSoftwareObjectsMock.mockResolvedValue(undefined);
    createAuditLogMock.mockClear();
  });

  function rigKeys(rows: Array<{ storage_key: string }>) {
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      mockState.executedSql.push(text);
      if (text.includes('AS storage_key')) return Promise.resolve(rows);
      return Promise.resolve({ rowCount: 0 });
    }) as any);
  }

  it('reads the s3 keys and deletes the objects BEFORE the first cascade DELETE', async () => {
    const order: string[] = [];
    deleteObjectKeysMock.mockImplementation(async () => { order.push('objects'); });
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('AS storage_key')) {
        order.push('select-keys');
        if (text.includes('org_documents')) return Promise.resolve([{ storage_key: 'org-documents/d1' }]);
        if (text.includes('ticket_attachments')) return Promise.resolve([{ storage_key: 'ticket-attachments/a1' }]);
        return Promise.resolve([]);
      }
      if (/^\s*delete/i.test(text)) order.push(`delete:${text.slice(0, 60)}`);
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    await cascadeDeleteOrg(ORG, BY);

    // W03: one key READ per byte table (so a missing table cannot blind the
    // other), then still exactly ONE object-delete batch, and only then rows.
    const objectsAt = order.indexOf('objects');
    expect(objectsAt).toBeGreaterThan(0);
    expect(order.slice(0, objectsAt).every((s) => s === 'select-keys')).toBe(true);
    expect(order.filter((s) => s === 'objects')).toHaveLength(1);
    expect(order.slice(objectsAt + 1).every((s) => s.startsWith('delete:'))).toBe(true);
    expect(deleteObjectKeysMock).toHaveBeenCalledTimes(1);
    expect(deleteObjectKeysMock).toHaveBeenCalledWith(['ticket-attachments/a1', 'org-documents/d1']);
  });

  it('scopes the key read to this org and to s3-backed rows only, for every byte table', async () => {
    rigKeys([]);
    await cascadeDeleteOrg(ORG, BY);
    const keyQueries = mockState.executedSql.filter((t) => t.includes('AS storage_key'));
    // W03: one read PER byte table, not a UNION. A union means a missing table
    // blinds the read for the other one too (a 42P01 on either is tolerated),
    // which would skip the object pre-clear for a table that does exist.
    expect(keyQueries.some((q) => q.includes('ticket_attachments'))).toBe(true);
    expect(keyQueries.some((q) => q.includes('org_documents'))).toBe(true);
    for (const q of keyQueries) {
      expect(q).toContain('org_id');
      expect(q).toContain("storage_backend = 's3'");
    }
  });

  it('pre-clears on-behalf acceptance EVIDENCE objects (#6633) from their own key/backend columns', async () => {
    const keyQueries: string[] = [];
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('AS storage_key')) {
        keyQueries.push(text);
        return Promise.resolve(
          text.includes('quote_acceptances')
            ? [{ storage_key: 'quote-acceptance-evidence/e1' }]
            : [],
        );
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    await cascadeDeleteOrg(ORG, BY);

    const evidenceRead = keyQueries.find((q) => q.includes('quote_acceptances'));
    expect(evidenceRead).toBeDefined();
    expect(evidenceRead).toContain('evidence_storage_key');
    expect(evidenceRead).toContain("evidence_storage_backend = 's3'");
    expect(evidenceRead).toContain('org_id');
    expect(deleteObjectKeysMock).toHaveBeenCalledWith(['quote-acceptance-evidence/e1']);
  });

  it('an absent org_documents table does NOT blind the ticket-attachment pre-clear', async () => {
    // A partial-schema fixture (or a not-yet-migrated deployment) raises 42P01
    // for one table. The other table's keys must still be read and deleted
    // BEFORE any row goes — otherwise those objects are orphaned forever.
    const undefinedTable = Object.assign(new Error('relation "org_documents" does not exist'), { code: '42P01' });
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('AS storage_key')) {
        if (text.includes('org_documents')) return Promise.reject(undefinedTable);
        if (text.includes('ticket_attachments')) return Promise.resolve([{ storage_key: 'ticket-attachments/a1' }]);
        return Promise.resolve([]);
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    await cascadeDeleteOrg(ORG, BY);
    expect(deleteObjectKeysMock).toHaveBeenCalledTimes(1);
    expect(deleteObjectKeysMock).toHaveBeenCalledWith(['ticket-attachments/a1']);
  });

  it('issues ZERO object deletes for an org with only db-backend attachments', async () => {
    rigKeys([]);
    await cascadeDeleteOrg(ORG, BY);
    expect(deleteObjectKeysMock).not.toHaveBeenCalled();
  });

  it('ABORTS rerunnably on an object-store fault, leaving the rows and writing the failed audit', async () => {
    const deletes: string[] = [];
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('AS storage_key')) {
        return Promise.resolve([{ storage_key: 'ticket-attachments/a1' }]);
      }
      if (/^\s*delete/i.test(text)) deletes.push(text);
      return Promise.resolve({ rowCount: 0 });
    }) as any);
    deleteObjectKeysMock.mockRejectedValue(new Error('bucket unreachable'));

    await expect(cascadeDeleteOrg(ORG, BY)).rejects.toThrow(/rerunnable/i);
    // Nothing was deleted, so a re-run re-reads the same keys and finishes.
    expect(deletes).toHaveLength(0);
    // The forensic breadcrumb names the object pre-clear, not a table.
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.failed',
        result: 'failure',
        details: expect.objectContaining({ failedTable: 'tenant_object_preclear' }),
      }),
    );
  });
});

describe('software package object lifecycle pre-clear', () => {
  const ORG = '00000000-0000-0000-0000-000000000011';
  const BY = '00000000-0000-0000-0000-000000000012';

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.attachmentKeyRows = [];
    mockState.softwareKeyRows = [];
    deleteObjectKeysMock.mockReset();
    deleteObjectKeysMock.mockResolvedValue(undefined);
    deleteSoftwareObjectsMock.mockReset();
    deleteSoftwareObjectsMock.mockResolvedValue(undefined);
    createAuditLogMock.mockClear();
  });

  it('locks the owned catalog/version rows and deletes objects before locator rows', async () => {
    mockState.softwareKeyRows = [
      { storageKey: 'software/org/a.msi' },
      { storageKey: null },
    ];
    const order: string[] = [];
    deleteSoftwareObjectsMock.mockImplementation(async () => { order.push('objects'); });
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      mockState.executedSql.push(text);
      if (text.includes('pg_constraint') || text.includes('contype')) return Promise.resolve([]);
      if (text.includes('AS storage_key')) return Promise.resolve([]);
      if (text.includes('SELECT v.s3_key')) {
        order.push('lock-keys');
        return Promise.resolve(mockState.softwareKeyRows);
      }
      if (text.includes('FROM software_deployments d')) return Promise.resolve([{ count: 0 }]);
      if (text.includes('FROM software_inventory i')) return Promise.resolve([{ count: 0 }]);
      if (text.includes('SELECT m.id FROM software_install_methods')) {
        order.push('lock-methods');
        return Promise.resolve([]);
      }
      if (/DELETE FROM software_versions/i.test(text)) order.push('delete-rows');
      if (/DELETE FROM software_catalog/i.test(text)) order.push('delete-catalogs');
      if (/^\s*SELECT id FROM software_catalog/i.test(text)) {
        order.push('lock-catalogs');
        return Promise.resolve([{ id: 'catalog-1' }]);
      }
      return Promise.resolve({ rowCount: 0 });
    }) as any);

    await cascadeDeleteOrg(ORG, BY);

    expect(order).toEqual([
      'lock-catalogs', 'lock-keys', 'lock-methods', 'objects', 'delete-rows', 'delete-catalogs',
    ]);
    expect(deleteSoftwareObjectsMock).toHaveBeenCalledWith(['software/org/a.msi']);
    const lockSql = mockState.executedSql.find((text) => text.includes('SELECT v.s3_key'))!;
    expect(lockSql).toMatch(/software_catalog WHERE org_id/i);
    expect(lockSql).toMatch(/FOR UPDATE/i);
  });

  it('keeps locator rows and records the object step when storage deletion fails', async () => {
    mockState.softwareKeyRows = [{ storageKey: 'software/org/a.msi' }];
    deleteSoftwareObjectsMock.mockRejectedValueOnce(new Error('synthetic bucket outage'));

    await expect(cascadeDeleteOrg(ORG, BY)).rejects.toThrow(/software package object\/catalog delete/i);
    const softwareDeletes = mockState.executedSql.filter((text) => /DELETE FROM software_versions/i.test(text));
    expect(softwareDeletes).toHaveLength(0);
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tenant.erasure.failed',
      details: expect.objectContaining({ failedTable: 'software_version_objects' }),
    }));
  });
});

describe('accounting_entity_mappings payment arm (QuickBooks Phase D2 outbox)', () => {
  const paymentArm = (): string => {
    const entry = __testOnly.ASSOCIATED_SYSTEM_SCOPED_TABLES
      .find((e) => e.table === 'accounting_entity_mappings');
    expect(entry).toBeDefined();
    return new PgDialect().sqlToQuery(entry!.clearSql('11111111-2222-3333-4444-555555555555')).sql;
  };

  it('never deletes a payment mapping that still owes QuickBooks a DELETE', () => {
    // Phase D2 turned the `payment` mapping row into an OUTBOX: `pending_op =
    // 'delete'` with a `remote_entity_id` means Breeze created a Payment in
    // QuickBooks and still owes its removal. Deleting the row here discards
    // that owed delete silently and strands real money in someone's books.
    // The row holds no org-scoped personal data — a remote id, a token and a
    // status — and the delete worker removes it itself once QuickBooks
    // confirms, so retaining it is safe for erasure.
    expect(paymentArm()).toMatch(/pending_op is distinct from 'delete'/i);
  });

  it('still deletes org, invoice and settled payment mappings', () => {
    const arm = paymentArm();
    expect(arm).toContain("breeze_entity_type = 'org'");
    expect(arm).toContain("breeze_entity_type = 'invoice'");
    expect(arm).toContain("breeze_entity_type = 'payment'");
  });
});

describe('m365 tenant sync cascade registration', () => {
  const M365_SYNC_TABLES = [
    'm365_ca_policies',
    'm365_intune_devices',
    'm365_license_skus',
    'm365_posture_rollups',
    'm365_secure_score_snapshots',
    'm365_sync_state',
    'm365_users',
  ] as const;

  it('registers every m365 tenant-sync table for org erasure', () => {
    const order = getOrgCascadeDeleteOrder();
    for (const table of M365_SYNC_TABLES) {
      expect(order, `${table} missing from CORE_ORG_CASCADE_DELETE_ORDER`).toContain(table);
    }
  });

  it('keeps the org-scoped prefix alphabetised by localeCompare', () => {
    // Mirrors tenantCascade.integration.test.ts:45-53, which needs a live DB.
    // Duplicated here so a misplaced insert fails in the Test API job too.
    const order = [...getOrgCascadeDeleteOrder()];
    expect(order.at(-1)).toBe('organizations');
    const prefix = order.slice(0, -1);
    expect(prefix).toEqual([...prefix].sort((a, b) => a.localeCompare(b)));
  });
});

describe('portal directory deprovisioning cascade registration (W8 #11385, plan D12)', () => {
  it('CORE_ORG_CASCADE_DELETE_ORDER lists portal_directory_actions, then portal_directory_runs, before portal_user_identities', () => {
    // Children before parents: actions carry composite FKs to runs, identities
    // and portal_users; runs and identities are both parents of actions.
    const order = [...getOrgCascadeDeleteOrder()];
    const actions = order.indexOf('portal_directory_actions');
    const runs = order.indexOf('portal_directory_runs');
    const identities = order.indexOf('portal_user_identities');
    const accounts = order.indexOf('portal_users');
    expect(actions, 'portal_directory_actions missing').toBeGreaterThanOrEqual(0);
    expect(runs, 'portal_directory_runs missing').toBeGreaterThanOrEqual(0);
    expect(actions).toBeLessThan(runs);
    expect(runs).toBeLessThan(identities);
    expect(identities).toBeLessThan(accounts);
  });
});

describe('cascadeDeleteOrg — artifact blob pre-clear (execution-plane W01, spec §8)', () => {
  const ORG = '00000000-0000-0000-0000-000000000021';
  const BY = '00000000-0000-0000-0000-000000000022';

  /** Ordered trace of blob deletes and row deletes, in the order they fire. */
  let callTrace: string[] = [];

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.attachmentKeyRows = [];
    mockState.softwareKeyRows = [];
    mockState.artifactKeyRows = [];
    mockState.artifactKeyError = null;
    callTrace = [];
    vi.mocked(db.execute).mockReset();
    deleteObjectKeysMock.mockReset();
    deleteObjectKeysMock.mockResolvedValue(undefined);
    deleteSoftwareObjectsMock.mockReset();
    deleteSoftwareObjectsMock.mockResolvedValue(undefined);
    artifactBlobDeleteMock.mockReset();
    artifactBlobDeleteMock.mockImplementation(async () => {
      callTrace.push('blob:delete');
    });
    createAuditLogMock.mockClear();

    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (text.includes('pg_constraint') || text.includes('contype')) {
        return Promise.resolve(mockState.fkEdges);
      }
      if (text.includes('AS storage_key')) return Promise.resolve(mockState.attachmentKeyRows);
      if (text.includes('SELECT blob_key')) {
        if (mockState.artifactKeyError) return Promise.reject(mockState.artifactKeyError);
        return Promise.resolve(mockState.artifactKeyRows);
      }
      if (/^\s*delete/i.test(text)) callTrace.push(`delete:${text.slice(0, 40)}`);
      return Promise.resolve({ rowCount: 0 });
    }) as any);
  });

  function queueArtifactKeys(keys: string[]) {
    mockState.artifactKeyRows = keys.map((blob_key) => ({ blob_key }));
  }

  function failNextBlobDelete(err: Error) {
    artifactBlobDeleteMock.mockImplementation(async () => {
      callTrace.push('blob:delete');
      throw err;
    });
  }

  function failArtifactKeyQuery(err: unknown) {
    mockState.artifactKeyError = err;
  }

  it('deletes every ai_run_artifacts blob BEFORE any row is deleted', async () => {
    queueArtifactKeys(['us/2026/10/k1', 'eu/2026/10/k2']);
    await cascadeDeleteOrg(ORG, BY);
    // The ordered call trace must show both blob deletes ahead of the first
    // row delete of ANY table — the row is the only index to the key.
    const firstRowDelete = callTrace.findIndex((c) => c.startsWith('delete:'));
    const lastBlobDelete = callTrace
      .map((c, i) => (c === 'blob:delete' ? i : -1))
      .filter((i) => i >= 0)
      .pop();
    expect(lastBlobDelete).toBeGreaterThanOrEqual(0);
    expect(firstRowDelete).toBeGreaterThanOrEqual(0);
    expect(lastBlobDelete!).toBeLessThan(firstRowDelete);
    expect(artifactBlobDeleteMock).toHaveBeenCalledTimes(2);
  });

  it('aborts the erasure with a rerunnable message when a blob delete fails, deleting no rows', async () => {
    queueArtifactKeys(['us/2026/10/k1']);
    failNextBlobDelete(new Error('bucket down'));
    await expect(cascadeDeleteOrg(ORG, BY)).rejects.toThrow(
      /artifact blob pre-clear failed[\s\S]*rerunnable/,
    );
    expect(callTrace.some((c) => c.startsWith('delete:'))).toBe(false);
  });

  it('tolerates the table not existing yet (a DB behind this migration)', async () => {
    failArtifactKeyQuery(
      Object.assign(new Error('relation "ai_run_artifacts" does not exist'), { code: '42P01' }),
    );
    await expect(cascadeDeleteOrg(ORG, BY)).resolves.toBeDefined();
  });
});

describe('cascadeDeleteOrg — helper screenshot files (#8117)', () => {
  const ORG = '00000000-0000-0000-0000-000000000001';
  const BY = '00000000-0000-0000-0000-000000000002';

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.artifactKeyError = null;
    removeScreenshotFilesMock.mockReset();
    removeScreenshotFilesMock.mockResolvedValue({ removed: 0, missing: 0, failed: 0 });
    vi.mocked(withSystemDbAccessContext).mockImplementation(defaultSystemContextImpl);
    vi.mocked(db.execute).mockImplementation(defaultExecuteImpl);
  });

  function stubScreenshotDelete(events: string[], keys: string[]) {
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (/DELETE FROM "?ai_screenshots"?/.test(text)) {
        mockState.executedSql.push(text);
        events.push('delete');
        return Promise.resolve(Object.assign(keys.map((k) => ({ storage_key: k })), { count: keys.length }));
      }
      return defaultExecuteImpl(q as never);
    }) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>) => {
      const result = await fn();
      events.push('commit');
      return result;
    }) as any);
  }

  it('returns the storage keys from the row DELETE and removes the files only after that step commits', async () => {
    const events: string[] = [];
    stubScreenshotDelete(events, ['screenshots/a/b/c.jpg', 'screenshots/a/b/d.jpg']);
    removeScreenshotFilesMock.mockImplementation(async () => {
      events.push('unlink');
      return { removed: 2, missing: 0, failed: 0 };
    });

    const stats = await cascadeDeleteOrg(ORG, BY);

    const deleteSql = mockState.executedSql.find((t) => /DELETE FROM "?ai_screenshots"?/.test(t));
    expect(deleteSql).toMatch(/RETURNING storage_key/);
    expect(removeScreenshotFilesMock).toHaveBeenCalledTimes(1);
    expect(removeScreenshotFilesMock).toHaveBeenCalledWith(
      ['screenshots/a/b/c.jpg', 'screenshots/a/b/d.jpg'],
      expect.stringContaining(ORG),
    );
    const del = events.indexOf('delete');
    expect(events.slice(del, del + 3)).toEqual(['delete', 'commit', 'unlink']);
    expect(stats.tablesDeleted.ai_screenshots).toBe(2);
  });

  it('does not fail or roll back the erasure when files cannot be removed', async () => {
    stubScreenshotDelete([], ['screenshots/a/b/c.jpg']);
    removeScreenshotFilesMock.mockResolvedValue({ removed: 0, missing: 0, failed: 1 });

    const stats = await cascadeDeleteOrg(ORG, BY);

    expect(removeScreenshotFilesMock).toHaveBeenCalledTimes(1);
    expect(stats.tablesDeleted.ai_screenshots).toBe(1);
    expect(stats.tablesDeleted.organizations).toBeDefined();
  });

  it('skips the file step when the org has no screenshots', async () => {
    stubScreenshotDelete([], []);

    await cascadeDeleteOrg(ORG, BY);

    expect(removeScreenshotFilesMock).not.toHaveBeenCalled();
  });
});

describe('cascadeDeleteOrg — patch compliance report files', () => {
  const ORG = '00000000-0000-0000-0000-000000000001';
  const BY = '00000000-0000-0000-0000-000000000002';
  const REPORT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const REPORT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  beforeEach(() => {
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.legalHoldRows = [];
    mockState.isolationRows = [];
    mockState.artifactKeyError = null;
    removePatchReportFilesMock.mockReset();
    removePatchReportFilesMock.mockResolvedValue({ removed: 0, missing: 0, failed: 0, unresolvable: 0 });
    vi.mocked(withSystemDbAccessContext).mockImplementation(defaultSystemContextImpl);
    vi.mocked(db.execute).mockImplementation(defaultExecuteImpl);
  });

  function stubReportDelete(events: string[], rows: Array<{ id: string; output_path: string | null }>) {
    vi.mocked(db.execute).mockImplementation(((q: unknown) => {
      const text = sqlToText(q);
      if (/^\s*select/i.test(text) && text.includes('device_network_isolations')) {
        return Promise.resolve(mockState.isolationRows);
      }
      if (/DELETE FROM "?patch_compliance_reports"?/.test(text)) {
        mockState.executedSql.push(text);
        events.push('delete');
        return Promise.resolve(Object.assign([...rows], { count: rows.length }));
      }
      return defaultExecuteImpl(q as never);
    }) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>) => {
      const result = await fn();
      events.push('commit');
      return result;
    }) as any);
  }

  it('returns each row\'s output path from the DELETE and removes the files only after that step commits', async () => {
    const events: string[] = [];
    stubReportDelete(events, [
      { id: REPORT_A, output_path: `/data/patch-reports/${REPORT_A}.csv` },
      { id: REPORT_B, output_path: null },
    ]);
    removePatchReportFilesMock.mockImplementation(async () => {
      events.push('unlink');
      return { removed: 1, missing: 0, failed: 0, unresolvable: 0 };
    });

    const stats = await cascadeDeleteOrg(ORG, BY);

    const deleteSql = mockState.executedSql.find((t) => /DELETE FROM "?patch_compliance_reports"?/.test(t));
    expect(deleteSql).toMatch(/RETURNING id, output_path/);
    expect(removePatchReportFilesMock).toHaveBeenCalledTimes(1);
    expect(removePatchReportFilesMock).toHaveBeenCalledWith(
      [{ id: REPORT_A, outputPath: `/data/patch-reports/${REPORT_A}.csv` }],
      expect.stringContaining(ORG),
    );
    const del = events.indexOf('delete');
    expect(events.slice(del, del + 3)).toEqual(['delete', 'commit', 'unlink']);
    expect(stats.tablesDeleted.patch_compliance_reports).toBe(2);
  });

  it('does not fail the erasure when report files cannot be removed', async () => {
    stubReportDelete([], [{ id: REPORT_A, output_path: `/data/patch-reports/${REPORT_A}.csv` }]);
    removePatchReportFilesMock.mockResolvedValue({ removed: 0, missing: 0, failed: 1, unresolvable: 0 });

    const stats = await cascadeDeleteOrg(ORG, BY);

    expect(removePatchReportFilesMock).toHaveBeenCalledTimes(1);
    expect(stats.tablesDeleted.patch_compliance_reports).toBe(1);
    expect(stats.tablesDeleted.organizations).toBeDefined();
  });

  it('skips the file step when no report row has a file', async () => {
    stubReportDelete([], [{ id: REPORT_A, output_path: null }]);

    await cascadeDeleteOrg(ORG, BY);

    expect(removePatchReportFilesMock).not.toHaveBeenCalled();
  });
});


describe('cascade network isolation deletion races', () => {
  const orgId = '00000000-0000-0000-0000-000000000001';
  const actorId = '00000000-0000-0000-0000-000000000002';
  const protectedTables = ['device_network_isolations', 'devices', 'organizations'];
  beforeEach(() => {
    vi.mocked(withDbTransaction).mockClear();
    mockState.executeResponses = [];
    mockState.executedSql = [];
    mockState.fkEdges = [];
    mockState.isolationRows = [];
    mockState.legalHoldRows = [];
    mockState.artifactKeyRows = [];
    mockState.artifactKeyError = null;
    mockState.attachmentKeyRows = [];
    mockState.softwareKeyRows = [];
    vi.mocked(db.execute).mockImplementation(defaultExecuteImpl);
    vi.mocked(withSystemDbAccessContext).mockImplementation(defaultSystemContextImpl);
  });
  afterEach(() => {
    mockState.isolationRows = [];
    vi.mocked(db.execute).mockImplementation(defaultExecuteImpl);
    vi.mocked(withSystemDbAccessContext).mockImplementation(defaultSystemContextImpl);
  });

  it.each(protectedTables)('refuses %s deletion if isolation appears while its device lock waits', async table => {
    let protectedStep = -1;
    const deletes: string[] = [];
    vi.mocked(db.execute).mockImplementation(((query: unknown) => {
      const sql = new PgDialect().sqlToQuery(query as never).sql;
      if (/SELECT id FROM devices.*FOR NO KEY UPDATE$/is.test(sql)) protectedStep++;
      if (/SELECT id FROM devices.*FOR NO KEY UPDATE/is.test(sql)
        && protectedTables[protectedStep] === table) {
        mockState.isolationRows = [{ isolationId: '22222222-2222-4222-8222-222222222222', deviceId: '33333333-3333-4333-8333-333333333333' }];
      }
      if (/^\s*DELETE/i.test(sql)) deletes.push(sql);
      return defaultExecuteImpl(query as never);
    }) as typeof defaultExecuteImpl);
    const error = await cascadeDeleteOrg(orgId, actorId).then(() => null, err => err);
    expect(error).toMatchObject({ code: 'isolation_unresolved', message: 'Release network isolation first' });
    expect(deletes.some(sql => new RegExp(`DELETE FROM ["]?${table}["]? WHERE`, 'i').test(sql))).toBe(false);
  });

  it('locks devices, then the org without waiting, re-scans devices without waiting, then reads episodes', async () => {
    const statements: Array<{ sql: string; context: number }> = [];
    let context = 0;
    let sequence = 0;
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (work: () => Promise<unknown>) => {
      const previous = context;
      context = ++sequence;
      try { return await work(); } finally { context = previous; }
    }) as typeof defaultSystemContextImpl);
    vi.mocked(db.execute).mockImplementation(((query: unknown) => {
      statements.push({ sql: new PgDialect().sqlToQuery(query as never).sql, context });
      return defaultExecuteImpl(query as never);
    }) as typeof defaultExecuteImpl);
    await cascadeDeleteOrg(orgId, actorId);
    for (const table of protectedTables) {
      const deletion = statements.findIndex(({ sql }) => new RegExp(`DELETE FROM ["]?${table}["]? WHERE`, 'i').test(sql));
      expect(deletion).toBeGreaterThan(2);
      const previous = statements.slice(deletion - 4, deletion + 1);
      expect(previous[0]!.sql).toMatch(/SELECT id FROM devices.*ORDER BY id FOR NO KEY UPDATE$/is);
      expect(previous[1]!.sql).toMatch(/SELECT id FROM organizations.*FOR UPDATE NOWAIT/is);
      expect(previous[2]!.sql).toMatch(/SELECT id FROM devices.*ORDER BY id FOR NO KEY UPDATE NOWAIT/is);
      expect(previous[3]!.sql).toMatch(/SELECT.*FROM device_network_isolations/is);
      expect(new Set(previous.map(row => row.context)).size).toBe(1);
      expect(previous[0]!.context).toBeGreaterThan(0);
    }
  });

  it.each(['FROM organizations', 'FOR NO KEY UPDATE NOWAIT'])('retries %s contention from a rolled-back savepoint', async conflict => {
    let failed = false;
    const statements: string[] = [];
    vi.mocked(db.execute).mockImplementation((async (query: unknown) => {
      const text = new PgDialect().sqlToQuery(query as never).sql;
      statements.push(text);
      if (!failed && text.includes(conflict)) {
        failed = true;
        throw new Error('query failed', { cause: Object.assign(new Error('lock busy'), { code: '55P03' }) });
      }
      return defaultExecuteImpl(query as never);
    }) as typeof defaultExecuteImpl);
    await assertIsolationErasureSafe(orgId);
    expect(failed).toBe(true);
    expect(withDbTransaction).toHaveBeenCalledTimes(2);
    expect(statements.filter(sql => /FOR NO KEY UPDATE$/.test(sql))).toHaveLength(2);
    expect(statements.at(-1)).toContain('FROM device_network_isolations');
  });

  it('bounds lock retries and never reads episodes after repeated contention', async () => {
    const busy = Object.assign(new Error('lock busy'), { code: '55P03' });
    vi.mocked(db.execute).mockImplementation((async (query: unknown) => {
      const text = new PgDialect().sqlToQuery(query as never).sql;
      if (text.includes('FROM organizations')) throw busy;
      return defaultExecuteImpl(query as never);
    }) as typeof defaultExecuteImpl);
    await expect(assertIsolationErasureSafe(orgId)).rejects.toBe(busy);
    expect(withDbTransaction).toHaveBeenCalledTimes(3);
  });

});

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), selectDistinct: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));

import { db } from '../db';
import { registerSLABackupTools } from './aiToolsSLABackup';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

const mockDb = db as unknown as Record<'select' | 'selectDistinct' | 'insert' | 'update', ReturnType<typeof vi.fn>>;
const DEV = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_DEV = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function handlerFor(name: string): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerSLABackupTools(reg);
  return reg.get(name)!.handler;
}
function makeAuth(): AuthContext {
  return {
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: { mfa: true } as any, partnerId: null, orgId: 'org-1', scope: 'organization',
    accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true,
    allowedSiteIds: undefined, canAccessSite: () => true,
  } as unknown as AuthContext;
}
function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'groupBy', 'offset']) p[m] = () => p;
  return p;
}

/** Route selects by projected columns so the fixture distinguishes each query. */
function mockReport(opts: { configs: unknown[]; breachedIds?: string[]; avg?: { avgRpo: number | null; avgRto: number | null } }) {
  mockDb.select.mockImplementation((cols?: unknown) => {
    const keys = cols && typeof cols === 'object' ? Object.keys(cols) : [];
    if (keys.includes('targetDevices')) return chain(opts.configs);
    if (keys.includes('avgRpo')) return chain([opts.avg ?? { avgRpo: 15, avgRto: 45 }]);
    return chain([{ count: 0 }]);
  });
  mockDb.selectDistinct.mockImplementation(() => chain((opts.breachedIds ?? []).map((id) => ({ slaConfigId: id }))));
}

describe('get_sla_compliance_report — unmeasured is null, not 100 (#12095, #12335)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('zero configs: null percentage and null averages', async () => {
    mockReport({ configs: [] });
    const parsed = JSON.parse(await handlerFor('get_sla_compliance_report')({}, makeAuth()));
    expect(parsed.compliancePercent).toBeNull();
    expect(parsed.avgEstimatedRpoMinutes).toBeNull();
    expect(parsed.avgEstimatedRtoMinutes).toBeNull();
    expect(parsed.activeConfigs).toBe(0);
  });

  it('only an empty-scope config: not compliant, surfaced as unscoped', async () => {
    mockReport({ configs: [{ id: 'e', targetDevices: [], targetGroups: [] }] });
    const parsed = JSON.parse(await handlerFor('get_sla_compliance_report')({}, makeAuth()));
    expect(parsed).toMatchObject({ activeConfigs: 1, measuredConfigs: 0, unscopedConfigs: 1, compliantConfigs: 0, compliancePercent: null });
  });

  it('a targeted config that was never evaluated is not measured, not 100', async () => {
    mockReport({ configs: [{ id: 'fresh', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: null }] });
    const parsed = JSON.parse(await handlerFor('get_sla_compliance_report')({}, makeAuth()));
    expect(parsed).toMatchObject({ activeConfigs: 1, measuredConfigs: 0, unevaluatedConfigs: 1, compliantConfigs: 0, compliancePercent: null, avgEstimatedRpoMinutes: null });
  });

  it('mixed targeted configs keep a real percentage', async () => {
    mockReport({
      configs: [{ id: 'ok', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: new Date('2026-12-08T00:00:00Z') }, { id: 'bad', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: new Date('2026-12-08T00:00:00Z') }],
      breachedIds: ['bad'],
    });
    const parsed = JSON.parse(await handlerFor('get_sla_compliance_report')({}, makeAuth()));
    expect(parsed).toMatchObject({ measuredConfigs: 2, compliantConfigs: 1, compliancePercent: 50, avgEstimatedRpoMinutes: 15 });
  });
});

describe('query_backup_sla — empty-scope config is unmeasured', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reports unmeasured for no targets and compliant for a targeted config with no breach', async () => {
    const base = { orgId: 'org-1', isActive: true, createdAt: new Date('2026-01-01T00:00:00Z') };
    mockDb.select.mockImplementation((cols?: unknown) =>
      cols === undefined
        ? chain([
            { ...base, id: 'empty', name: 'E', targetDevices: [], targetGroups: [] },
            { ...base, id: 'full', name: 'F', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: new Date('2026-12-08T00:00:00Z') },
          ])
        : chain([]));
    const parsed = JSON.parse(await handlerFor('query_backup_sla')({}, makeAuth()));
    const byId = Object.fromEntries(parsed.configs.map((c: any) => [c.id, c.complianceStatus]));
    expect(byId).toEqual({ empty: 'unmeasured', full: 'compliant' });
  });
});

describe('configure_backup_sla — refuses an empty scope', () => {
  beforeEach(() => vi.clearAllMocks());

  it('create with no targets is refused and nothing is inserted', async () => {
    const parsed = JSON.parse(await handlerFor('configure_backup_sla')(
      { action: 'create', name: 'X', rpoTargetMinutes: 60, rtoTargetMinutes: 120 }, makeAuth()));
    expect(parsed.error).toMatch(/at least one device or device group/i);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('update that clears the only target is refused and nothing is updated', async () => {
    mockDb.select.mockImplementation(() => chain([{ id: 'c1', targetDevices: [DEV], targetGroups: [] }]));
    const parsed = JSON.parse(await handlerFor('configure_backup_sla')(
      { action: 'update', configId: 'c1', targetDevices: [] }, makeAuth()));
    expect(parsed.error).toMatch(/at least one device or device group/i);
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe('configure_backup_sla — a scope edit clears last_evaluated_at (#13573)', () => {
  beforeEach(() => vi.clearAllMocks());

  function captureUpdate() {
    const set = vi.fn((_values: Record<string, unknown>) => ({ where: () => ({ returning: () => Promise.resolve([{ id: 'c1' }]) }) }));
    mockDb.update.mockImplementation(() => ({ set }));
    mockDb.select.mockImplementation(() => chain([{ id: 'c1', orgId: 'org-1', targetDevices: [DEV], targetGroups: [] }]));
    return set;
  }

  it('new targets: the config reads as not measured until the worker re-checks it', async () => {
    const set = captureUpdate();
    const parsed = JSON.parse(await handlerFor('configure_backup_sla')(
      { action: 'update', configId: 'c1', targetDevices: [DEV, OTHER_DEV] }, makeAuth()));
    expect(parsed.success).toBe(true);
    expect(set.mock.calls[0]![0]).toHaveProperty('lastEvaluatedAt', null);
  });

  it('resending the same targets keeps the evaluation', async () => {
    const set = captureUpdate();
    const parsed = JSON.parse(await handlerFor('configure_backup_sla')(
      { action: 'update', configId: 'c1', targetDevices: [DEV], targetGroups: [] }, makeAuth()));
    expect(parsed.success).toBe(true);
    expect(set.mock.calls[0]![0]).not.toHaveProperty('lastEvaluatedAt');
  });

  it('a rename keeps the evaluation', async () => {
    const set = captureUpdate();
    const parsed = JSON.parse(await handlerFor('configure_backup_sla')(
      { action: 'update', configId: 'c1', name: 'Renamed' }, makeAuth()));
    expect(parsed.success).toBe(true);
    expect(set.mock.calls[0]![0]).not.toHaveProperty('lastEvaluatedAt');
  });
});

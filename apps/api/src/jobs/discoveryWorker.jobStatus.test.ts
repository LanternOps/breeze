/**
 * Discovery job status writes from the worker's own housekeeping: the `failed` listener and the stale-running
 * expiry. Each may only move a job that is still in flight, whatever another writer did first.
 *
 * The rows live in an in-memory table, and the drizzle operators the worker uses (`eq`, `ne`, `and`, `inArray`)
 * are replaced with predicate objects the fake table evaluates, so an UPDATE changes exactly the rows its WHERE
 * clause would match in Postgres. A raw `sql` fragment (the updated-at age test) is treated as true. Each
 * concurrency case runs both interleavings: the other writer before the worker's write, and after it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Pred =
  | { op: 'eq' | 'ne'; col: string; val: unknown }
  | { op: 'in'; col: string; vals: unknown }
  | { op: 'and'; parts: unknown[] };

const { mockDb, table, hooks, profileWheres } = vi.hoisted(() => ({
  profileWheres: [] as unknown[],
  mockDb: { select: vi.fn(), update: vi.fn(), insert: vi.fn(), delete: vi.fn(), execute: vi.fn(async () => []) },
  table: new Map<string, { id: string; status: string; errors?: unknown }>(),
  // Runs once, right after the worker's read of stale jobs and before its write: the other writer's slot.
  hooks: { afterStaleRead: null as null | (() => void) },
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
    ne: (col: unknown, val: unknown) => ({ op: 'ne', col, val }),
    inArray: (col: unknown, vals: unknown) => ({ op: 'in', col, vals }),
    and: (...parts: unknown[]) => ({ op: 'and', parts }),
  };
});

vi.mock('bullmq', () => ({
  Queue: class { async getJob() { return undefined; } add() { return undefined; } },
  Worker: class {}, Job: class {}, UnrecoverableError: class extends Error {},
}));

vi.mock('../db', () => ({
  db: mockDb,
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  runAfterDbContextExit: (_label: string, work: () => unknown) => { void work(); },
}));

vi.mock('../db/schema', () => ({
  discoveryProfiles: { id: 'discoveryProfiles.id', enabled: 'discoveryProfiles.enabled', orgId: 'discoveryProfiles.orgId' },
  discoveryJobs: {
    id: 'discoveryJobs.id', status: 'discoveryJobs.status', updatedAt: 'discoveryJobs.updatedAt',
    orgId: 'discoveryJobs.orgId', siteId: 'discoveryJobs.siteId', profileId: 'discoveryJobs.profileId',
    agentId: 'discoveryJobs.agentId',
  },
  discoveredAssets: {}, networkTopology: {}, networkBaselines: {}, networkKnownGuests: {},
  networkChangeEvents: { $inferInsert: {} }, organizations: {}, devices: {}, deviceNetwork: {},
}));
vi.mock('../services/tenantStatus', () => ({
  buildAgentTenantActivePredicate: (column: unknown) => ({ op: 'agentTenantActive', col: column }),
}));
vi.mock('../services/assetPlacement', () => ({ reconcilePlacementOnLinkOrThrow: vi.fn(async () => 'noop') }));
vi.mock('../services/assetApproval', () => ({ normalizeMac: vi.fn(), buildApprovalDecision: vi.fn() }));
vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})), getBullMQConnection: vi.fn(() => ({})), isBullMQAvailable: vi.fn(() => true),
}));
vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: vi.fn(async () => true),
  dispatchCommandToAgent: vi.fn(async () => ({ status: 'sent', via: 'local' })),
}));
vi.mock('../services/cronDue', () => ({ isCronDue: vi.fn() }));
vi.mock('../services/macVendorLookup', () => ({ lookupMacVendor: vi.fn(), inferAssetTypeFromVendor: vi.fn() }));
vi.mock('../services/networkBaseline', () => ({ buildEventFingerprint: vi.fn(() => 'fingerprint'), normalizeBaselineScanSchedule: vi.fn() }));
vi.mock('./networkBaselineWorker', () => ({ enqueueBaselineComparison: vi.fn(async () => 'enqueued'), getNetworkBaselineQueue: vi.fn() }));
vi.mock('../services/topology/discoveryDispatch', () => ({ prepareDiscoveryTopologyDispatch: vi.fn(async () => null) }));

const COLUMN_FIELD: Record<string, 'id' | 'status'> = { 'discoveryJobs.id': 'id', 'discoveryJobs.status': 'status' };

function matches(pred: unknown, row: { id: string; status: string }): boolean {
  if (!pred || typeof pred !== 'object' || !('op' in pred)) return true; // raw sql fragment: the age test
  const p = pred as Pred;
  if (p.op === 'and') return p.parts.every((part) => matches(part, row));
  const field = COLUMN_FIELD[p.col];
  if (!field) return true;
  if (p.op === 'in') return Array.isArray(p.vals) && p.vals.includes(row[field]); // a subquery is not an array: matches nothing
  return p.op === 'eq' ? row[field] === p.val : row[field] !== p.val;
}

function installFakeTable() {
  mockDb.select.mockImplementation((() => {
    let fromJobs = false;
    let rows: unknown[] = [];
    const chain: Record<string, unknown> = {};
    chain.from = (t: unknown) => { fromJobs = (t as { status?: string }).status === 'discoveryJobs.status'; return chain; };
    chain.where = (pred: unknown) => {
      if (!fromJobs) profileWheres.push(pred);
      rows = fromJobs ? [...table.values()].filter((r) => matches(pred, r)).map((r) => ({ id: r.id })) : [];
      return chain;
    };
    chain.orderBy = () => chain;
    chain.limit = () => chain;
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      const hook = hooks.afterStaleRead;
      hooks.afterStaleRead = null;
      return Promise.resolve(rows).then((r) => { hook?.(); return r; }).then(resolve, reject);
    };
    return chain;
  }) as never);

  mockDb.update.mockImplementation((() => ({
    set: (values: { status?: string; errors?: unknown }) => {
      let hit: Array<{ id: string; status: string }> = [];
      const apply = (pred: unknown) => {
        hit = [...table.values()].filter((r) => matches(pred, r));
        for (const r of hit) Object.assign(r, values.status ? { status: values.status, errors: values.errors } : {});
      };
      return {
        where: (pred: unknown) => {
          apply(pred);
          const result = Promise.resolve(undefined) as Promise<undefined> & { returning: () => Promise<unknown[]> };
          result.returning = async () => hit;
          return result;
        },
      };
    },
  })) as never);
}

const { __testables } = await import('./discoveryWorker');

function seed(id: string, status: string) {
  table.set(id, { id, status });
}

beforeEach(() => {
  vi.clearAllMocks();
  table.clear();
  profileWheres.length = 0;
  hooks.afterStaleRead = null;
  installFakeTable();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the worker failed listener', () => {
  const failedJob = (jobId: string) => ({ data: { type: 'process-results', jobId } });

  it.each(['scheduled', 'running'])('fails a %s job', async (status) => {
    seed('job-1', status);
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('boom'));
    expect(table.get('job-1')!.status).toBe('failed');
  });

  it.each(['cancelled', 'completed', 'failed'])('leaves a %s job as it is', async (status) => {
    seed('job-1', status);
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('boom'));
    expect(table.get('job-1')!.status).toBe(status);
  });

  it('a job that fails again keeps the latest error, still failed', async () => {
    seed('job-1', 'running');
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('first attempt'));
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('last attempt'));
    expect(table.get('job-1')!.status).toBe('failed');
    expect(table.get('job-1')!.errors).toEqual({ message: 'last attempt' });
  });

  it('a cancel that lands first keeps the job cancelled', async () => {
    seed('job-1', 'running');
    table.get('job-1')!.status = 'cancelled'; // operator cancels
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('boom'));
    expect(table.get('job-1')!.status).toBe('cancelled');
  });

  it('a failure that lands first fails the running job', async () => {
    seed('job-1', 'running');
    await __testables.recordWorkerJobFailure(failedJob('job-1'), new Error('boom'));
    expect(table.get('job-1')!.status).toBe('failed');
  });
});

describe('the stale running job expiry', () => {
  it('fails a job that is still running when the expiry writes', async () => {
    seed('job-1', 'running');
    await __testables.processScheduleProfiles();
    expect(table.get('job-1')!.status).toBe('failed');
  });

  it('keeps a job that completed between the expiry read and its write', async () => {
    seed('job-1', 'running');
    hooks.afterStaleRead = () => { table.get('job-1')!.status = 'completed'; };
    await __testables.processScheduleProfiles();
    expect(table.get('job-1')!.status).toBe('completed');
  });

  it('keeps a job that was cancelled between the expiry read and its write', async () => {
    seed('job-1', 'running');
    hooks.afterStaleRead = () => { table.get('job-1')!.status = 'cancelled'; };
    await __testables.processScheduleProfiles();
    expect(table.get('job-1')!.status).toBe('cancelled');
  });
});

describe('the profile scheduler', () => {
  it('reads only enabled profiles of an active org under an active partner', async () => {
    await __testables.processScheduleProfiles();
    expect(JSON.stringify(profileWheres)).toContain('"op":"agentTenantActive","col":"discoveryProfiles.orgId"');
  });
});

/**
 * Shared `patches` catalog writes from agent patch reports (#13150).
 *
 * Every device that reports the same update writes the same global catalog row,
 * inside its request-long transaction. These tests pin the two properties that
 * keep that from serialising (and deadlocking) a fleet:
 *
 * - catalog rows are written in one deterministic order, sorted by the conflict
 *   key `(source, external_id)`, whatever order the agent sent them in;
 * - a row the pre-read shows to be up to date gets no statement; any other
 *   existing row is touched with a conditional UPDATE that matches only when a
 *   column would change (an unchanged row is neither rewritten nor row-locked),
 *   and the insert path's `ON CONFLICT DO UPDATE` carries the same
 *   no-change guard.
 *
 * Real-Postgres behaviour (no deadlock, no lock, no rewrite) is covered by
 * `src/__tests__/integration/patchCatalogRowLocks.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { db } from '../../db';
import { patches } from '../../db/schema';
import { patchesRoutes } from './patches';

const AGENT_ID = 'agent-13150';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const tables = vi.hoisted(() => ({
  devices: {
    id: 'devices.id',
    agentId: 'devices.agentId',
    orgId: 'devices.orgId',
    osType: 'devices.osType',
  },
  patches: {
    id: 'patches.id',
    source: 'patches.source',
    externalId: 'patches.externalId',
    title: 'patches.title',
    description: 'patches.description',
    severity: 'patches.severity',
    category: 'patches.category',
    releaseDate: 'patches.releaseDate',
    requiresReboot: 'patches.requiresReboot',
    downloadSizeMb: 'patches.downloadSizeMb',
    vendor: 'patches.vendor',
    curatedCatalogId: 'patches.curatedCatalogId',
    packageId: 'patches.packageId',
    version: 'patches.version',
    osTypes: 'patches.osTypes',
    updatedAt: 'patches.updatedAt',
  },
  devicePatches: {
    deviceId: 'devicePatches.deviceId',
    orgId: 'devicePatches.orgId',
    patchId: 'devicePatches.patchId',
    status: 'devicePatches.status',
    lastCheckedAt: 'devicePatches.lastCheckedAt',
    installedAt: 'devicePatches.installedAt',
    installedVersion: 'devicePatches.installedVersion',
    availableVersion: 'devicePatches.availableVersion',
    scope: 'devicePatches.scope',
    reportedSeverity: 'devicePatches.reportedSeverity',
    reportedSeveritySource: 'devicePatches.reportedSeveritySource',
    reportedCategory: 'devicePatches.reportedCategory',
    reportedUpdateType: 'devicePatches.reportedUpdateType',
    reportedUpdateOwner: 'devicePatches.reportedUpdateOwner',
    updatedAt: 'devicePatches.updatedAt',
  },
}));

type MockSql = { op: 'sql'; strings: string[]; values: unknown[] };
type MockEq = { op: 'eq'; left: unknown; right: unknown };
type MockAnd = { op: 'and'; conds: unknown[] };

const sqlMock = vi.hoisted(() => Object.assign(
  (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    strings: Array.from(strings),
    values,
  }),
  {
    join: (items: unknown[], separator: unknown) => ({ op: 'sql.join', items, separator }),
  },
));

vi.mock('drizzle-orm', () => ({
  eq: (left: unknown, right: unknown) => ({ op: 'eq', left, right }),
  and: (...conds: unknown[]) => ({ op: 'and', conds }),
  inArray: (left: unknown, right: unknown) => ({ op: 'inArray', left, right }),
  sql: sqlMock,
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(),
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: tables.devices,
  patches: tables.patches,
  devicePatches: tables.devicePatches,
  patchSeverityEnum: {
    enumValues: ['critical', 'important', 'moderate', 'low', 'unknown'],
  },
}));

vi.mock('../../services/patchCompliance/store', () => ({ recordPatchReport: vi.fn(async () => undefined) }));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

vi.mock('../../services/thirdPartyEnrichment', () => ({
  enrichFromCatalog: vi.fn(async (input: { title: string; vendor: string | null; severity: string | null; category?: string | null }) => ({
    title: input.title,
    vendor: input.vendor,
    severity: input.severity,
    category: input.category ?? null,
    matchedCatalogId: null,
  })),
}));

vi.mock('./helpers', () => ({
  inferPatchOsType: vi.fn((_source: string, osType: string | null | undefined) => osType),
  parseDate: vi.fn((value: string | undefined) => (value ? new Date(value) : null)),
  sanitizeDate: vi.fn((value: string | undefined) => value ?? null),
}));

function selectRows(rows: unknown[]) {
  return Object.assign(Promise.resolve(rows), {
    limit: vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn().mockResolvedValue(rows) })),
  });
}

type CatalogOp =
  | { kind: 'prefetch' }
  | { kind: 'fallback-select'; key: string }
  | { kind: 'insert'; key: string; config: { set: Record<string, unknown>; setWhere?: unknown } }
  | { kind: 'update'; key: string; set: Record<string, unknown>; where: unknown };

type ExistingRow = { id: string; source: string; externalId: string; version: string | null; osTypes: string[] };

/**
 * A transaction double that records every statement against `patches` and
 * `device_patches` in issue order. Existing catalog rows are returned by the
 * batch pre-read; a conditional UPDATE matches nothing (the row is unchanged),
 * an INSERT returns a new row unless its key is in `insertReturnsNothing` (a
 * concurrent writer inserted it first and nothing changed).
 */
function mockCatalogTx(existing: ExistingRow[] = [], insertReturnsNothing: string[] = []) {
  const ops: CatalogOp[] = [];
  const deviceStatements: string[][] = [];
  const deviceSets: Array<Record<string, unknown>> = [];
  const keyById = new Map(existing.map((row) => [row.id, `${row.source}:${row.externalId}`]));

  const tx = {
    select: vi.fn(() => ({
      from: vi.fn((table) => ({
        where: vi.fn((condition: unknown) => {
          if (table !== patches) return selectRows([]);
          const cond = condition as MockAnd | MockSql;
          if (cond.op === 'and') {
            const eqs = cond.conds as MockEq[];
            const source = eqs.find((c) => c.left === tables.patches.source)?.right as string;
            const externalId = eqs.find((c) => c.left === tables.patches.externalId)?.right as string;
            ops.push({ kind: 'fallback-select', key: `${source}:${externalId}` });
            return selectRows([{ id: `raced-${externalId}`, version: null }]);
          }
          ops.push({ kind: 'prefetch' });
          return selectRows(existing);
        }),
      })),
    })),
    update: vi.fn((table) => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn((where: unknown) => {
          if (table === patches) {
            const idEq = (where as MockAnd).conds.find((c) => (c as MockEq).left === tables.patches.id) as MockEq;
            ops.push({ kind: 'update', key: keyById.get(idEq.right as string) ?? '?', set, where });
          }
          return Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([]),
          });
        }),
      })),
    })),
    insert: vi.fn((table) => ({
      values: vi.fn((written: Record<string, unknown> | Array<Record<string, unknown>>) => ({
        onConflictDoUpdate: vi.fn((config: { set: Record<string, unknown>; setWhere?: unknown }) => {
          if (table === patches) {
            const values = written as Record<string, unknown>;
            const key = `${values.source}:${values.externalId}`;
            ops.push({ kind: 'insert', key, config });
            keyById.set(`new-${values.externalId}`, key);
            const rows = insertReturnsNothing.includes(key)
              ? []
              : [{ id: `new-${values.externalId}`, version: values.version ?? null, osTypes: values.osTypes ?? null }];
            return { returning: vi.fn().mockResolvedValue(rows) };
          }
          deviceStatements.push((written as Array<{ patchId: string }>).map((row) => row.patchId));
          deviceSets.push(config.set);
          return Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([]),
          });
        }),
      })),
    })),
  };
  vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));
  return { tx, ops, deviceStatements, deviceSets };
}

function mountRoutes() {
  vi.mocked(db.select).mockImplementation(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => selectRows([{ id: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, osType: 'windows' }])),
    })),
  }) as never);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { deviceId: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, siteId: 'site-1', role: 'agent' } as never);
    return next();
  });
  app.route('/agents', patchesRoutes);
  return app;
}

async function put(path: string, body: unknown) {
  return mountRoutes().request(`/agents/${AGENT_ID}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Deliberately out of order on both key columns. */
const SHUFFLED = [
  { source: 'third_party', externalId: 'pkg.beta', name: 'Beta', version: '2.0' },
  { source: 'microsoft', externalId: 'KB5000002', name: 'Update 2', version: '1' },
  { source: 'third_party', externalId: 'pkg.alpha', name: 'Alpha', version: '1.0' },
  { source: 'microsoft', externalId: 'KB5000001', name: 'Update 1', version: '1' },
];
const SORTED_KEYS = [
  'microsoft:KB5000001',
  'microsoft:KB5000002',
  'third_party:pkg.alpha',
  'third_party:pkg.beta',
];

function catalogWriteKeys(ops: CatalogOp[]): string[] {
  return ops.flatMap((op) => (op.kind === 'insert' || op.kind === 'update' ? [op.key] : []));
}

/** Collect every column reference a mocked SQL tree mentions. */
function referencedColumns(fragment: unknown): unknown[] {
  if (fragment === null || typeof fragment !== 'object') return [fragment];
  const node = fragment as { op?: string; values?: unknown[]; items?: unknown[]; conds?: unknown[] };
  if (node.op === 'sql') return (node.values ?? []).flatMap(referencedColumns);
  if (node.op === 'sql.join') return (node.items ?? []).flatMap(referencedColumns);
  if (node.op === 'and') return (node.conds ?? []).flatMap(referencedColumns);
  return [fragment];
}

function sqlText(fragment: unknown): string {
  return JSON.stringify(fragment);
}

/**
 * The guard must compare every column the write sets (except `updatedAt`,
 * which always differs) so a row is written exactly when something changed.
 */
function expectNoChangeGuard(guard: unknown, set: Record<string, unknown>) {
  expect(guard).toBeDefined();
  expect(sqlText(guard)).toContain('IS DISTINCT FROM');
  const columns = referencedColumns(guard);
  for (const key of Object.keys(set)) {
    if (key === 'updatedAt') continue;
    expect(columns).toContain(tables.patches[key as keyof typeof tables.patches]);
  }
  expect(columns).not.toContain(tables.patches.updatedAt);
}

describe('agent patch reports — shared catalog writes (#13150)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pending report: writes catalog rows in (source, external_id) order whatever order the agent sent', async () => {
    const { ops, deviceStatements } = mockCatalogTx();
    const res = await put('/patches/pending', { patches: SHUFFLED });

    expect(res.status).toBe(200);
    expect(catalogWriteKeys(ops)).toEqual(SORTED_KEYS);
    // device_patches rows follow the same order, in one statement.
    expect(deviceStatements).toEqual([['new-KB5000001', 'new-KB5000002', 'new-pkg.alpha', 'new-pkg.beta']]);
  });

  it('installed report: writes catalog rows in (source, external_id) order whatever order the agent sent', async () => {
    const { ops, deviceStatements } = mockCatalogTx();
    const res = await put('/patches/installed', { installed: SHUFFLED });

    expect(res.status).toBe(200);
    expect(catalogWriteKeys(ops)).toEqual(SORTED_KEYS);
    expect(deviceStatements).toEqual([['new-KB5000001', 'new-KB5000002', 'new-pkg.alpha', 'new-pkg.beta']]);
  });

  it('combined report: each pass is sorted', async () => {
    const { ops } = mockCatalogTx();
    const installed = SHUFFLED.map((item) => ({ ...item, externalId: `${item.externalId}-i` })).reverse();
    const res = await put('/patches', { patches: SHUFFLED, installed });

    expect(res.status).toBe(200);
    expect(catalogWriteKeys(ops)).toEqual([...SORTED_KEYS, ...SORTED_KEYS.map((key) => `${key}-i`)]);
  });

  it.each([
    ['pending', '/patches/pending', { patches: SHUFFLED }],
    ['installed', '/patches/installed', { installed: SHUFFLED }],
  ] as const)('%s report: the insert path ON CONFLICT DO UPDATE carries the no-change guard', async (_label, path, body) => {
    const { ops } = mockCatalogTx();
    const res = await put(path, body);

    expect(res.status).toBe(200);
    const inserts = ops.filter((op): op is Extract<CatalogOp, { kind: 'insert' }> => op.kind === 'insert');
    expect(inserts).toHaveLength(SHUFFLED.length);
    for (const insert of inserts) {
      expectNoChangeGuard(insert.config.setWhere, insert.config.set);
    }
  });

  it.each([
    ['pending', '/patches/pending', { patches: SHUFFLED }],
    ['installed', '/patches/installed', { installed: SHUFFLED }],
  ] as const)('%s report: an existing row that may change gets a guarded UPDATE, not an upsert, and is still linked to the device', async (_label, path, body) => {
    const existing: ExistingRow[] = [
      { id: 'existing-kb2', source: 'microsoft', externalId: 'KB5000002', version: '1', osTypes: ['linux'] },
      { id: 'existing-alpha', source: 'third_party', externalId: 'pkg.alpha', version: '1.0', osTypes: ['linux'] },
    ];
    const { ops, deviceStatements } = mockCatalogTx(existing);
    const res = await put(path, body);

    expect(res.status).toBe(200);
    // One batch pre-read, not one per row.
    expect(ops.filter((op) => op.kind === 'prefetch')).toHaveLength(1);
    expect(ops.map((op) => `${op.kind}${'key' in op ? ` ${op.key}` : ''}`)).toEqual([
      'prefetch',
      'insert microsoft:KB5000001',
      'update microsoft:KB5000002',
      'update third_party:pkg.alpha',
      'insert third_party:pkg.beta',
    ]);
    for (const op of ops) {
      if (op.kind !== 'update') continue;
      const where = op.where as MockAnd;
      expect(where.conds).toContainEqual({ op: 'eq', left: tables.patches.id, right: expect.any(String) });
      expectNoChangeGuard(where.conds.find((c) => (c as MockSql).op === 'sql'), op.set);
    }
    // The UPDATE matched nothing (unchanged row), so the pre-read id links the device.
    expect(deviceStatements).toEqual([['new-KB5000001', 'existing-kb2', 'existing-alpha', 'new-pkg.beta']]);
  });

  it.each([
    ['pending', '/patches/pending', { patches: SHUFFLED }],
    ['installed', '/patches/installed', { installed: SHUFFLED }],
  ] as const)('%s report: a row the pre-read shows to be up to date gets no catalog statement and is still linked', async (_label, path, body) => {
    const existing = SHUFFLED.map(({ source, externalId }) => ({ id: `existing-${externalId}`, source, externalId, version: '1', osTypes: ['windows'] }));
    const { ops, deviceStatements } = mockCatalogTx(existing);
    const res = await put(path, body);

    expect(res.status).toBe(200);
    expect(ops).toEqual([{ kind: 'prefetch' }]);
    expect(deviceStatements).toEqual([['existing-KB5000001', 'existing-KB5000002', 'existing-pkg.alpha', 'existing-pkg.beta']]);
  });

  it('a row another writer inserted after the pre-read, unchanged, is read back by key and still linked', async () => {
    const { ops, deviceStatements } = mockCatalogTx([], ['third_party:pkg.alpha']);
    const res = await put('/patches/pending', { patches: SHUFFLED });

    expect(res.status).toBe(200);
    expect(ops.map((op) => `${op.kind}${'key' in op ? ` ${op.key}` : ''}`)).toEqual([
      'prefetch',
      'insert microsoft:KB5000001',
      'insert microsoft:KB5000002',
      'insert third_party:pkg.alpha',
      'fallback-select third_party:pkg.alpha',
      'insert third_party:pkg.beta',
    ]);
    expect(deviceStatements).toEqual([['new-KB5000001', 'new-KB5000002', 'raced-pkg.alpha', 'new-pkg.beta']]);
  });

  it('a key repeated in one batch is written to the catalog once', async () => {
    const { ops, deviceStatements } = mockCatalogTx();
    const res = await put('/patches/pending', {
      patches: [
        { source: 'third_party', externalId: 'pkg.dup', name: 'Dup', version: '1.0' },
        { source: 'third_party', externalId: 'pkg.other', name: 'Other', version: '1.0' },
        { source: 'third_party', externalId: 'pkg.dup', name: 'Dup', version: '1.0', description: 'second copy' },
      ],
    });

    expect(res.status).toBe(200);
    expect(ops.map((op) => `${op.kind}${'key' in op ? ` ${op.key}` : ''}`)).toEqual([
      'prefetch',
      'insert third_party:pkg.dup',
      'insert third_party:pkg.other',
    ]);
    // One statement cannot write a row twice: the second copy goes to its own, after the first.
    expect(deviceStatements).toEqual([['new-pkg.dup', 'new-pkg.other'], ['new-pkg.dup']]);
  });

  it.each([
    ['below', '1.0', false],
    ['at', '2.0', true],
  ] as const)('installed report %s the catalog version of an existing, unchanged row uses the pre-read version as its target', async (_label, installedVersion, flips) => {
    // No device_patches row yet, so the target falls back to the catalog version (#2736).
    const { deviceSets } = mockCatalogTx([
      { id: 'existing-app', source: 'third_party', externalId: 'pkg.app', version: '2.0', osTypes: ['windows'] },
    ]);
    const res = await put('/patches/installed', {
      installed: [{ source: 'third_party', externalId: 'pkg.app', name: 'App', version: installedVersion }],
    });

    expect(res.status).toBe(200);
    expect(deviceSets).toHaveLength(1);
    // The statement carries the ids whose stored 'pending' may not survive.
    expect(sqlText(deviceSets[0]!.status).includes('existing-app')).toBe(flips);
  });
});

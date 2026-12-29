import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import { devices, patches } from '../../db/schema';
import * as enrichmentModule from '../../services/thirdPartyEnrichment';
import * as auditEvents from '../../services/auditEvents';
import { recordPatchReport } from '../../services/patchCompliance/store';
import { patchesRoutes, fillUnsetSeverity } from './patches';

const AGENT_ID = 'agent-001';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PATCH_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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
    packageId: 'patches.packageId',
    version: 'patches.version',
    osTypes: 'patches.osTypes',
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
  sql: sqlMock,
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    transaction: vi.fn(),
    // tombstone prune (#1004) runs after the scan txn via db.delete(...).where(...)
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    // The last patch scan time, set on its own once a report is stored.
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => updateResult()) })) })),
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

// Every export the release-test module has had, as spies: a device patch scan
// must never queue, claim or run a release test (#12962).
const releaseTestSpies = vi.hoisted(() => ({
  enqueueWingetReleaseTest: vi.fn(async () => ({ testId: 'queued', alreadyExisted: false })),
  claimReleaseTest: vi.fn(),
  settleStrandedReleaseTests: vi.fn(),
  executeWingetReleaseTest: vi.fn(),
}));
vi.mock('../../jobs/wingetReleaseTestWorker', () => releaseTestSpies);

vi.mock('../../services/thirdPartyEnrichment', () => ({
  enrichFromCatalog: vi.fn(async (input: {
    title: string;
    vendor: string | null;
    severity: string | null;
    category?: string | null;
  }) => ({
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
    limit: vi.fn().mockResolvedValue(rows),
  });
}

function mountAgentPatchRoutes(role: 'agent' | 'watchdog' = 'agent') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: DEVICE_ID,
      agentId: AGENT_ID,
      orgId: ORG_ID,
      siteId: 'site-1',
      role,
    } as never);
    return next();
  });
  app.route('/agents', patchesRoutes);
  return app;
}

function mockDeviceLookup(osType = 'linux') {
  vi.mocked(db.select).mockImplementation(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => selectRows([
        { id: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, osType },
      ])),
    })),
  }) as never);
}

/** What an UPDATE's WHERE gives: awaitable, or read back with RETURNING. */
function updateResult(rows: unknown[] = [{ id: DEVICE_ID }]) {
  return Object.assign(Promise.resolve(undefined), { returning: vi.fn().mockResolvedValue(rows) });
}

function mockPatchInsertTx() {
  const insertedRows: Array<Record<string, unknown>> = [];
  const devicePatchValues: Array<Record<string, unknown>> = [];
  const devicePatchConflictSets: Array<Record<string, unknown>> = [];
  const patchConflictSets: Array<Record<string, unknown>> = [];
  const tx = {
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn().mockResolvedValue(undefined),
      })),
    })),
    // No existing device_patches row in these generic fixtures — the
    // installed-path version-aware flip (#2736) falls back to the global
    // patches.version, which these tests don't exercise directly. No existing
    // catalog row either, so the batch pre-read (#13150) finds nothing.
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => selectRows([])),
      })),
    })),
    insert: vi.fn((table) => ({
      values: vi.fn((values) => ({
        onConflictDoUpdate: vi.fn((config?: { set?: Record<string, unknown> }) => {
          if (table === patches) {
            const row = { id: PATCH_ID, ...values };
            insertedRows.push(row);
            patchConflictSets.push(config?.set ?? {});
            return {
              returning: vi.fn().mockResolvedValue([row]),
            };
          }

          devicePatchValues.push(values as Record<string, unknown>);
          devicePatchConflictSets.push(config?.set ?? {});
          return {
            returning: vi.fn().mockResolvedValue([]),
          };
        }),
      })),
    })),
  };
  return { tx, insertedRows, devicePatchValues, devicePatchConflictSets, patchConflictSets };
}

type MockSqlFragment = {
  op: 'sql';
  strings: string[];
  values: unknown[];
};

const FILL_UNSET_SEVERITY_STRINGS = [
  'CASE\n    WHEN ',
  ' IS NULL OR ',
  " = 'unknown'::patch_severity THEN ",
  '::patch_severity\n    ELSE ',
  '\n  END',
];

function expectFillUnsetSeverityFragment(fragment: unknown, incoming: string) {
  const query = fragment as MockSqlFragment;
  expect(query.op).toBe('sql');
  expect(query.strings).toEqual(FILL_UNSET_SEVERITY_STRINGS);
  expect(query.values).toHaveLength(4);
  expect(query.values[0]).toBe(tables.patches.severity);
  expect(query.values[1]).toBe(tables.patches.severity);
  expect(query.values[2]).toBe(incoming);
  // The final CASE value is the stored column: once a real value is already
  // stored, any later report — higher, lower or equal — falls through to it
  // instead of replacing the catalog row.
  expect(query.values[3]).toBe(tables.patches.severity);
}

describe('patch catalog SQL integrity helpers', () => {
  it('renders a CASE that only fills a NULL or unknown stored severity', () => {
    expectFillUnsetSeverityFragment(
      fillUnsetSeverity(tables.patches.severity, 'low'),
      'low',
    );
  });

  it.each(['unknown', null] as const)('keeps the stored severity for %s', (incoming) => {
    expect(fillUnsetSeverity(tables.patches.severity, incoming)).toEqual({
      op: 'sql',
      strings: ['COALESCE(', ", 'unknown'::patch_severity)"],
      values: [tables.patches.severity],
    });
  });

  it('binds critical as a parameter in the fill CASE, never as a raise over an already-classified value', () => {
    expectFillUnsetSeverityFragment(
      fillUnsetSeverity(tables.patches.severity, 'critical'),
      'critical',
    );
  });
});

describe('PUT /agents/:id/patches - third-party fields', () => {
  let app: Hono;
  let patchRows: Array<Record<string, unknown>>;
  let patchUpsertSet: Record<string, unknown> | undefined;
  let devicePatchValues: Record<string, unknown> | undefined;
  let devicePatchUpsertSet: Record<string, unknown> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(enrichmentModule.enrichFromCatalog).mockImplementation(async (input) => ({
      title: input.title,
      vendor: input.vendor,
      severity: (input.severity as 'critical' | 'important' | 'moderate' | 'low' | 'unknown' | null) ?? null,
      category: input.category ?? null,
      matchedCatalogId: null,
    }));
    patchRows = [];
    patchUpsertSet = undefined;
    devicePatchValues = undefined;
    devicePatchUpsertSet = undefined;
    app = new Hono();
    // Simulate agentAuthMiddleware setting the main-agent credential so the
    // requireAgentRole guard on patchesRoutes lets these ingest tests through.
    app.use('*', async (c, next) => {
      c.set('agent', {
        deviceId: DEVICE_ID,
        agentId: AGENT_ID,
        orgId: ORG_ID,
        siteId: 'site-1',
        role: 'agent',
      } as never);
      return next();
    });
    app.route('/agents', patchesRoutes);

    vi.mocked(db.select).mockImplementation(() => ({
      from: vi.fn((table) => ({
        where: vi.fn((condition) => {
          if (table === devices) {
            return selectRows([
              {
                id: DEVICE_ID,
                agentId: AGENT_ID,
                orgId: ORG_ID,
                osType: 'windows',
              },
            ]);
          }

          if (table === patches && condition?.left === patches.packageId) {
            return selectRows(patchRows.filter((row) => row.packageId === condition.right));
          }

          return selectRows([]);
        }),
      })),
    }) as never);

    vi.mocked(db.transaction).mockImplementation(async (fn) => {
      const tx = {
        update: vi.fn(() => ({
          set: vi.fn(() => ({
            where: vi.fn().mockResolvedValue(undefined),
          })),
        })),
        // Catalog pre-read (#13150) and device_patches lookups find nothing.
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => selectRows([])),
          })),
        })),
        insert: vi.fn((table) => ({
          values: vi.fn((values) => ({
            onConflictDoUpdate: vi.fn(({ set }) => {
              if (table === patches) {
                patchUpsertSet = set;
                const row = { id: PATCH_ID, ...values };
                patchRows.push(row);
                return {
                  returning: vi.fn().mockResolvedValue([row]),
                };
              }

              devicePatchValues = values;
              devicePatchUpsertSet = set;
              return {
                returning: vi.fn().mockResolvedValue([]),
              };
            }),
          })),
        })),
      };

      return fn(tx as unknown as Parameters<typeof fn>[0]);
    });
  });

  it('persists vendor and packageId for winget patches', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [
          {
            name: 'Mozilla Firefox',
            source: 'third_party',
            packageId: 'Mozilla.Firefox',
            vendor: 'Mozilla',
            version: '121.0',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);

    // `patches` is a global, un-tenanted catalog row, so an uncurated (raw
    // agent) report never writes the package id or vendor there: they are this
    // device's report and land on its own device_patches row. The real SQL
    // semantics are proven against Postgres in patches.integration.test.ts;
    // this only pins the generated shape.
    expect(patchUpsertSet?.packageId).toBeUndefined();
    expect(patchUpsertSet?.vendor).toEqual(expect.objectContaining({
      op: 'sql',
      values: ['patches.vendor'],
    }));
    expect(devicePatchValues).toEqual(expect.objectContaining({
      reportedPackageId: 'Mozilla.Firefox',
      reportedVendor: 'Mozilla',
      reportedTitle: 'Mozilla Firefox',
    }));
    // Title is not rewritten at all without curation — it keeps the stored value.
    expect(patchUpsertSet?.title).toEqual(expect.objectContaining({
      op: 'sql',
      values: ['patches.title'],
    }));
  });

  it('uses enriched title/vendor and a fill-unset severity expression in the upsert', async () => {
    vi.mocked(enrichmentModule.enrichFromCatalog).mockResolvedValue({
      title: 'Mozilla Firefox',
      vendor: 'Mozilla',
      severity: 'important',
      category: 'application',
      matchedCatalogId: 'cat-1',
    });

    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [
          {
            name: 'firefox',
            source: 'third_party',
            packageId: 'Mozilla.Firefox',
            version: '121.0',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    // The curated entry is looked up by the row's key (here the composed
    // external id), not by the device's package id.
    expect(enrichmentModule.enrichFromCatalog).toHaveBeenCalledWith(expect.objectContaining({
      source: 'third_party',
      packageId: 'third_party:firefox:121.0',
      title: 'firefox',
    }));
    expect(patchUpsertSet).toEqual(expect.objectContaining({
      title: 'Mozilla Firefox',
      vendor: 'Mozilla',
      curatedCatalogId: 'cat-1',
    }));
    expectFillUnsetSeverityFragment(patchUpsertSet?.severity, 'important');

    vi.mocked(enrichmentModule.enrichFromCatalog).mockRestore();
  });

  it('an installed report that matches the curated catalog rewrites the shared title and vendor, as a pending report does', async () => {
    vi.mocked(enrichmentModule.enrichFromCatalog).mockResolvedValue({
      title: 'Mozilla Firefox',
      vendor: 'Mozilla',
      severity: null,
      category: 'application',
      matchedCatalogId: 'cat-1',
    });

    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [],
        installed: [{ name: 'firefox', source: 'third_party', packageId: 'Mozilla.Firefox', version: '121.0' }],
      }),
    });

    expect(res.status).toBe(200);
    // Readers trust the shared title and vendor once the row is curated, so
    // the row that becomes curated carries the curated values, not the first
    // reporter's.
    expect(patchUpsertSet).toEqual(expect.objectContaining({
      title: 'Mozilla Firefox',
      vendor: 'Mozilla',
      curatedCatalogId: 'cat-1',
    }));

    vi.mocked(enrichmentModule.enrichFromCatalog).mockRestore();
  });

  it('an installed report that matches no curated entry keeps the stored title and vendor', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [],
        installed: [{ name: 'firefox', source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', version: '121.0' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(patchUpsertSet?.title).toEqual(expect.objectContaining({ op: 'sql', values: ['patches.title'] }));
    expect(patchUpsertSet?.vendor).toEqual(expect.objectContaining({ op: 'sql', values: ['patches.vendor'] }));
  });

  // Writer side of patchReportedAttributes.ts's uncurated fallbacks: what one
  // tenant's agent can put in the shared title/vendor, and why another tenant
  // never reads it there.
  it('an uncurated report inserts the shared row with no vendor and rewrites neither title nor vendor of a stored row', async () => {
    for (const body of [
      { patches: [{ name: 'Acme Tool', source: 'third_party', packageId: 'Acme.Tool', vendor: 'Acme', version: '1.0' }] },
      { patches: [], installed: [{ name: 'Acme Tool', source: 'third_party', packageId: 'Acme.Tool', vendor: 'Acme', version: '1.0' }] },
    ]) {
      patchRows = [];
      patchUpsertSet = undefined;
      const res = await app.request(`/agents/${AGENT_ID}/patches`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      // Assigned by the mocked transaction, which control-flow analysis does not see.
      const inserted = patchRows[0] as Record<string, unknown> | undefined;
      const upsertSet = patchUpsertSet as Record<string, unknown> | undefined;
      expect(inserted?.vendor).toBeNull();
      expect(upsertSet?.title).toEqual(expect.objectContaining({ op: 'sql', values: ['patches.title'] }));
      expect(upsertSet?.vendor).toEqual(expect.objectContaining({ op: 'sql', values: ['patches.vendor'] }));
    }
  });

  it('refuses a reported update without a name, so every device row an agent writes carries its own title', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patches: [{ source: 'third_party', packageId: 'Acme.Tool', version: '1.0' }] }),
    });
    expect(res.status).toBe(400);
    const blank = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patches: [], installed: [{ name: '', source: 'third_party', packageId: 'Acme.Tool', version: '1.0' }] }),
    });
    expect(blank.status).toBe(400);
  });

  it('never lets an uncurated agent report set severity/category, not even on first insert', async () => {
    // Default beforeEach mock returns matchedCatalogId: null (uncurated) and
    // passes the agent's own severity/category straight through — this pins
    // that an uncurated match must NOT let those values reach the insert or
    // the conflict-update, no matter what the agent claims.
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [
          {
            name: 'Uncurated Package',
            source: 'third_party',
            packageId: 'Not.In.Catalog',
            version: '1.0',
            severity: 'critical',
            category: 'security',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(patchRows[0]).toEqual(expect.objectContaining({
      severity: 'unknown',
      category: null,
    }));
    // The conflict-update branch must be an inert passthrough of the stored
    // column, not `fillUnsetSeverity`/`fillIfNull` fed the agent's values.
    expect(patchUpsertSet?.severity).toEqual({
      op: 'sql',
      strings: ['', ''],
      values: [tables.patches.severity],
    });
    expect(patchUpsertSet?.category).toEqual({
      op: 'sql',
      strings: ['', ''],
      values: [tables.patches.category],
    });
  });

  it('converts download size to whole MB and clamps it to the integer column ceiling', async () => {
    async function submitSize(size: number | undefined) {
      patchRows = [];
      await app.request(`/agents/${AGENT_ID}/patches`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patches: [{
            name: 'Sized', source: 'third_party', externalId: 'sized-1',
            packageId: 'Sized.Pkg', ...(size === undefined ? {} : { size }),
          }],
        }),
      });
      return patchRows[0]?.downloadSizeMb;
    }

    expect(await submitSize(5 * 1024 * 1024)).toBe(5);
    // Rounds up: a partial megabyte still reports as one.
    expect(await submitSize(1)).toBe(1);
    expect(await submitSize(undefined)).toBeNull();
    expect(await submitSize(0)).toBeNull();
    // `download_size_mb` is a Postgres `integer` and the request schema puts no
    // upper bound on `size`, so an absurd byte count must be clamped rather
    // than overflowing the column and aborting the whole scan transaction.
    expect(await submitSize(Number.MAX_SAFE_INTEGER)).toBe(2147483647);
  });

  it('audits refused rows with a reason histogram summed across both lists', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Both lists refuse a row for the SAME reason. Merging the two
        // histograms by object spread would drop one of the counts.
        patches: [{ name: 'Bad pending', source: 'third_party', externalId: 'bad-p', packageId: 'winget:--all' }],
        installed: [{ name: 'Bad installed', source: 'third_party', externalId: 'bad-i', packageId: 'winget:--all' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({ success: true, rejected: 2 }));
    expect(auditEvents.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'agent.patches.submit',
        details: expect.objectContaining({
          rejectedCount: 2,
          rejectedReasons: { package_id_option_like: 2 },
        }),
      }),
    );
  });

  it('stores the reported version on device_patches only', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [
          {
            name: 'Mozilla Firefox',
            source: 'third_party',
            packageId: 'Mozilla.Firefox',
            vendor: 'Mozilla',
            version: '121.0.1',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(patchUpsertSet?.version).toBeUndefined();
    expect(devicePatchValues).toEqual(expect.objectContaining({
      availableVersion: '121.0.1',
    }));
    expect(devicePatchUpsertSet?.availableVersion).toBe('121.0.1');
  });

  it('keeps the stored catalog and device versions when the scan omits version', async () => {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [
          {
            name: 'Mozilla Firefox',
            source: 'third_party',
            packageId: 'Mozilla.Firefox',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(patchUpsertSet?.version).toBeUndefined();
    expect(devicePatchValues).toEqual(expect.objectContaining({
      availableVersion: null,
    }));
    expect(devicePatchUpsertSet?.availableVersion).toEqual({
      op: 'sql',
      strings: ['', ''],
      values: [tables.devicePatches.availableVersion],
    });
  });
});

describe('PUT /agents/:id/patches - ENABLE_AI_PATCH_TESTING gating', () => {
  let app: Hono;
  const originalEnv = process.env.ENABLE_AI_PATCH_TESTING;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.ENABLE_AI_PATCH_TESTING;
    vi.mocked(enrichmentModule.enrichFromCatalog).mockResolvedValue({
      title: 'Mozilla Firefox',
      vendor: 'Mozilla',
      severity: 'important',
      category: 'application',
      matchedCatalogId: 'cat-1',
    });
    app = new Hono();
    // Simulate agentAuthMiddleware setting the main-agent credential so the
    // requireAgentRole guard on patchesRoutes lets these ingest tests through.
    app.use('*', async (c, next) => {
      c.set('agent', {
        deviceId: DEVICE_ID,
        agentId: AGENT_ID,
        orgId: ORG_ID,
        siteId: 'site-1',
        role: 'agent',
      } as never);
      return next();
    });
    app.route('/agents', patchesRoutes);

    vi.mocked(db.select).mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve([
          { id: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, osType: 'windows' },
        ]), {
          limit: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, osType: 'windows' },
          ]),
        })),
      })),
    }) as never);

    vi.mocked(db.transaction).mockImplementation(async (fn) => {
      const tx = {
        update: vi.fn(() => ({
          set: vi.fn(() => ({
            where: vi.fn().mockResolvedValue(undefined),
          })),
        })),
        // Catalog pre-read (#13150) and device_patches lookups find nothing.
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => selectRows([])),
          })),
        })),
        insert: vi.fn(() => ({
          values: vi.fn((values) => ({
            onConflictDoUpdate: vi.fn(() => ({
              returning: vi.fn().mockResolvedValue([{ id: PATCH_ID, ...values }]),
            })),
          })),
        })),
      };
      return fn(tx as unknown as Parameters<typeof fn>[0]);
    });
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.ENABLE_AI_PATCH_TESTING;
    } else {
      process.env.ENABLE_AI_PATCH_TESTING = originalEnv;
    }
  });

  const payload = {
    patches: [
      {
        name: 'Mozilla Firefox',
        source: 'third_party',
        packageId: 'Mozilla.Firefox',
        vendor: 'Mozilla',
        version: '121.0',
      },
    ],
  };

  async function submitAndSettle() {
    const res = await app.request(`/agents/${AGENT_ID}/patches`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    // The old enqueue was fire-and-forget; let any such call land before asserting.
    await new Promise((r) => setTimeout(r, 0));
    return res;
  }

  function expectNoReleaseTestCalls() {
    for (const spy of Object.values(releaseTestSpies)) {
      expect(spy).not.toHaveBeenCalled();
    }
  }

  it('does not queue a release test when ENABLE_AI_PATCH_TESTING is unset', async () => {
    const res = await submitAndSettle();

    expect(res.status).toBe(200);
    expectNoReleaseTestCalls();
  });

  // #12962: the scan used to insert a `queued` row that nothing ever ran and
  // that blocked the manual test. Automatic testing is an open product call.
  it('does not queue a release test even with ENABLE_AI_PATCH_TESTING set and a matched catalog entry', async () => {
    process.env.ENABLE_AI_PATCH_TESTING = '1';

    const res = await submitAndSettle();

    expect(res.status).toBe(200);
    expect(enrichmentModule.enrichFromCatalog).toHaveBeenCalled();
    expectNoReleaseTestCalls();
  });
});

describe('split patch ingest endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDeviceLookup('linux');
    vi.mocked(enrichmentModule.enrichFromCatalog).mockImplementation(async (input) => ({
      title: input.title,
      vendor: input.vendor,
      severity: (input.severity as 'critical' | 'important' | 'moderate' | 'low' | 'unknown' | null) ?? null,
      category: input.category ?? null,
      matchedCatalogId: null,
    }));
  });

  it('marks only pending rows missing for the submitted pending source', async () => {
    const { tx } = mockPatchInsertTx();
    let updateWhere: unknown;
    tx.update = vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn((condition) => {
          updateWhere = condition;
          return Promise.resolve(undefined);
        }),
      })),
    }));
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'linux',
        patches: [],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, pending: 0, rejected: 0, deferred: 0 });
    expect(tx.update).toHaveBeenCalledWith(tables.devicePatches);
    expect(tx.insert).not.toHaveBeenCalled();

    const conditions = (updateWhere as { conds?: unknown[] }).conds ?? [];
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.deviceId, right: DEVICE_ID });
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.status, right: 'pending' });
    expect(JSON.stringify(updateWhere)).toContain('linux');
  });

  it('does not tombstone pending rows for an empty partial pending payload', async () => {
    const { tx } = mockPatchInsertTx();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patches: [],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, pending: 0, rejected: 0, deferred: 0 });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('upserts non-Linux installed patch batches without tombstoning pending rows', async () => {
    const { tx } = mockPatchInsertTx();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/installed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installed: [
          {
            name: 'Security Intelligence Update',
            source: 'microsoft',
            packageId: 'KB5000001',
            version: '1.2.3',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, installed: 1, ignored: 0, rejected: 0, deferred: 0, missing: 0 });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).toHaveBeenCalledWith(tables.patches);
    expect(tx.insert).toHaveBeenCalledWith(tables.devicePatches);
  });

  it('ignores Linux installed package inventory without touching patch state', async () => {
    const { tx } = mockPatchInsertTx();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/installed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installed: [
          {
            name: 'openssl',
            source: 'linux',
            packageId: 'apt:openssl',
            version: '3.0.2-0ubuntu1.20',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, installed: 0, ignored: 1, rejected: 0, deferred: 0, missing: 0 });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });
});

describe('PUT /agents/:id/patches/pending - full scan coverage scoping (#2217)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDeviceLookup('windows');
    vi.mocked(enrichmentModule.enrichFromCatalog).mockImplementation(async (input) => ({
      title: input.title,
      vendor: input.vendor,
      severity: (input.severity as 'critical' | 'important' | 'moderate' | 'low' | 'unknown' | null) ?? null,
      category: input.category ?? null,
      matchedCatalogId: null,
    }));
  });

  /** The conditions of the sweeps: updates of `device_patches`, not of the device row. */
  function captureUpdateWhere(tx: ReturnType<typeof mockPatchInsertTx>['tx']) {
    const calls: unknown[] = [];
    tx.update = vi.fn((table?: unknown) => ({
      set: vi.fn(() => ({
        where: vi.fn((condition) => {
          if (table === tables.devicePatches) calls.push(condition);
          return updateResult();
        }),
      })),
    })) as never;
    return calls;
  }

  /**
   * Every UPDATE of one request, in order: the table, what it set, its condition,
   * and the number of the request's database contexts it ran in and that were done.
   */
  async function updatesOf(body: Record<string, unknown>, path = 'patches/pending', stampedRows?: unknown[]) {
    const { tx } = mockPatchInsertTx();
    const contexts = { opened: 0, done: 0 };
    const updates: Array<{ table: unknown; set: Record<string, unknown>; where: unknown; context: number; done: number }> = [];
    const update = vi.fn((table: unknown) => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn((where: unknown) => {
          updates.push({ table, set, where, context: contexts.opened, done: contexts.done });
          return updateResult(stampedRows);
        }),
      })),
    }));
    tx.update = update as never;
    vi.mocked(db.update).mockImplementation(update as never);
    vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
      contexts.opened += 1;
      const result = await fn();
      contexts.done += 1;
      return result;
    });
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));
    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/${path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return updates;
  }

  // The device row stays locked until the transaction that updates it ends, and
  // the device's heartbeats wait for that lock.
  it('sets the last patch scan time in a context of its own, after the one that stored the report', async () => {
    const updates = await updatesOf({
      full: true, coveredSources: ['microsoft'], patches: [{ name: 'KB5000001', source: 'microsoft', externalId: 'KB5000001' }],
    });
    expect(updates.map((u) => u.table)).toEqual([tables.devicePatches, tables.devices]);
    const stamp = updates[1]!;
    expect(stamp.context).toBeGreaterThan(updates[0]!.context);
    expect(stamp.done).toBe(stamp.context - 1);
    expect(stamp.set).toEqual({ lastPatchScanAt: expect.any(Date) });
    expect(JSON.stringify(stamp.where)).toContain(DEVICE_ID);
    expect(JSON.stringify(stamp.where)).toContain(AGENT_ID);
  });

  it.each([
    ['windows', ['microsoft'], true],
    ['windows', ['microsoft', 'third_party'], true],
    ['windows', ['third_party'], false],
    ['macos', ['apple'], true],
    ['macos', ['third_party'], false],
    ['linux', ['linux'], true],
    ['linux', ['custom', 'third_party'], false],
    // The operating system decides, not the first source that is one.
    ['linux', ['microsoft'], false],
  ])('an empty full scan of a %s device that covered %j sets the time: %s', async (osType, coveredSources, wanted) => {
    mockDeviceLookup(osType);
    const updated = (await updatesOf({ full: true, coveredSources, patches: [] })).map((u) => u.table);
    expect(updated.includes(tables.devices)).toBe(wanted);
    // The sweep of the sources that were looked at does not depend on it.
    expect(updated).toContain(tables.devicePatches);
  });

  it('a report that does not prove a full scan does not touch the device row', async () => {
    mockDeviceLookup('linux');
    const refused = { name: 'x', source: 'linux', externalId: 'x\u0000y' };
    for (const [name, body, path] of [
      ['one source', { source: 'linux', patches: [] }],
      ['one source, marked full', { source: 'linux', full: true, coveredSources: ['linux'], patches: [] }],
      ['no covered source', { full: true, coveredSources: [], patches: [] }],
      ['no coverage', { full: true, patches: [] }],
      ['not full', { coveredSources: ['linux'], patches: [] }],
      ['a refused row', { full: true, coveredSources: ['linux'], patches: [refused] }],
      ['the installed list', { full: true, coveredSources: ['third_party'], installed: [] }, 'patches/installed'],
      ['the combined route', { patches: [], installed: [] }, 'patches'],
    ] as Array<[string, Record<string, unknown>, string?]>) {
      expect((await updatesOf(body, path)).map((u) => u.table), name).not.toContain(tables.devices);
    }
  });

  // The scan dates of patch compliance (#15191), one for each group of updates.
  it.each<[string, string, Record<string, unknown>, [boolean, boolean], string?]>([
    ['both groups', 'windows', { full: true, coveredSources: ['microsoft', 'third_party'], patches: [] }, [true, true]],
    ['winget did not run', 'windows', { full: true, coveredSources: ['microsoft'], patches: [] }, [true, false]],
    ['only winget ran', 'windows', { full: true, coveredSources: ['third_party'], patches: [] }, [false, true]],
    ['one source', 'windows', { source: 'third_party', full: true, coveredSources: ['third_party'], patches: [] }, [false, false]],
    ['a refused row', 'windows', { full: true, coveredSources: ['microsoft', 'third_party'], patches: [{ name: 'x', source: 'microsoft', externalId: 'x\u0000y' }] }, [false, false]],
    ['no coverage', 'windows', { full: true, patches: [{ name: 'KB5000001', source: 'microsoft', externalId: 'KB5000001' }] }, [true, true]],
    ['no coverage, on Linux', 'linux', { full: true, patches: [{ name: 'curl', source: 'linux', externalId: 'apt:curl' }] }, [true, false]],
    ['no coverage and nothing found', 'windows', { full: true, patches: [] }, [false, false]],
    ['the combined route', 'windows', { patches: [{ name: 'KB5000001', source: 'microsoft', externalId: 'KB5000001' }], installed: [] }, [true, true], 'patches'],
    ['the combined route with nothing found', 'windows', { patches: [], installed: [] }, [false, false], 'patches'],
    ['the installed list', 'windows', { full: true, coveredSources: ['third_party'], installed: [] }, [false, false], 'patches/installed'],
  ])('marks the device for patch compliance, with the groups that were scanned: %s', async (_name, osType, body, [os, thirdParty], path) => {
    mockDeviceLookup(osType);
    vi.mocked(recordPatchReport).mockClear();
    await updatesOf(body, path);
    expect(vi.mocked(recordPatchReport).mock.calls.map((call) => call.slice(1))).toEqual([[DEVICE_ID, { os, thirdParty }]]);
  });

  it('says so in the log when the device row is no longer this agent\'s', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await updatesOf({ full: true, coveredSources: ['microsoft'], patches: [] }, undefined, []);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('last patch scan time not set'));
    warn.mockRestore();
  });

  it('full scan with coveredSources only tombstones the covered sources and still upserts scanned patches', async () => {
    const { tx } = mockPatchInsertTx();
    const updateWheres = captureUpdateWhere(tx);
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full: true,
        coveredSources: ['microsoft'],
        patches: [
          { name: 'KB5000001', source: 'microsoft', externalId: 'KB5000001' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, pending: 1, rejected: 0, deferred: 0 });

    expect(updateWheres).toHaveLength(1);
    const conditions = (updateWheres[0] as { conds?: unknown[] }).conds ?? [];
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.deviceId, right: DEVICE_ID });
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.status, right: 'pending' });
    const serialized = JSON.stringify(updateWheres[0]);
    expect(serialized).toContain('microsoft');
    expect(serialized).not.toContain('third_party');

    // The scanned patch is still re-upserted.
    expect(tx.insert).toHaveBeenCalledWith(tables.patches);
    expect(tx.insert).toHaveBeenCalledWith(tables.devicePatches);
  });

  it('legacy full scan without coveredSources sweeps all sources', async () => {
    const { tx } = mockPatchInsertTx();
    const updateWheres = captureUpdateWhere(tx);
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full: true,
        patches: [
          { name: 'KB5000001', source: 'microsoft', externalId: 'KB5000001' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(tx.update).toHaveBeenCalledTimes(1);
    // No source scoping: deviceId + pending-status, plus the user-scope guard
    // (#2727) — a legacy payload carries no userScopeScanned, so per-user rows
    // are never tombstoned by it.
    const conditions = (updateWheres[0] as { conds?: unknown[] }).conds ?? [];
    expect(conditions).toHaveLength(3);
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.deviceId, right: DEVICE_ID });
    expect(conditions).toContainEqual({ op: 'eq', left: tables.devicePatches.status, right: 'pending' });
    expect(JSON.stringify(updateWheres[0])).toContain('IS DISTINCT FROM');
    expect(tx.insert).toHaveBeenCalledWith(tables.devicePatches);
  });

  // #2727 — per-user winget results are a second coverage axis: the user-context
  // pass only runs when somebody is logged in, so user-scope pending rows must
  // only be swept when the agent explicitly says that pass ran.
  it('spares user-scope rows unless userScopeScanned is explicitly true', async () => {
    for (const [payloadFlag, wantGuard] of [[undefined, true], [false, true], [true, false]] as const) {
      const { tx } = mockPatchInsertTx();
      const updateWheres = captureUpdateWhere(tx);
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

      const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          full: true,
          coveredSources: ['third_party'],
          ...(payloadFlag === undefined ? {} : { userScopeScanned: payloadFlag }),
          patches: [{ name: 'Chrome', source: 'third_party', externalId: 'Google.Chrome', scope: 'user' }],
        }),
      });

      expect(res.status).toBe(200);
      const serialized = JSON.stringify(updateWheres[0]);
      if (wantGuard) {
        expect(serialized, `userScopeScanned=${String(payloadFlag)} must spare user-scope rows`).toContain('IS DISTINCT FROM');

        // Assert the OPERAND too, not just the operator: comparing against the
        // wrong literal would leave the substring above intact while sparing
        // the wrong rows.
        expect(serialized).toContain("IS DISTINCT FROM 'user'");
        expect(serialized).toContain('devicePatches.scope');
      } else {
        expect(serialized, 'a scan that covered user scope may sweep user-scope rows').not.toContain('IS DISTINCT FROM');
      }
    }
  });

  it('persists the reported install scope on the device_patches row', async () => {
    const { tx, devicePatchValues } = mockPatchInsertTx();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'third_party',
        userScopeScanned: true,
        patches: [{ name: 'Chrome', source: 'third_party', externalId: 'Google.Chrome', scope: 'user' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(devicePatchValues[0]).toMatchObject({ scope: 'user' });
  });

  // #9387 gap 2: the agent derives a Windows severity when MSRC sends none and
  // says so. The provenance is stored beside this device's reported severity
  // and moves with it, so a later real rating can never sit next to a stale
  // 'derived' flag.
  describe('reported severity provenance (#9387)', () => {
    async function submit(patch: Record<string, unknown>) {
      const mocks = mockPatchInsertTx();
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(mocks.tx as unknown as Parameters<typeof fn>[0]));
      const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'microsoft',
          patches: [{ name: 'Cumulative Update', source: 'microsoft', externalId: 'KB5127001', ...patch }],
        }),
      });
      expect(res.status).toBe(200);
      return mocks;
    }

    it('stores a derived severity with its derived flag on the device row only', async () => {
      const { insertedRows, devicePatchValues, devicePatchConflictSets } = await submit({
        severity: 'important',
        severitySource: 'derived',
      });

      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: 'derived' });
      expect(devicePatchConflictSets[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: 'derived' });
      // The shared, un-tenanted row is never graded by a derived (or any
      // uncurated) agent report.
      expect(insertedRows[0]).toMatchObject({ severity: 'unknown' });
    });

    it('stores a vendor rating as vendor', async () => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({
        severity: 'critical',
        severitySource: 'vendor',
      });

      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'critical', reportedSeveritySource: 'vendor' });
      expect(devicePatchConflictSets[0]).toMatchObject({ reportedSeveritySource: 'vendor' });
    });

    it('clears the flag when a scan reports a severity without provenance (older agent)', async () => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({ severity: 'important' });

      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: null });
      // Explicit NULL, not "keep the stored value": the stored flag described
      // the previous severity, not this one.
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedSeveritySource', null);
    });

    it('never flags an unknown severity as derived', async () => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({
        severity: 'unknown',
        severitySource: 'derived',
      });

      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'unknown', reportedSeveritySource: null });
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedSeveritySource', null);
    });

    it('ignores an unrecognised provenance value instead of rejecting the scan', async () => {
      const { devicePatchValues } = await submit({ severity: 'important', severitySource: 'msrc-cvrf' });

      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: null });
    });

    it('does not reject the scan over a malformed provenance value', async () => {
      const { devicePatchValues } = await submit({ severity: 'important', severitySource: 'x'.repeat(200) });
      expect(devicePatchValues[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: null });

      const numeric = await submit({ severity: 'important', severitySource: 7 });
      expect(numeric.devicePatchValues[0]).toMatchObject({ reportedSeverity: 'important', reportedSeveritySource: null });
    });

    it('keeps the stored severity and flag together when a scan carries no severity', async () => {
      const { devicePatchConflictSets } = await submit({});

      const set = devicePatchConflictSets[0] ?? {};
      expect(JSON.stringify(set.reportedSeverity)).toContain(tables.devicePatches.reportedSeverity);
      expect(JSON.stringify(set.reportedSeveritySource)).toContain(tables.devicePatches.reportedSeveritySource);
    });
  });

  // #11073: what this device says the update is. It decides what Breeze patch jobs
  // leave to a vendor lane on THIS device, so it must never reach the shared row.
  describe('reported update type (#11073)', () => {
    async function submit(patch: Record<string, unknown>) {
      const mocks = mockPatchInsertTx();
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(mocks.tx as unknown as Parameters<typeof fn>[0]));
      const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'microsoft',
          patches: [{ name: 'Dell Inc. - Display', source: 'microsoft', externalId: 'wu-driver-1', ...patch }],
        }),
      });
      expect(res.status).toBe(200);
      return mocks;
    }

    it.each(['driver', 'firmware', 'quality', 'feature', 'definition', 'other'])(
      'a scan writes device_patches.reported_update_type: %s',
      async (value) => {
        const { devicePatchValues, devicePatchConflictSets } = await submit({ reportedUpdateType: value });

        expect(devicePatchValues[0]).toMatchObject({ reportedUpdateType: value });
        expect(devicePatchConflictSets[0]).toHaveProperty('reportedUpdateType', value);
      },
    );

    it('never writes to patches, so one tenant cannot influence another', async () => {
      const { insertedRows, patchConflictSets } = await submit({ reportedUpdateType: 'driver', reportedUpdateOwner: 'dell' });

      expect(insertedRows[0]).not.toHaveProperty('reportedUpdateType');
      expect(patchConflictSets[0]).not.toHaveProperty('reportedUpdateType');
      expect(JSON.stringify(insertedRows[0])).not.toContain('reportedUpdateType');
      expect(JSON.stringify(patchConflictSets[0])).not.toContain('reportedUpdateType');
      expect(JSON.stringify(insertedRows[0])).not.toContain('reportedUpdateOwner');
      expect(JSON.stringify(patchConflictSets[0])).not.toContain('reportedUpdateOwner');
    });

    it('absent stays null, and a later scan without it keeps the stored value', async () => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({});

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateType', null);
      expect(JSON.stringify(devicePatchConflictSets[0]?.reportedUpdateType)).toContain(tables.devicePatches.reportedUpdateType);
    });

    // The value is refused, not the scan: as with severitySource above, a label from
    // a newer agent must not cost the device its whole patch inventory. It replaces a
    // stored type with null: the agent has said this is no longer what we recorded,
    // and null leaves the patch with Windows Update.
    it.each([
      ['an unknown value', 'driver-ish'],
      ['the wrong case', 'DRIVER'],
      ['a category name that is not a type', 'security'],
    ])('an unknown value is rejected: %s is not stored and the scan still lands', async (_label, value) => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({ reportedUpdateType: value, reportedUpdateOwner: 'dell' });

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateType', null);
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedUpdateType', null);
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedUpdateOwner', null);
    });

    it.each([
      ['an oversized value', 'x'.repeat(200)],
      ['a number', 7],
    ])('malformed is as good as absent: %s', async (_label, value) => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({ reportedUpdateType: value });

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateType', null);
      expect(JSON.stringify(devicePatchConflictSets[0]?.reportedUpdateType)).toContain(tables.devicePatches.reportedUpdateType);
    });

    it.each(['dell', 'surface', 'hp', 'lenovo'])('stores the owner the agent reports: %s', async (owner) => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({ reportedUpdateType: 'driver', reportedUpdateOwner: owner });

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateOwner', owner);
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedUpdateOwner', owner);
    });

    it('a type reported without an owner clears a stored owner, since they describe one report', async () => {
      const { devicePatchValues, devicePatchConflictSets } = await submit({ reportedUpdateType: 'driver' });

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateOwner', null);
      expect(devicePatchConflictSets[0]).toHaveProperty('reportedUpdateOwner', null);
    });

    it('an unknown owner is refused and never trips the CHECK', async () => {
      const { devicePatchValues } = await submit({ reportedUpdateType: 'driver', reportedUpdateOwner: 'acer' });

      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateType', 'driver');
      expect(devicePatchValues[0]).toHaveProperty('reportedUpdateOwner', null);
    });

    it('a scan with no type keeps the stored pair', async () => {
      const { devicePatchConflictSets } = await submit({});

      expect(JSON.stringify(devicePatchConflictSets[0]?.reportedUpdateOwner)).toContain(tables.devicePatches.reportedUpdateOwner);
    });
  });

  it('full scan with empty coveredSources tombstones nothing', async () => {
    const { tx } = mockPatchInsertTx();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full: true,
        coveredSources: [],
        patches: [],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, pending: 0, rejected: 0, deferred: 0 });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('rejects coveredSources values outside the source enum', async () => {
    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/pending`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full: true,
        coveredSources: ['not-a-source'],
        patches: [],
      }),
    });

    expect(res.status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe('PUT /agents/:id/patches/installed - pending rows survive installed inventory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDeviceLookup('windows');
  });

  // `patchVersionOverride` simulates the stable, fillIfNull-frozen GLOBAL
  // `patches.version` — the fallback target used only when this device has no
  // `device_patches` row yet. `existingAvailableVersion` simulates THIS
  // device's own `device_patches.available_version`, which takes precedence
  // (see the comment above `installedMeetsTarget` in patches.ts): `patches` is
  // deduped on (source, externalId) with no tenant column, so a DIFFERENT
  // device/org that reported the same package first can freeze
  // `patches.version` at a value that has nothing to do with what THIS device
  // is waiting on. Without decoupling the two, the mock could only ever echo
  // back the current call's own insert values, which can never exercise the
  // version-aware flip/no-flip branches — let alone the per-device-precedence
  // branch.
  function mockTxCapturingDevicePatchUpserts(
    patchVersionOverride?: string | null,
    existingAvailableVersion: string | null = null,
  ) {
    const devicePatchUpserts: Array<{ values: Record<string, unknown>; set: Record<string, unknown> }> = [];
    const tx = {
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn().mockResolvedValue(undefined),
        })),
      })),
      select: vi.fn(() => ({
        from: vi.fn((table) => ({
          // The catalog pre-read (#13150) finds no existing `patches` row.
          where: vi.fn(() => (table === patches ? selectRows([]) : {
            limit: vi.fn().mockResolvedValue(
              existingAvailableVersion === null ? [] : [{ availableVersion: existingAvailableVersion }],
            ),
          })),
        })),
      })),
      insert: vi.fn((table) => ({
        values: vi.fn((values) => ({
          onConflictDoUpdate: vi.fn(({ set }) => {
            if (table === patches) {
              const row = {
                id: PATCH_ID,
                ...values,
                ...(patchVersionOverride !== undefined ? { version: patchVersionOverride } : {}),
              };
              return { returning: vi.fn().mockResolvedValue([row]) };
            }
            devicePatchUpserts.push({ values, set });
            return { returning: vi.fn().mockResolvedValue([]) };
          }),
        })),
      })),
    };
    return { tx, devicePatchUpserts };
  }

  async function submitInstalled(version = '2.51.0.2') {
    return mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/installed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installed: [
          {
            name: 'Git',
            source: 'third_party',
            externalId: 'Git.Git',
            packageId: 'Git.Git',
            version,
          },
        ],
      }),
    });
  }

  it('conflict update keeps a pending row pending when the reported version is older than this device\'s own target (#2736)', async () => {
    // winget reports a pending upgrade (this device's real target, 2.52.0.0,
    // recorded on device_patches.available_version by the earlier pending
    // upsert) and the installed package under the same (source, externalId):
    // `winget list` includes every package that `winget upgrade` just
    // reported. Here the currently-installed version (2.51.0.2) has NOT yet
    // reached the target, so the installed upsert must not downgrade the
    // pending row written earlier in the same scan cycle.
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts(undefined, '2.52.0.0');
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await submitInstalled('2.51.0.2');

    expect(res.status).toBe(200);
    expect(devicePatchUpserts).toHaveLength(1);

    const { values, set } = devicePatchUpserts[0]!;
    // New rows (no conflict) are plainly installed.
    expect(values.status).toBe('installed');
    // The conflict update must be status-preserving for pending rows: a CASE
    // expression referencing the existing row's status, not the bare literal.
    expect(set.status).not.toBe('installed');
    const statusSql = JSON.stringify(set.status);
    expect(statusSql).toContain('pending');
    expect(statusSql).toContain('installed');
    expect((set.status as { values: unknown[] }).values).toContain(tables.devicePatches.status);
    // Pin the CASE branch direction (preserve when pending, ELSE installed).
    // These assertions inspect the mocked sql tag's {strings, values}
    // bookkeeping, not drizzle's real SQL object — real execution against the
    // device_patch_status enum is covered by patches.integration.test.ts.
    const statusText = (set.status as { strings: string[] }).strings.join('<col>');
    expect(statusText).toBe("CASE WHEN <col> = 'pending' THEN <col> ELSE 'installed' END");
    // installedAt is likewise preserved for pending rows, while the installed
    // version is unchanged (#9723): the THEN branch is the version-guarded
    // keep of the stored column, not the reported value.
    const keepStored = {
      op: 'sql',
      strings: ['CASE WHEN ', ' IS NOT DISTINCT FROM ', '::varchar THEN ', ' ELSE NULL::timestamp END'],
      values: [tables.devicePatches.installedVersion, '2.51.0.2', tables.devicePatches.installedAt],
    };
    const installedAtCase = set.installedAt as { strings: string[]; values: unknown[] };
    expect(installedAtCase.strings.join('<v>')).toBe("CASE WHEN <v> = 'pending' THEN <v> ELSE <v> END");
    expect(installedAtCase.values[0]).toBe(tables.devicePatches.status);
    expect(installedAtCase.values[1]).toEqual(keepStored);
    // installedVersion still updates — it reports the currently-installed
    // version whether or not an upgrade is pending.
    expect(set.installedVersion).toBe('2.51.0.2');
  });

  it('flips a stranded pending row to installed once the reported version meets this device\'s own target, even without a sweep (#2736)', async () => {
    // The source's pending Scan() chronically errors (e.g. winget upgrade
    // flaking), so `markPendingDevicePatchesMissing` never sweeps this source
    // and the row never gets a chance to transition through 'missing'. But
    // `winget list` (installed inventory) keeps succeeding and now reports a
    // version that meets or exceeds this device's own recorded target
    // (device_patches.available_version) — proof the upgrade actually landed,
    // so the row must not stay pending forever just because the sweep never ran.
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts(undefined, '2.51.0.2');
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await submitInstalled('2.51.0.2');

    expect(res.status).toBe(200);
    expect(devicePatchUpserts).toHaveLength(1);

    const { set } = devicePatchUpserts[0]!;
    // The version-aware flip bypasses the pending-preserving CASE entirely:
    // it writes the plain 'installed' literal, not a conditional expression.
    expect(set.status).toBe('installed');
    // ...and installedAt takes the plain installedAtParam value, not the
    // pending-preserving CASE. The payload has no installedAt, so that value
    // keeps the stored date while the installed version is unchanged rather
    // than writing NULL over it (#9723). Real execution of the version guard
    // is covered by patches.integration.test.ts.
    expect(set.installedAt).toEqual({
      op: 'sql',
      strings: ['CASE WHEN ', ' IS NOT DISTINCT FROM ', '::varchar THEN ', ' ELSE NULL::timestamp END'],
      values: [tables.devicePatches.installedVersion, '2.51.0.2', tables.devicePatches.installedAt],
    });
    expect(set.installedVersion).toBe('2.51.0.2');
  });

  it('writes a reported installedAt on conflict, so a reinstall moves the date (#9723)', async () => {
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts(undefined, '2.51.0.2');
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/installed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installed: [
          {
            name: 'Git',
            source: 'third_party',
            externalId: 'Git.Git',
            packageId: 'Git.Git',
            version: '2.51.0.2',
            installedAt: '2026-01-05T10:20:30Z',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const { values, set } = devicePatchUpserts[0]!;
    expect(values.installedAt).toEqual(new Date('2026-01-05T10:20:30Z'));
    expect(set.installedAt).toEqual({
      op: 'sql',
      strings: ['', '::timestamp'],
      values: ['2026-01-05T10:20:30.000Z'],
    });
  });

  it('uses this device\'s own available_version, not a stale global patches.version, so a differently-stale catalog row cannot prematurely flip a still-pending row (#2736)', async () => {
    // `patches` is a GLOBAL row deduped on (source, externalId) with no tenant
    // column: some OTHER device (any org) reported this same package earlier
    // and froze patches.version at 2.40.0.0 via fillIfNull — long stale
    // relative to what THIS device is actually waiting on (2.52.0.0, its own
    // available_version). The reported install (2.51.0.2) clears the stale
    // global figure but NOT this device's real target, so it must stay pending.
    // Comparing against the global column directly would prematurely flip it —
    // reintroducing the #2725 downgrade bug this whole guard exists to prevent.
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts('2.40.0.0', '2.52.0.0');
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await submitInstalled('2.51.0.2');

    expect(res.status).toBe(200);
    const { set } = devicePatchUpserts[0]!;
    expect(set.status).not.toBe('installed');
    expect((set.status as { values: unknown[] }).values).toContain(tables.devicePatches.status);
  });

  it('falls back to the global patches.version when this device has no device_patches row yet', async () => {
    // No prior pending upsert ever ran for this device+package, so there is no
    // device_patches row to read an available_version from. Falling back to
    // the global patches.version (the same COALESCE precedence
    // patchApprovalEvaluator.ts already uses for pin targets) is the only
    // target available, and the reported version meets it.
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts('2.51.0.2', null);
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await submitInstalled('2.51.0.2');

    expect(res.status).toBe(200);
    const { set } = devicePatchUpserts[0]!;
    expect(set.status).toBe('installed');
  });

  it('does not force a flip when the installed submit omits version', async () => {
    // `version` is optional on the installed payload schema and normalizes to
    // null (trimToNull/nullIfTooLong) when omitted — a real, reachable state,
    // not just a defensive branch. With nothing to compare, fall back to the
    // pending-preserving CASE rather than treating "no data" as "meets target".
    const { tx, devicePatchUpserts } = mockTxCapturingDevicePatchUpserts(undefined, '2.52.0.0');
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as unknown as Parameters<typeof fn>[0]));

    const res = await mountAgentPatchRoutes().request(`/agents/${AGENT_ID}/patches/installed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installed: [
          { name: 'Git', source: 'third_party', externalId: 'Git.Git', packageId: 'Git.Git' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const { set } = devicePatchUpserts[0]!;
    expect(set.status).not.toBe('installed');
    expect((set.status as { values: unknown[] }).values).toContain(tables.devicePatches.status);
  });
});

const patchIngestEndpoints = [
  {
    label: 'legacy combined patch ingest',
    path: `/agents/${AGENT_ID}/patches`,
    body: { patches: [] },
  },
  {
    label: 'pending patch ingest',
    path: `/agents/${AGENT_ID}/patches/pending`,
    body: { patches: [] },
  },
  {
    label: 'installed patch ingest',
    path: `/agents/${AGENT_ID}/patches/installed`,
    body: { installed: [] },
  },
] as const;

describe('agent patch ingest - requireAgentRole gate (F3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(patchIngestEndpoints)('rejects a watchdog-role token on $label with 403 and does not touch the DB', async ({ path, body }) => {
    const res = await mountAgentPatchRoutes('watchdog').request(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it.each(patchIngestEndpoints)('rejects $label when no agent credential is present', async ({ path, body }) => {
    const app = new Hono();
    app.route('/agents', patchesRoutes);

    const res = await app.request(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });
});

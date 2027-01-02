import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// #13958: the patch, hardware, changes and peripheral-event routes hold a
// pooled connection only around their own database work, as the report routes
// do since #13612 (reportRoutesDbContext.test.ts). The middleware half (each
// action opts out of the request-long wrap) is in middleware/agentAuth.test.ts.
//
// The mocks write one timeline. A context logs `open:<scope>` / `close:<scope>`,
// a statement logs `<op>:<table>`, and Redis, publishing, audit and enqueue
// calls log their own names, so a test can read what ran while a context was
// open and in which order.

const t = vi.hoisted(() => ({
  log: [] as string[],
  held: [] as string[],
  contexts: [] as unknown[],
  /** Two contexts open at once: two pooled connections for one request. */
  nested: false,
  noDevice: false,
  /** `(source, external_id)` pairs the catalog already has. */
  catalog: [] as Array<{ source: string; externalId: string }>,
  /** Runs once, when the next context closes. */
  onNextClose: null as null | (() => void),
  /** `<op>:<table>` statements that reject, with the error to reject with. */
  fail: new Map<string, Error>(),
  /** New catalog rows Redis grants, or null for "as many as asked". */
  grant: null as null | number,
  peek: { allowed: true, checked: true, rowsUsed: 0, bytesUsed: 0 },
  consumeAllowed: true,
}));

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PARTNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const POLICY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const AGENT_ID = 'agent-001';

vi.mock('../../db', async () => {
  const schema = await vi.importActual<typeof import('../../db/schema')>('../../db/schema');
  const names = new Map<unknown, string>([
    [schema.devices, 'devices'],
    [schema.patches, 'patches'],
    [schema.devicePatches, 'device_patches'],
    [schema.deviceHardware, 'device_hardware'],
    [schema.deviceChangeLog, 'device_change_log'],
    [schema.peripheralEvents, 'peripheral_events'],
    [schema.peripheralPolicies, 'peripheral_policies'],
  ]);
  const deviceRow = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    agentId: 'agent-001',
    hostname: 'box-1',
    osType: 'windows',
    // Just enrolled, so a hardware report may reveal a reinstall.
    enrolledAt: new Date(),
    createdAt: new Date(),
  };

  function rowsFor(op: string, table: string, values: unknown): unknown[] {
    if (op === 'select') {
      if (table === 'devices') return t.noDevice ? [] : [deviceRow];
      if (table === 'patches') {
        return t.catalog.map((row) => ({ id: `patch-${row.externalId}`, version: null, ...row }));
      }
      if (table === 'peripheral_policies') return [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }];
      return [];
    }
    if (op === 'insert') {
      const list = (Array.isArray(values) ? values : [values]) as Array<Record<string, unknown>>;
      return list.map((row, i) => ({ id: `${table}-${i}`, version: null, sourceEventId: row?.sourceEventId ?? null }));
    }
    return [];
  }

  function chain(op: string, initialTable?: unknown): unknown {
    let table = initialTable;
    let values: unknown;
    const proxy: unknown = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            const statement = `${op}:${names.get(table) ?? 'unknown'}`;
            t.log.push(statement);
            const failure = t.fail.get(statement);
            return (failure ? Promise.reject(failure) : Promise.resolve(rowsFor(op, names.get(table) ?? '', values)))
              .then(resolve, reject);
          };
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          if (prop === 'values') values = args[0];
          return proxy;
        };
      },
    });
    return proxy;
  }

  const fakeDb: Record<string, unknown> = {
    select: () => chain('select'),
    insert: (table: unknown) => chain('insert', table),
    update: (table: unknown) => chain('update', table),
    delete: (table: unknown) => chain('delete', table),
    execute: async () => [],
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb),
  };

  async function context<T>(scope: string, fn: () => Promise<T>): Promise<T> {
    if (t.held.length > 0) t.nested = true;
    t.held.push(scope);
    t.log.push(`open:${scope}`);
    try {
      return await fn();
    } finally {
      t.held.pop();
      t.log.push(`close:${scope}`);
      const hook = t.onNextClose;
      t.onNextClose = null;
      hook?.();
    }
  }

  return {
    db: fakeDb,
    withDbAccessContext: vi.fn((ctx: { scope: string }, fn: () => Promise<unknown>) => {
      t.contexts.push(ctx);
      return context(ctx.scope, fn);
    }),
    // Recorded, so a route that reached for system scope would show in the timeline.
    withSystemDbAccessContext: vi.fn((fn: () => Promise<unknown>) => context('system', fn)),
    withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    runAfterDbContextCommit: vi.fn((label: string) => { t.log.push(`after-commit:${label}`); }),
  };
});

vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => ({
    eval: async (_script: string, _keys: number, _key: string, want: number) => {
      t.log.push('redis:grant');
      return t.grant === null ? want : Math.min(t.grant, want);
    },
  })),
}));
vi.mock('../../services/ingestQuota', () => ({
  peekIngestQuota: vi.fn(async () => { t.log.push('redis:peek'); return t.peek; }),
  checkAndConsumeIngestQuota: vi.fn(async () => {
    t.log.push('redis:consume');
    return { allowed: t.consumeAllowed, rowsUsed: 0, bytesUsed: 0 };
  }),
}));
vi.mock('../../services/eventBus', () => ({
  publishEvent: vi.fn(async () => { t.log.push('publish'); return 'event-1'; }),
}));
vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(() => { t.log.push('audit'); }),
}));
vi.mock('../../services/thirdPartyEnrichment', () => ({
  enrichFromCatalog: vi.fn(async (input: { title: string; vendor: string | null; category?: string | null }) => ({
    title: input.title, vendor: input.vendor, severity: null, category: input.category ?? null, matchedCatalogId: null,
  })),
}));
vi.mock('../../services/inventoryChildSync', () => ({
  syncDeviceDisks: vi.fn(),
  syncDeviceNetwork: vi.fn(),
  writeHardwareReport: vi.fn(async () => {
    t.log.push('write:hardware');
    const failure = t.fail.get('write:hardware');
    if (failure) throw failure;
  }),
}));
vi.mock('../../services/warrantyWorker', () => ({
  queueWarrantySyncForDevice: vi.fn(async () => { t.log.push('enqueue:warranty'); }),
}));
vi.mock('../../jobs/deviceGroupJobs', () => ({
  requestDeviceGroupReevaluationAfterCommit: vi.fn(() => { t.log.push('enqueue:group-reevaluation'); }),
}));

import { writeAuditEvent } from '../../services/auditEvents';
import { checkAndConsumeIngestQuota } from '../../services/ingestQuota';
import { patchesRoutes } from './patches';
import { inventoryRoutes } from './inventory';
import { changesRoutes } from './changes';
import { peripheralRoutes } from './peripherals';

const EXPECTED_CONTEXT = {
  scope: 'organization',
  orgId: ORG_ID,
  accessibleOrgIds: [ORG_ID],
  accessiblePartnerIds: [],
  currentPartnerId: PARTNER_ID,
};

function put(action: string, body: unknown): Promise<Response> {
  const app = new Hono();
  // Stands in for agentAuthMiddleware on a self-managed route: it sets the
  // agent context and opens no transaction.
  app.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID, siteId: 'site-1',
      partnerId: PARTNER_ID, role: 'agent', isPreAssignment: false,
    } as never);
    await next();
  });
  for (const routes of [patchesRoutes, inventoryRoutes, changesRoutes, peripheralRoutes]) app.route('/agents', routes);
  return Promise.resolve(app.request(`/agents/${AGENT_ID}/${action}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

/** The timeline entries that ran while a context was open. */
function insideContext(): string[] {
  const inside: string[] = [];
  let depth = 0;
  for (const entry of t.log) {
    if (entry.startsWith('open:')) depth += 1;
    else if (entry.startsWith('close:')) depth -= 1;
    else if (depth > 0) inside.push(entry);
  }
  return inside;
}

const isStatement = (entry: string) => /^(select|insert|update|delete|write):/.test(entry);
const opens = () => t.log.filter((entry) => entry.startsWith('open:'));

const kb = (n: number) => ({ name: `Update ${n}`, source: 'microsoft' as const, externalId: `KB500000${n}`, kbNumber: `KB500000${n}` });
const pendingBody = { patches: [kb(1)] };
const installedBody = { installed: [kb(1)] };
const combinedBody = { patches: [kb(1)], installed: [kb(2)] };
const changesBody = {
  changes: [{ timestamp: '2026-12-01T00:00:00.000Z', changeType: 'software', changeAction: 'added', subject: 'openssl' }],
};
const hardwareBody = { manufacturer: 'Dell', serialNumber: 'ABC123', cpuModel: 'i7' };
const event = (over: Record<string, unknown> = {}) => ({
  eventId: 'evt-1', eventType: 'blocked', peripheralType: 'storage', occurredAt: '2026-12-01T00:00:00.000Z', ...over,
});

const CASES: Array<{ action: string; body: unknown; invalid: unknown }> = [
  { action: 'patches/pending', body: pendingBody, invalid: { patches: 'x' } },
  { action: 'patches/installed', body: installedBody, invalid: { installed: 'x' } },
  { action: 'patches', body: combinedBody, invalid: { patches: 'x' } },
  { action: 'changes', body: changesBody, invalid: { changes: 'x' } },
  { action: 'hardware', body: hardwareBody, invalid: { cpuCores: 'x' } },
  { action: 'peripherals/events', body: { events: [event({ policyId: POLICY_ID })] }, invalid: { events: 'x' } },
];

beforeEach(() => {
  vi.clearAllMocks();
  t.log.length = 0;
  t.held.length = 0;
  t.contexts.length = 0;
  t.nested = false;
  t.noDevice = false;
  t.catalog = [];
  t.onNextClose = null;
  t.fail.clear();
  t.grant = null;
  t.peek = { allowed: true, checked: true, rowsUsed: 0, bytesUsed: 0 };
  t.consumeAllowed = true;
});

describe('#13958 agent ingest routes hold a DB context only around database work', () => {
  it.each(CASES)('PUT /agents/:id/$action runs every statement, and nothing else, inside its own org context', async ({ action, body }) => {
    const res = await put(action, body);
    expect(res.status, await res.clone().text()).toBe(200);

    expect(t.contexts.length).toBeGreaterThan(0);
    for (const ctx of t.contexts) expect(ctx).toEqual(EXPECTED_CONTEXT);
    expect(t.nested, 'two contexts were open at once').toBe(false);

    const statements = t.log.filter(isStatement);
    expect(statements.length).toBeGreaterThan(0);
    // Redis, publishing, audit and enqueue calls are the entries that are not
    // statements: none may appear while a context is open.
    expect(insideContext()).toEqual(statements);
  });

  it.each(CASES)('PUT /agents/:id/$action opens no context for a body that fails validation', async ({ action, invalid }) => {
    expect((await put(action, invalid)).status).toBe(400);
    expect((await put(action, '{"not json')).status).toBe(400);
    expect(opens()).toEqual([]);
  });

  it.each(CASES)('PUT /agents/:id/$action answers 404 for a missing device and writes, publishes and audits nothing', async ({ action, body }) => {
    t.noDevice = true;
    expect((await put(action, body)).status).toBe(404);
    expect(t.held).toEqual([]);
    expect(t.log.filter((entry) => /^(insert|update|delete|write|enqueue|after-commit):|^(publish|audit)$/.test(entry))).toEqual([]);
  });
});

describe('#13958 patch routes', () => {
  it('a report whose catalog rows all exist uses one context and no Redis call', async () => {
    t.catalog = [{ source: 'microsoft', externalId: 'KB5000001' }];
    const res = await put('patches/pending', pendingBody);
    expect(await res.json()).toMatchObject({ pending: 1, deferred: 0 });
    expect(opens()).toEqual(['open:organization']);
    expect(t.log).not.toContain('redis:grant');
    expect(t.log.filter((entry) => entry === 'select:patches')).toHaveLength(1);
    expect(t.log.at(-1)).toBe('audit');
  });

  it('a report with a new catalog row asks Redis for its allowance between two contexts, and writes only in the second', async () => {
    const res = await put('patches/pending', pendingBody);
    expect(await res.json()).toMatchObject({ pending: 1, deferred: 0 });
    const grant = t.log.indexOf('redis:grant');
    expect(t.log.slice(0, grant)).toEqual(['open:organization', 'select:devices', 'select:patches', 'close:organization']);
    expect(t.log[grant + 1]).toBe('open:organization');
    expect(opens()).toHaveLength(2);
  });

  it('a new row over the allowance is deferred', async () => {
    t.grant = 1;
    const res = await put('patches/pending', { patches: [kb(1), kb(2)] });
    expect(await res.json()).toMatchObject({ pending: 1, deferred: 1 });
    expect(t.log.filter((entry) => entry === 'insert:device_patches')).toHaveLength(1);
  });

  it('a refused row that another device stored meanwhile is written, not deferred', async () => {
    t.grant = 0;
    // The row appears while this request is between its two contexts. The
    // sweep in the second may already have marked this device's row missing.
    t.onNextClose = () => { t.catalog = [{ source: 'microsoft', externalId: 'KB5000001' }]; };
    const res = await put('patches/pending', { ...pendingBody, full: true });
    expect(await res.json()).toMatchObject({ pending: 1, deferred: 0 });
    // The catalog is read again only after the sweep.
    const second = t.log.slice(t.log.indexOf('redis:grant'));
    expect(second.slice(0, 5)).toEqual([
      'redis:grant', 'open:organization', 'select:devices', 'update:device_patches', 'select:patches',
    ]);
  });

  it('the combined route takes one allowance for both lists, pending first, and counts each list\'s deferrals', async () => {
    t.grant = 1;
    const res = await put('patches', combinedBody);
    expect(await res.json()).toMatchObject({ pending: 1, installed: 0, ignored: 0, deferred: 1 });
    expect(t.log.filter((entry) => entry === 'redis:grant')).toHaveLength(1);
  });

  it('a refused key in both lists is deferred in each, and is not counted as ignored', async () => {
    t.grant = 0;
    const res = await put('patches', { patches: [kb(1)], installed: [kb(1)] });
    expect(await res.json()).toMatchObject({ pending: 0, installed: 0, ignored: 0, deferred: 2 });
  });

  it.each(['patches/pending', 'patches/installed', 'patches'])('%s: a failed write answers 500 with no audit row', async (action) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    t.fail.set('insert:device_patches', new Error('write failed'));
    const res = await put(action, CASES.find((c) => c.action === action)!.body);
    expect(res.status).toBe(500);
    expect(t.held).toEqual([]);
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });
});

describe('#13958 changes route', () => {
  it('takes the ingest quota before it opens its one context', async () => {
    expect((await put('changes', changesBody)).status).toBe(200);
    expect(t.log).toEqual([
      'redis:consume', 'redis:consume',
      'open:organization', 'select:devices', 'insert:device_change_log', 'close:organization',
    ]);
  });

  it('a batch over the quota opens no context', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    t.consumeAllowed = false;
    expect((await put('changes', changesBody)).status).toBe(429);
    expect(opens()).toEqual([]);
  });

  it('a failed insert still answers 500 with the count, after its context has closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    t.fail.set('insert:device_change_log', new Error('connection lost'));
    const res = await put('changes', changesBody);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to insert changes', count: 0 });
    expect(t.log.at(-1)).toBe('close:organization');
  });
});

describe('#13958 hardware route', () => {
  it('requests the group re-evaluation, the reinstall search and the warranty sync after its one context has committed', async () => {
    expect((await put('hardware', hardwareBody)).status).toBe(200);
    expect(t.log).toEqual([
      'open:organization', 'select:devices', 'select:device_hardware', 'write:hardware', 'close:organization',
      'enqueue:group-reevaluation', 'after-commit:reinstall-candidates', 'enqueue:warranty',
    ]);
  });

  it('a failed write answers 500 and enqueues nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    t.fail.set('write:hardware', new Error('write failed'));
    expect((await put('hardware', hardwareBody)).status).toBe(500);
    expect(t.log.filter((entry) => /^(enqueue|after-commit):/.test(entry))).toEqual([]);
  });
});

describe('#13958 peripheral events route', () => {
  it('peeks the budget, checks policies and stores in one context, then charges, publishes and audits', async () => {
    expect((await put('peripherals/events', { events: [event({ policyId: POLICY_ID })] })).status).toBe(200);
    expect(t.log).toEqual([
      'redis:peek',
      'open:organization', 'select:devices', 'select:peripheral_policies', 'insert:peripheral_events', 'close:organization',
      'redis:consume', 'publish', 'audit',
    ]);
  });

  it('a batch over what the budget has left looks up stored duplicates in the same context, and charges one row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    t.peek = { allowed: true, checked: true, rowsUsed: 19_999, bytesUsed: 0 };
    const res = await put('peripherals/events', { events: [event(), event({ eventId: 'evt-2' })] });
    expect(await res.json()).toMatchObject({ count: 1, dropped: 1 });
    expect(t.log.slice(0, 7)).toEqual([
      'redis:peek',
      'open:organization', 'select:devices', 'select:peripheral_events', 'insert:peripheral_events', 'close:organization',
      'redis:consume',
    ]);
    expect(vi.mocked(checkAndConsumeIngestQuota).mock.calls[0]![0]).toMatchObject({ scope: 'device', id: DEVICE_ID, rows: 1 });
  });

  it('a device over its budget opens no context', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    t.peek = { allowed: false, checked: true, rowsUsed: 20_000, bytesUsed: 0 };
    expect((await put('peripherals/events', { events: [event()] })).status).toBe(429);
    expect(opens()).toEqual([]);
  });

  it('a failed insert charges, publishes and audits nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    t.fail.set('insert:peripheral_events', new Error('write failed'));
    expect((await put('peripherals/events', { events: [event()] })).status).toBe(500);
    expect(checkAndConsumeIngestQuota).not.toHaveBeenCalled();
    expect(t.log.filter((entry) => entry === 'publish' || entry === 'audit')).toEqual([]);
  });
});

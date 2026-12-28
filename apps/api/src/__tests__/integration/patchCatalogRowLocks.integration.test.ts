/**
 * #13150 — agent patch reports and the shared `patches` catalog, on real Postgres.
 *
 * `patches` is one global row per (source, external_id). Every device that
 * reports the same update writes that row inside its own request transaction,
 * so the way the row is written decides whether a fleet patch run serialises or
 * deadlocks:
 *
 * (a) two reports carrying the same patches in opposite orders must both land:
 *     rows are written in sorted key order, so writers queue instead of
 *     waiting on each other in a cycle;
 * (b) a repeat report of unchanged patches must neither rewrite nor row-lock
 *     the catalog row (`ON CONFLICT DO UPDATE ... WHERE false` would still lock
 *     it), and must still link the device;
 * (c) a report that does change a catalog column still updates the row.
 *
 * The interleaving in (a) is forced, not left to chance: catalog enrichment runs
 * between rows, and a barrier there holds each report after its first row until
 * the other report has written its own first row. Before the fix that is a lock
 * cycle Postgres breaks with 40P01; after it, the second report queues behind
 * the first and the barrier times out.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/patchCatalogRowLocks.integration.test.ts
 */
import './setup';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { devices, devicePatches, patches, thirdPartyPackageCatalog } from '../../db/schema';
import { patchesRoutes } from '../../routes/agents/patches';

type EnrichInput = { title: string; vendor: string | null; severity: string | null; category?: string | null };

/**
 * Optional pause inside catalog enrichment, which the ingest loop awaits before
 * each catalog write. `null` = no pause.
 */
const gate = vi.hoisted(() => ({
  current: null as null | ((input: EnrichInput) => Promise<void>),
  /** When set, enrichment reports a curated catalog match with these values. */
  curated: null as null | { title: string; vendor: string; severity: string; category: string },
  /** The real catalog row id the curated match reports (the marker has a foreign key). */
  curatedId: null as null | string,
}));

vi.mock('../../services/thirdPartyEnrichment', () => ({
  enrichFromCatalog: vi.fn(async (input: EnrichInput) => {
    if (gate.current) await gate.current(input);
    if (gate.curated) return { ...gate.curated, matchedCatalogId: gate.curatedId };
    return {
      title: input.title,
      vendor: input.vendor,
      severity: input.severity,
      category: input.category ?? null,
      matchedCatalogId: null,
    };
  }),
}));

function agentRequestContext(orgId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    currentPartnerId: null,
  };
}

async function insertDevice(
  orgId: string,
  siteId: string,
  osType: 'windows' | 'macos' = 'windows',
): Promise<{ id: string; agentId: string }> {
  const agentId = `agent-13150-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId,
        hostname: `h-${agentId}`,
        osType,
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!row) throw new Error('insertDevice: no row');
    return { id: row.id, agentId };
  });
}

function mountRoutes(orgId: string, agentId: string): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { orgId, agentId, partnerId: null, role: 'agent' } as never);
    await next();
  });
  app.route('/agents', patchesRoutes);
  return app;
}

function request(app: Hono, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

/** One agent report, as agentAuthMiddleware passes it on: the route opens its own contexts (#13958). */
function report(orgId: string, agentId: string, path: string, body: unknown): Promise<Response> {
  const app = mountRoutes(orgId, agentId);
  return request(app, `/agents/${agentId}${path}`, body);
}

function uniqueKey(label: string): string {
  return `itest-13150-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function catalogRow(externalId: string) {
  const rows = await getTestDb().execute<{ id: string; xmin: string; updated_at: string; description: string | null }>(
    sql`SELECT id, xmin::text AS xmin, updated_at::text AS updated_at, description FROM patches WHERE external_id = ${externalId}`,
  );
  return rows[0] ?? null;
}

async function deviceIsLinked(deviceId: string, externalId: string): Promise<boolean> {
  const rows = await getTestDb()
    .select({ status: devicePatches.status })
    .from(devicePatches)
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .where(and(eq(devicePatches.deviceId, deviceId), eq(patches.externalId, externalId)));
  return rows.length === 1;
}

/**
 * 'acquired' when another report could write the catalog row right now.
 *
 * Probes with the lock a catalog UPDATE takes (`FOR NO KEY UPDATE`; it does not
 * touch key columns). The `device_patches` insert legitimately holds
 * `FOR KEY SHARE` on the row through its foreign key, which does not block
 * that UPDATE, so a stronger `FOR UPDATE` probe would report a lock no other
 * report ever waits on.
 */
async function probeRowLock(patchId: string): Promise<'acquired' | 'locked'> {
  try {
    await getTestDb().execute(sql`SELECT id FROM patches WHERE id = ${patchId} FOR NO KEY UPDATE NOWAIT`);
    return 'acquired';
  } catch (err) {
    const text = `${(err as Error).message} ${String((err as { cause?: unknown }).cause ?? '')}`;
    if (text.includes('could not obtain lock')) return 'locked';
    throw err;
  }
}


/** This device's own reported description and reboot flag for `externalId`. */
async function reportedOnDevice(deviceId: string, externalId: string) {
  const [row] = await getTestDb()
    .select({
      description: devicePatches.reportedDescription,
      requiresReboot: devicePatches.reportedRequiresReboot,
    })
    .from(devicePatches)
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .where(and(eq(devicePatches.deviceId, deviceId), eq(patches.externalId, externalId)));
  return row ?? null;
}
describe('agent patch reports — shared catalog row locks (real Postgres, #13150)', () => {
  beforeEach(() => {
    gate.current = null;
    gate.curated = null;
    gate.curatedId = null;
  });

  it('two reports with the same patches in opposite orders both land (no deadlock)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const devA = await insertDevice(orgId, env.site.id);
    const devB = await insertDevice(orgId, env.site.id);
    const keyX = uniqueKey('x');
    const keyY = uniqueKey('y');

    // Titles carry the reporting device, so the gate can tell the reports apart.
    const patch = (device: string, externalId: string) => ({
      name: `${device}|${externalId}`,
      source: 'third_party',
      externalId,
      packageId: externalId,
      version: '1.0.0',
    });

    // Each report pauses before its SECOND catalog write until the other report
    // has also reached its second write (or 3 s pass).
    const seen = new Map<string, number>();
    let arrived = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    gate.current = async (input) => {
      const device = input.title.split('|')[0]!;
      const count = (seen.get(device) ?? 0) + 1;
      seen.set(device, count);
      if (count !== 2) return;
      arrived++;
      if (arrived === 2) release();
      await Promise.race([bothArrived, new Promise((resolve) => setTimeout(resolve, 3000))]);
    };

    const results = await Promise.allSettled([
      report(orgId, devA.agentId, '/patches/pending', {
        source: 'third_party',
        patches: [patch('A', keyX), patch('A', keyY)],
      }),
      report(orgId, devB.agentId, '/patches/pending', {
        source: 'third_party',
        patches: [patch('B', keyY), patch('B', keyX)],
      }),
    ]);
    gate.current = null;

    const outcome = await Promise.all(results.map(async (r) =>
      r.status === 'fulfilled' ? `${r.value.status} ${r.value.status === 200 ? '' : await r.value.text()}`.trim() : `threw ${String(r.reason)}`,
    ));
    expect(outcome).toEqual(['200', '200']);
    for (const dev of [devA, devB]) {
      expect(await deviceIsLinked(dev.id, keyX)).toBe(true);
      expect(await deviceIsLinked(dev.id, keyY)).toBe(true);
    }
  }, 30_000);

  it('a repeat report of unchanged patches neither rewrites nor locks the catalog row, and still links the device', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const first = await insertDevice(orgId, env.site.id);
    const second = await insertDevice(orgId, env.site.id);
    const key = uniqueKey('same');
    const body = {
      source: 'third_party',
      patches: [{ name: 'Same Package', source: 'third_party', externalId: key, packageId: key, version: '1.0.0', description: 'unchanged' }],
    };

    expect((await report(orgId, first.agentId, '/patches/pending', body)).status).toBe(200);
    const before = await catalogRow(key);
    expect(before).not.toBeNull();

    // The second device reports the same, unchanged patch. An outer context,
    // which the route's own context joins, keeps the report's transaction open
    // after the handler returns, so the probe runs while it is uncommitted.
    let finishRequest!: () => void;
    const held = new Promise<void>((resolve) => { finishRequest = resolve; });
    let handlerDone!: (res: Response) => void;
    const handled = new Promise<Response>((resolve) => { handlerDone = resolve; });
    const app = mountRoutes(orgId, second.agentId);
    const request2 = withDbAccessContext(agentRequestContext(orgId), async () => {
      handlerDone(await request(app, `/agents/${second.agentId}/patches/pending`, body));
      await held;
    });

    const res = await handled;
    let lock: 'acquired' | 'locked';
    try {
      lock = await probeRowLock(before!.id);
    } finally {
      finishRequest();
      await request2;
    }

    expect(res.status).toBe(200);
    expect(lock).toBe('acquired');
    const after = await catalogRow(key);
    expect(after?.xmin).toBe(before!.xmin);
    expect(after?.updated_at).toBe(before!.updated_at);
    expect(await deviceIsLinked(second.id, key)).toBe(true);
  });

  it('a report that fails part way leaves the device and the catalog as they were, sweep included (#13958)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const [held, added, failing] = [uniqueKey('a-held'), uniqueKey('b-added'), uniqueKey('c-failing')];
    const patch = (key: string) => ({ name: key, source: 'third_party', externalId: key, packageId: key, version: '1.0.0' });
    expect((await report(orgId, dev.agentId, '/patches/pending', { source: 'third_party', patches: [patch(held)] })).status).toBe(200);

    // The next full scan no longer lists `held`, so its sweep marks it
    // missing; it stores `added`, then fails on the last entry.
    let reached = false;
    gate.current = async (input) => {
      if (input.title !== failing) return;
      reached = true;
      throw new Error('ingest failed');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await report(orgId, dev.agentId, '/patches/pending', { full: true, source: 'third_party', patches: [patch(added), patch(failing)] });
    gate.current = null;
    errors.mockRestore();

    expect(res.status).toBe(500);
    expect(reached).toBe(true);
    const rows = await getTestDb().select({ key: patches.externalId, status: devicePatches.status })
      .from(devicePatches).innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(eq(devicePatches.deviceId, dev.id));
    expect(rows).toEqual([{ key: held, status: 'pending' }]);
    expect(await catalogRow(added)).toBeNull();
  });

  it.each([
    ['pending', '/patches/pending'],
    ['installed', '/patches/installed'],
  ] as const)('a %s repeat report leaves the unchanged catalog row version alone', async (_label, path) => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const key = uniqueKey(_label);
    const row = { name: 'Repeat', source: 'third_party', externalId: key, packageId: key, version: '3.1.0' };
    const body = path === '/patches/pending'
      ? { source: 'third_party', patches: [row] }
      : { installed: [{ ...row, installedAt: '2026-01-05T00:00:00Z' }] };

    expect((await report(orgId, dev.agentId, path, body)).status).toBe(200);
    const before = await catalogRow(key);
    expect((await report(orgId, dev.agentId, path, body)).status).toBe(200);
    const after = await catalogRow(key);

    expect(after?.id).toBe(before?.id);
    expect(after?.xmin).toBe(before?.xmin);
    expect(await deviceIsLinked(dev.id, key)).toBe(true);
  });

  it('a changed description lands on the device row and leaves the shared row unwritten', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const key = uniqueKey('changed');
    const patch = (description: string) => ({
      source: 'third_party',
      patches: [{ name: 'Changing Package', source: 'third_party', externalId: key, packageId: key, version: '1.0.0', description }],
    });

    expect((await report(orgId, dev.agentId, '/patches/pending', patch('first text'))).status).toBe(200);
    const before = await catalogRow(key);
    expect((await report(orgId, dev.agentId, '/patches/pending', patch('second text'))).status).toBe(200);
    const after = await catalogRow(key);

    expect(after?.id).toBe(before?.id);
    // Per device: the shared row is neither written nor locked.
    expect(after?.description).toBeNull();
    expect(after?.xmin).toBe(before?.xmin);
    expect(await reportedOnDevice(dev.id, key)).toEqual({ description: 'second text', requiresReboot: null });
  });

  it('a changed reboot flag lands on the device row and leaves the shared row unwritten', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const key = uniqueKey('reboot');
    const patch = (requiresRestart: boolean) => ({
      source: 'third_party',
      patches: [{ name: 'Reboot Package', source: 'third_party', externalId: key, packageId: key, version: '1.0.0', requiresRestart }],
    });
    const requiresReboot = async () => {
      const rows = await getTestDb().execute<{ requires_reboot: boolean; xmin: string }>(
        sql`SELECT requires_reboot, xmin::text AS xmin FROM patches WHERE external_id = ${key}`,
      );
      return rows[0]!;
    };

    expect((await report(orgId, dev.agentId, '/patches/pending', patch(false))).status).toBe(200);
    const created = await requiresReboot();
    expect(created.requires_reboot).toBe(false);
    expect((await reportedOnDevice(dev.id, key))?.requiresReboot).toBe(false);

    expect((await report(orgId, dev.agentId, '/patches/pending', patch(true))).status).toBe(200);
    const changed = await requiresReboot();
    expect(changed.requires_reboot).toBe(false);
    expect(changed.xmin).toBe(created.xmin);
    expect((await reportedOnDevice(dev.id, key))?.requiresReboot).toBe(true);
    expect(await deviceIsLinked(dev.id, key)).toBe(true);
  });

  it('a curated catalog match fills classification through the guard, and a repeat writes nothing', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const key = uniqueKey('curated');
    const body = { source: 'third_party', patches: [{ name: 'Agent Title', source: 'third_party', externalId: key, packageId: key, version: '1.0.0' }] };
    const read = async () => {
      const rows = await getTestDb().execute<{ xmin: string; title: string; vendor: string | null; severity: string; category: string | null; curated_catalog_id: string | null }>(
        sql`SELECT xmin::text AS xmin, title, vendor, severity::text AS severity, category, curated_catalog_id FROM patches WHERE external_id = ${key}`,
      );
      return rows[0]!;
    };

    // Uncurated first: no classification.
    expect((await report(orgId, dev.agentId, '/patches/pending', body)).status).toBe(200);
    const plain = await read();
    expect(plain.severity).toBe('unknown');
    expect(plain.category).toBeNull();

    // Curated: rewrites identity, fills the unset classification, marks the row.
    const [entry] = await getTestDb()
      .insert(thirdPartyPackageCatalog)
      .values({ source: 'third_party', packageId: key, vendor: 'Curated Vendor', friendlyName: 'Curated Title' })
      .returning({ id: thirdPartyPackageCatalog.id });
    gate.curatedId = entry!.id;
    gate.curated = { title: 'Curated Title', vendor: 'Curated Vendor', severity: 'important', category: 'Security' };
    expect((await report(orgId, dev.agentId, '/patches/pending', body)).status).toBe(200);
    const curated = await read();
    expect(curated).toMatchObject({ title: 'Curated Title', vendor: 'Curated Vendor', severity: 'important', category: 'Security', curated_catalog_id: entry!.id });
    expect(curated.xmin).not.toBe(plain.xmin);

    // Same curated report again: nothing changes, nothing is written.
    expect((await report(orgId, dev.agentId, '/patches/pending', body)).status).toBe(200);
    expect((await read()).xmin).toBe(curated.xmin);

    // A different curated severity cannot move an already-set one: still no write.
    gate.curated = { ...gate.curated, severity: 'low' };
    expect((await report(orgId, dev.agentId, '/patches/pending', body)).status).toBe(200);
    const after = await read();
    expect(after.severity).toBe('important');
    expect(after.xmin).toBe(curated.xmin);
  });

  it.each([
    ['pending', '/patches/pending'],
    ['installed', '/patches/installed'],
  ] as const)('%s: the version lands on the device row only, a new os type is appended, and repeats write nothing', async (_label, path) => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const win = await insertDevice(orgId, env.site.id, 'windows');
    const mac = await insertDevice(orgId, env.site.id, 'macos');
    const key = uniqueKey(`fill-${_label}`);
    const body = (version?: string) => {
      const row = { name: 'Fill Package', source: 'third_party', externalId: key, packageId: key, ...(version ? { version } : {}) };
      return path === '/patches/pending' ? { source: 'third_party', patches: [row] } : { installed: [row] };
    };
    const read = async () => {
      const rows = await getTestDb().execute<{ xmin: string; version: string | null; os_types: string[] | null }>(
        sql`SELECT xmin::text AS xmin, version, os_types FROM patches WHERE external_id = ${key}`,
      );
      return rows[0]!;
    };

    expect((await report(orgId, win.agentId, path, body())).status).toBe(200);
    const created = await read();
    expect(created.version).toBeNull();

    expect((await report(orgId, win.agentId, path, body('4.2.0'))).status).toBe(200);
    const filled = await read();
    // The version is this device's report: its own row carries it, the shared
    // row is not written.
    expect(filled.version).toBeNull();
    expect(filled.xmin).toBe(created.xmin);
    const [winRow] = await getTestDb().execute<{ available_version: string | null; installed_version: string | null }>(
      sql`SELECT dp.available_version, dp.installed_version FROM device_patches dp
          JOIN patches p ON p.id = dp.patch_id WHERE p.external_id = ${key} AND dp.device_id = ${win.id}`,
    );
    expect(path === '/patches/pending' ? winRow?.available_version : winRow?.installed_version).toBe('4.2.0');

    expect((await report(orgId, mac.agentId, path, body('4.2.0'))).status).toBe(200);
    const appended = await read();
    expect(appended.os_types).toEqual(['windows', 'macos']);
    expect(appended.xmin).not.toBe(filled.xmin);

    expect((await report(orgId, win.agentId, path, body('4.2.0'))).status).toBe(200);
    expect((await report(orgId, mac.agentId, path, body('4.2.0'))).status).toBe(200);
    expect((await read()).xmin).toBe(appended.xmin);
    expect(await deviceIsLinked(mac.id, key)).toBe(true);
  });

  it('a key repeated in one report lands as one catalog row and one device link; the later copy wins', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const dup = uniqueKey('dup');
    const other = uniqueKey('other');
    const row = (externalId: string, description: string) =>
      ({ name: 'Dup', source: 'third_party', externalId, packageId: externalId, version: '1.0.0', description });

    for (const [first, second] of [['same', 'same'], ['first copy', 'second copy']] as const) {
      const res = await report(orgId, dev.agentId, '/patches/pending', {
        source: 'third_party',
        patches: [row(dup, first), row(other, 'x'), row(dup, second)],
      });
      expect(res.status).toBe(200);
      expect((await reportedOnDevice(dev.id, dup))?.description).toBe(second);
    }
    const links = await getTestDb()
      .select({ id: devicePatches.id })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(eq(devicePatches.deviceId, dev.id), eq(patches.externalId, dup)));
    expect(links).toHaveLength(1);
    expect(await deviceIsLinked(dev.id, other)).toBe(true);
  });
});

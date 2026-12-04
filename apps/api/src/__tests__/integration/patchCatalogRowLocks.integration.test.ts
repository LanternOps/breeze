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
import { devices, devicePatches, patches } from '../../db/schema';
import { patchesRoutes } from '../../routes/agents/patches';

type EnrichInput = { title: string; vendor: string | null; severity: string | null; category?: string | null };

/**
 * Optional pause inside catalog enrichment, which the ingest loop awaits before
 * each catalog write. `null` = no pause.
 */
const gate = vi.hoisted(() => ({
  current: null as null | ((input: EnrichInput) => Promise<void>),
}));

vi.mock('../../services/thirdPartyEnrichment', () => ({
  enrichFromCatalog: vi.fn(async (input: EnrichInput) => {
    if (gate.current) await gate.current(input);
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

async function insertDevice(orgId: string, siteId: string): Promise<{ id: string; agentId: string }> {
  const agentId = `agent-13150-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId,
        hostname: `h-${agentId}`,
        osType: 'windows',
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
    c.set('agent', { orgId, agentId, role: 'agent' } as never);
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

/** One agent request in its own request transaction, as agentAuthMiddleware runs it. */
function report(orgId: string, agentId: string, path: string, body: unknown): Promise<Response> {
  const app = mountRoutes(orgId, agentId);
  return withDbAccessContext(agentRequestContext(orgId), () => request(app, `/agents/${agentId}${path}`, body));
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

describe('agent patch reports — shared catalog row locks (real Postgres, #13150)', () => {
  beforeEach(() => {
    gate.current = null;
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

    // The second device reports the same, unchanged patch. Its request
    // transaction is held open after the handler returns, as the agent request
    // transaction is until the whole request commits.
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

  it('a report that changes a catalog column still updates the row', async () => {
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
    expect(after?.description).toBe('second text');
    expect(after?.xmin).not.toBe(before?.xmin);
    expect(Date.parse(after!.updated_at)).toBeGreaterThanOrEqual(Date.parse(before!.updated_at));
  });
});

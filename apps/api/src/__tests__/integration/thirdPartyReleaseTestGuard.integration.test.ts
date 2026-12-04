/**
 * #12962 — the manual AI release-test route (`POST /third-party-catalog/:id/test`)
 * on real Postgres: which existing `third_party_release_tests` rows block it,
 * which are settled, and that the run it starts lands its verdict.
 *
 * Real: the route, its DB reads and writes, the executor
 * (`executeWingetReleaseTest`) and the request transaction (the mocked
 * platform-admin middleware opens one around the handler, as the real
 * `authMiddleware` does). Doubles: the platform-admin + MFA gates (pass-through)
 * and the SSH/model runner `runWingetReleaseTest`, which a case can hold at a
 * barrier to keep a test "running".
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  runs: 0,
  barrier: null as null | Promise<void>,
}));

vi.mock('../../middleware/platformAdmin', async () => {
  const { withSystemDbAccessContext } = await import('../../db');
  return {
    platformAdminMiddleware: async (_c: unknown, next: () => Promise<void>) =>
      withSystemDbAccessContext(() => next()),
  };
});

vi.mock('../../middleware/auth', () => ({
  requireMfa: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

vi.mock('../../services/aiPatchTestRunner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiPatchTestRunner')>();
  return {
    ...actual,
    runWingetReleaseTest: async () => {
      h.runs += 1;
      if (h.barrier) await h.barrier;
      return { result: 'pass' as const, notes: 'fake runner', log: 'ok' };
    },
  };
});

import { thirdPartyPackageCatalog, thirdPartyReleaseTests } from '../../db/schema';
import { RELEASE_TEST_MAX_DURATION_MS } from '../../services/aiPatchTestRunner';
import { operationsRoutes } from '../../routes/thirdPartyCatalog/operations';
import { getTestDb } from './setup';

const createdCatalogIds: string[] = [];

async function seedCatalog(): Promise<string> {
  const [row] = await getTestDb()
    .insert(thirdPartyPackageCatalog)
    .values({
      source: 'third_party',
      packageId: `Test.Pkg${randomUUID().slice(0, 8)}`,
      vendor: 'Test',
      friendlyName: 'Test package',
      breezeTested: true,
    })
    .returning({ id: thirdPartyPackageCatalog.id });
  createdCatalogIds.push(row!.id);
  return row!.id;
}

async function seedTest(catalogId: string, version: string, status: 'queued' | 'running', startedAgoMs?: number) {
  const [row] = await getTestDb()
    .insert(thirdPartyReleaseTests)
    .values({
      catalogId,
      version,
      status,
      startedAt: startedAgoMs === undefined ? null : new Date(Date.now() - startedAgoMs),
    })
    .returning({ id: thirdPartyReleaseTests.id });
  return row!.id;
}

async function readTest(id: string) {
  const [row] = await getTestDb().select().from(thirdPartyReleaseTests).where(eq(thirdPartyReleaseTests.id, id));
  return row!;
}

async function waitForCompleted(id: string) {
  for (let i = 0; i < 100; i += 1) {
    const row = await readTest(id);
    if (row.status === 'completed') return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  return readTest(id);
}

function app() {
  const a = new Hono();
  a.route('/third-party-catalog', operationsRoutes);
  return a;
}

function trigger(catalogId: string, version: string) {
  return app().request(`/third-party-catalog/${catalogId}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version }),
  });
}

describe('POST /third-party-catalog/:id/test — release-test guard (#12962)', () => {
  beforeEach(() => {
    h.runs = 0;
    h.barrier = null;
  });

  afterEach(async () => {
    if (createdCatalogIds.length > 0) {
      await getTestDb()
        .delete(thirdPartyPackageCatalog)
        .where(inArray(thirdPartyPackageCatalog.id, createdCatalogIds.splice(0)));
    }
  });

  it('runs the test and lands its verdict on the row and the catalog entry', async () => {
    const catalogId = await seedCatalog();

    const res = await trigger(catalogId, '2.0');
    expect(res.status).toBe(202);
    const { testId } = (await res.json()) as { testId: string };

    const row = await waitForCompleted(testId);
    expect(row).toMatchObject({ status: 'completed', result: 'pass', version: '2.0' });
    const [catalog] = await getTestDb()
      .select()
      .from(thirdPartyPackageCatalog)
      .where(eq(thirdPartyPackageCatalog.id, catalogId));
    expect(catalog).toMatchObject({ lastTestedVersion: '2.0', lastTestedResult: 'pass' });
  });

  it('a queued row for another version does not block; it is settled with a reason', async () => {
    const catalogId = await seedCatalog();
    const queuedId = await seedTest(catalogId, '1.0', 'queued');

    const res = await trigger(catalogId, '2.0');
    expect(res.status).toBe(202);
    const { testId } = (await res.json()) as { testId: string };
    expect(testId).not.toBe(queuedId);

    const settled = await readTest(queuedId);
    expect(settled.status).toBe('completed');
    expect(settled.result).toBe('inconclusive');
    expect(settled.completedAt).not.toBeNull();
    expect(settled.log).toMatch(/never started/i);
    expect((await waitForCompleted(testId)).result).toBe('pass');
  });

  it('a queued row for the same version does not block; that version is run', async () => {
    const catalogId = await seedCatalog();
    const queuedId = await seedTest(catalogId, '2.0', 'queued');

    const res = await trigger(catalogId, '2.0');
    expect(res.status).toBe(202);
    const { testId } = (await res.json()) as { testId: string };
    // UNIQUE (catalog_id, version): the same row is re-claimed and run.
    expect(testId).toBe(queuedId);
    expect(await waitForCompleted(testId)).toMatchObject({ status: 'completed', result: 'pass' });
    expect(h.runs).toBe(1);
  });

  it('a running row older than the maximum duration does not block; it is settled with a reason', async () => {
    const catalogId = await seedCatalog();
    const staleId = await seedTest(catalogId, '1.0', 'running', RELEASE_TEST_MAX_DURATION_MS + 60_000);

    const res = await trigger(catalogId, '2.0');
    expect(res.status).toBe(202);

    const settled = await readTest(staleId);
    expect(settled.status).toBe('completed');
    expect(settled.result).toBe('inconclusive');
    expect(settled.log).toMatch(/maximum duration/i);
  });

  it('a running row younger than the maximum duration still answers 409', async () => {
    const catalogId = await seedCatalog();
    const freshId = await seedTest(catalogId, '1.0', 'running', RELEASE_TEST_MAX_DURATION_MS - 60_000);

    const res = await trigger(catalogId, '2.0');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'test already in progress', testId: freshId });
    expect((await readTest(freshId)).status).toBe('running');
    expect(h.runs).toBe(0);
  });

  it('a test the route started blocks a second request while it runs', async () => {
    const catalogId = await seedCatalog();
    let release!: () => void;
    h.barrier = new Promise<void>((r) => { release = r; });

    const first = await trigger(catalogId, '2.0');
    expect(first.status).toBe(202);
    const { testId } = (await first.json()) as { testId: string };

    const second = await trigger(catalogId, '3.0');
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'test already in progress', testId });

    release();
    expect((await waitForCompleted(testId)).result).toBe('pass');
  });

  it('two concurrent requests for the same version: one runs, one gets 409', async () => {
    const catalogId = await seedCatalog();
    let release!: () => void;
    h.barrier = new Promise<void>((r) => { release = r; });

    const [a, b] = await Promise.all([trigger(catalogId, '2.0'), trigger(catalogId, '2.0')]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);

    release();
    const winner = (await (a.status === 202 ? a : b).json()) as { testId: string };
    expect((await waitForCompleted(winner.testId)).result).toBe('pass');
    expect(h.runs).toBe(1);
  });

  it('a completed version can be re-tested', async () => {
    const catalogId = await seedCatalog();
    const first = await trigger(catalogId, '2.0');
    const { testId } = (await first.json()) as { testId: string };
    await waitForCompleted(testId);

    const again = await trigger(catalogId, '2.0');
    expect(again.status).toBe(202);
    expect(((await again.json()) as { testId: string }).testId).toBe(testId);
    expect(await waitForCompleted(testId)).toMatchObject({ status: 'completed', result: 'pass' });
    expect(h.runs).toBe(2);
  });
});

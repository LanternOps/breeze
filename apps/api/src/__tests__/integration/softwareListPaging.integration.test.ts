/**
 * The pages of the software lists together hold every row exactly once
 * (#14905). Rows with the same time or name have no order of their own: only
 * the id as the last key keeps one page from repeating a row of another. The
 * mocked route tests ignore ORDER BY and WHERE, so this runs on real Postgres.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { inArray } from 'drizzle-orm';

let caller: { partnerId: string; orgIds: string[] } | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!caller) return c.json({ error: 'Unauthorized' }, 401);
      const { partnerId, orgIds } = caller;
      c.set('auth', {
        scope: 'partner',
        partnerId,
        orgId: null,
        accessibleOrgIds: orgIds,
        canAccessOrg: (id: string) => orgIds.includes(id),
        orgCondition: (column: any) => inArray(column, orgIds),
        user: { id: null, email: 'integration@test' },
      });
      return withDbAccessContext({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: orgIds,
        accessiblePartnerIds: [partnerId],
        currentPartnerId: partnerId,
        userId: null,
      }, () => next());
    },
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

import { getTestDb } from './setup';
import { withSystemDbAccessContext } from '../../db';
import { softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { softwareRoutes } from '../../routes/software';
import { listFleetDeploymentRequests } from '../../services/fleetDeploymentRequests';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const ROWS = 60;
const PAGE = 7;
const SAME_TIME = new Date('2026-03-01T10:00:00.000Z');

let orgId: string;
let otherOrgId: string;
let versionId: string;

async function get(path: string, params: Record<string, string>) {
  const app = new Hono();
  app.route('/software', softwareRoutes);
  const res = await app.request(`/software${path}?${new URLSearchParams(params)}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as {
    data: Array<{ id: string; name: string }>;
    pagination: { total: number };
    categories?: string[];
  };
}

/** The ids of every page, first to last. */
async function allPages(read: (page: number) => Promise<{ ids: string[]; total: number }>): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= Math.ceil(ROWS / PAGE); page += 1) {
    const answer = await read(page);
    expect(answer.total).toBe(ROWS);
    ids.push(...answer.ids);
  }
  return ids;
}

const deployment = (name: string, extra: Partial<typeof softwareDeployments.$inferInsert> = {}) => ({
  orgId,
  name,
  softwareVersionId: versionId,
  deploymentType: 'install' as const,
  targetType: 'devices' as const,
  scheduleType: 'immediate' as const,
  createdAt: SAME_TIME,
  ...extra,
});

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  const partnerId = (await createPartner()).id;
  orgId = (await createOrganization({ partnerId })).id;
  otherOrgId = (await createOrganization({ partnerId })).id;
  caller = { partnerId, orgIds: [orgId, otherOrgId] };
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId: otherOrgId, name: 'paging fixture' }).returning({ id: softwareCatalog.id });
  const [version] = await getTestDb().insert(softwareVersions)
    .values({ catalogId: catalog!.id, version: '1' }).returning({ id: softwareVersions.id });
  versionId = version!.id;
});

describe('every row exactly once over all pages', () => {
  runDb('deployments created at the same time', async () => {
    const stored = await getTestDb().insert(softwareDeployments)
      .values(Array.from({ length: ROWS }, () => deployment('same')))
      .returning({ id: softwareDeployments.id });
    const seen = await allPages(async (page) => {
      const answer = await get('/deployments', { orgId, page: String(page), limit: String(PAGE) });
      return { ids: answer.data.map((row) => row.id), total: answer.pagination.total };
    });
    expect(seen).toEqual(stored.map((row) => row.id).sort().reverse());
  });

  runDb('packages of the library with the same name', async () => {
    const stored = await getTestDb().insert(softwareCatalog)
      .values(Array.from({ length: ROWS }, () => ({ orgId, name: 'Same Name' })))
      .returning({ id: softwareCatalog.id });
    const seen = await allPages(async (page) => {
      const answer = await get('/catalog', { orgId, page: String(page), limit: String(PAGE) });
      return { ids: answer.data.map((row) => row.id), total: answer.pagination.total };
    });
    expect(seen).toEqual(stored.map((row) => row.id).sort());
  });

  runDb('fleet requests made at the same time', async () => {
    const requestIds = Array.from({ length: ROWS }, () => crypto.randomUUID());
    await getTestDb().insert(softwareDeployments).values(requestIds.flatMap((requestId) => [
      deployment('same', { requestId }),
      deployment('same', { requestId, orgId: otherOrgId }),
    ]));
    const auth = {
      orgCondition: (column: typeof softwareDeployments.orgId) => inArray(column, [orgId, otherOrgId]),
    } as unknown as AuthContext;
    const seen = await allPages(async (page) => {
      const answer = await withSystemDbAccessContext(() => listFleetDeploymentRequests({ auth, page, limit: PAGE }));
      return { ids: answer.data.map((row) => row.requestId), total: answer.pagination.total };
    });
    expect(seen).toEqual([...requestIds].sort().reverse());
  });
});

describe('what the routes hand to the queries', () => {
  runDb('GET /deployments filters by status, kind of schedule and period', async () => {
    await getTestDb().insert(softwareDeployments).values([
      deployment('now'),
      deployment('later', { scheduleType: 'scheduled' }),
      deployment('window', { scheduleType: 'maintenance', createdAt: new Date('2026-04-01T10:00:00.000Z') }),
    ]);
    const names = async (params: Record<string, string>) => {
      const answer = await get('/deployments', { orgId, ...params });
      expect(answer.pagination.total).toBe(answer.data.length);
      return answer.data.map((row) => row.name).sort();
    };
    expect(await names({})).toEqual(['later', 'now', 'window']);
    expect(await names({ scheduleType: 'scheduled' })).toEqual(['later']);
    expect(await names({ createdFrom: '2026-03-15T00:00:00.000Z' })).toEqual(['window']);
    expect(await names({ createdBefore: '2026-03-15T00:00:00.000Z' })).toEqual(['later', 'now']);
    expect(await names({ status: 'pending' })).toEqual(['later', 'now', 'window']);
    expect(await names({ status: 'failed' })).toEqual([]);
  });

  runDb('GET /catalog offers the categories of the organization that was asked for', async () => {
    await getTestDb().insert(softwareCatalog).values([
      { orgId, name: 'A', category: 'browser' },
      { orgId: otherOrgId, name: 'B', category: 'security' },
    ]);
    // The caller may read both organizations.
    expect((await get('/catalog', { orgId, includeCategories: 'true' })).categories).toEqual(['browser']);
    expect((await get('/catalog', { orgId: otherOrgId, includeCategories: 'true' })).categories).toEqual(['security']);
  });
});

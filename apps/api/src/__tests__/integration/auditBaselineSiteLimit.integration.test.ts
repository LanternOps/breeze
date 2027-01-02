/**
 * Audit baselines and a caller limited to one site, against real Postgres as
 * breeze_app (RLS enforced) and with the real sign-in middleware.
 *
 * A baseline belongs to the whole organization, so changing one needs a caller
 * without a site limit. `GET /audit-baselines/compliance` counts the devices
 * whose results the caller can open through `GET /audit-baselines/devices/:id`.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/auditBaselineSiteLimit.integration.test.ts
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';

vi.mock('../../jobs/auditBaselineJobs', () => ({ enqueueAuditDriftEvaluation: vi.fn(async () => undefined) }));

import { auditBaselineApplyApprovals, auditBaselineResults, auditBaselines, organizationUsers } from '../../db/schema';
import { enqueueAuditDriftEvaluation } from '../../jobs/auditBaselineJobs';
import { auditBaselineRoutes } from '../../routes/auditBaselines';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { getTestDb } from './setup';
import { createDevice, createSite, setupTestEnvironment } from './db-utils';

const app = new Hono().route('/audit-baselines', auditBaselineRoutes);

async function seed(limited: boolean) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const testDb = getTestDb();
  if (limited) {
    await testDb.update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgId)));
  }
  const otherSite = await createSite({ orgId });
  const mine = await createDevice({ orgId, siteId: env.site.id });
  const mineToo = await createDevice({ orgId, siteId: env.site.id });
  const other = await createDevice({ orgId, siteId: otherSite.id });
  const [active, spare] = await testDb.insert(auditBaselines).values([
    { orgId, name: 'Active', osType: 'windows', profile: 'cis_l1', settings: { a: 'b' }, isActive: true },
    { orgId, name: 'Spare', osType: 'windows', profile: 'cis_l2', settings: { a: 'c' }, isActive: false },
  ]).returning();
  const result = (deviceId: string, baselineId: string, compliant: boolean, score: number, minutesAgo = 0) => ({
    orgId, deviceId, baselineId, compliant, score, deviations: [], checkedAt: new Date(Date.now() - minutesAgo * 60_000),
  });
  await testDb.insert(auditBaselineResults).values([
    result(mine.id, active!.id, false, 10, 60),
    result(mine.id, active!.id, true, 100),
    result(mine.id, spare!.id, false, 40),
    result(mineToo.id, active!.id, false, 50),
    result(other.id, active!.id, false, 0),
  ]);
  const request = (path: string, body?: unknown) => app.request(`/audit-baselines${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const stored = () => testDb.select().from(auditBaselines).where(eq(auditBaselines.orgId, orgId)).orderBy(auditBaselines.name);
  return { request, stored, testDb, orgId, active: active!, spare: spare!, devices: [mine.id, mineToo.id, other.id], mine, other };
}

/** What the caller gets by opening each device's results one by one. */
async function listed(s: Awaited<ReturnType<typeof seed>>) {
  const rows: Array<{ baselineId: string; compliant: boolean; score: number }> = [];
  for (const id of s.devices) {
    const res = await s.request(`/devices/${id}`);
    if (res.status === 200) rows.push(...(await res.json()).baselines);
  }
  return rows;
}

describe('audit baselines for a caller limited to one site (real Postgres)', () => {
  beforeEach(() => { vi.mocked(enqueueAuditDriftEvaluation).mockClear(); });

  it.each([
    ['create', () => ({ name: 'New', osType: 'windows', profile: 'cis_l1' })],
    ['switch on', (s: any) => ({ id: s.spare.id, isActive: true })],
    ['switch off', (s: any) => ({ id: s.active.id, isActive: false })],
    ['edit', (s: any) => ({ id: s.active.id, name: 'Changed' })],
  ])('is refused, and nothing changes: %s', async (_label, body) => {
    const s = await seed(true);
    const before = await s.stored();

    const res = await s.request('', body(s));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(await s.stored()).toEqual(before);
    expect(enqueueAuditDriftEvaluation).not.toHaveBeenCalled();
  });

  it('a caller without a limit creates, switches and edits', async () => {
    const s = await seed(false);
    expect((await s.request('', { id: s.spare.id, isActive: true })).status).toBe(200);
    expect((await s.request('', { id: s.active.id, name: 'Changed' })).status).toBe(200);
    expect((await s.request('', { name: 'New', osType: 'linux', profile: 'cis_l1' })).status).toBe(201);
    expect((await s.stored()).map((b) => [b.name, b.isActive])).toEqual([['Changed', false], ['New', true], ['Spare', true]]);
  });

  it.each([[true, 3], [false, 4]])('the compliance numbers equal the rows the caller can list (limited: %s)', async (limited, total) => {
    const s = await seed(limited);
    const rows = await listed(s);
    expect(rows).toHaveLength(total);

    const body = await (await s.request('/compliance')).json();

    expect(body).toMatchObject({
      totalDevices: rows.length,
      compliant: rows.filter((r) => r.compliant).length,
      nonCompliant: rows.filter((r) => !r.compliant).length,
      averageScore: Math.round(rows.reduce((sum, r) => sum + r.score, 0) / rows.length),
    });
    for (const id of [s.active.id, s.spare.id]) {
      expect(body.baselines.find((b: any) => b.baselineId === id).total).toBe(rows.filter((r) => r.baselineId === id).length);
    }
  });

  it('the list says whether the caller may change baselines', async () => {
    expect((await (await (await seed(true)).request('')).json()).canManage).toBe(false);
    expect((await (await (await seed(false)).request('')).json()).canManage).toBe(true);
  });

  it('an apply request is checked against the sites of the devices it names', async () => {
    const s = await seed(true);
    const ask = (deviceIds: string[]) => s.request('/apply-requests', { baselineId: s.active.id, deviceIds });

    expect((await ask([s.mine.id, s.other.id])).status).toBe(403);
    expect(await s.testDb.select().from(auditBaselineApplyApprovals).where(eq(auditBaselineApplyApprovals.orgId, s.orgId))).toEqual([]);
    expect((await ask([s.mine.id])).status).toBe(201);
  });
});

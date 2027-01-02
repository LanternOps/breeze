/**
 * The compliance summary (GET /audit-baselines/compliance) and the assistant's `compliance` action count the
 * newest stored result of each device and baseline, against real Postgres as breeze_app (RLS enforced) and with
 * the real sign-in middleware. Each answer is compared whole with one worked out here from every stored row.
 *
 * Run: see auditBaselineSiteLimit.integration.test.ts.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { auditBaselineResults, auditBaselines, devices, organizationUsers } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { auditBaselineRoutes } from '../../routes/auditBaselines';
import { aiTools } from '../../services/aiTools';
import { getTestDb } from './setup';
import { createDevice, createOrganization, createPartner, createSite, setupTestEnvironment } from './db-utils';

const app = new Hono().route('/audit-baselines', auditBaselineRoutes)
  .get('/tool', authMiddleware, async (c) => c.json(JSON.parse(
    await aiTools.get('manage_audit_baselines')!.handler({ action: 'compliance', ...c.req.query() }, c.get('auth')),
  )));

type Stored = Awaited<ReturnType<typeof storedRows>>[number];
const storedRows = () => getTestDb()
  .select({ result: auditBaselineResults, name: auditBaselines.name, osType: auditBaselines.osType, device: devices })
  .from(auditBaselineResults)
  .innerJoin(auditBaselines, eq(auditBaselines.id, auditBaselineResults.baselineId))
  .innerJoin(devices, eq(devices.id, auditBaselineResults.deviceId));

const pair = (row: Stored) => `${row.result.deviceId}:${row.result.baselineId}`;
const average = (rows: Stored[]) => rows.length ? Math.round(rows.reduce((sum, r) => sum + r.result.score, 0) / rows.length) : 0;
const counts = (rows: Stored[]) => {
  const compliant = rows.filter((r) => r.result.compliant).length;
  return { compliant, nonCompliant: rows.length - compliant, averageScore: average(rows) };
};

/** The newest row per device and baseline, newest first; the higher id wins a tie. */
async function newest(keep: (row: Stored) => boolean) {
  const rows = (await storedRows()).filter(keep).sort((a, b) =>
    b.result.checkedAt.getTime() - a.result.checkedAt.getTime() || (a.result.id < b.result.id ? 1 : -1));
  const first = new Map<string, Stored>();
  for (const row of rows) if (!first.has(pair(row))) first.set(pair(row), row);
  return [...first.values()];
}

const perBaseline = (rows: Stored[]) => [...new Set(rows.map((r) => r.result.baselineId))].map((baselineId) => {
  const own = rows.filter((r) => r.result.baselineId === baselineId);
  return { baselineId, baselineName: own[0]!.name, osType: own[0]!.osType, total: own.length, ...counts(own) };
});
const routeAnswer = (rows: Stored[]) => ({ totalDevices: rows.length, ...counts(rows), baselines: perBaseline(rows) });
const toolAnswer = (rows: Stored[]) => {
  const byPair = [...rows].sort((a, b) => (pair(a) < pair(b) ? -1 : 1));
  return { results: rows.length, devices: new Set(rows.map((r) => r.result.deviceId)).size, ...counts(rows), baselines: perBaseline(byPair) };
};

async function seed(scope: 'organization' | 'partner' = 'organization') {
  const env = await setupTestEnvironment({ scope });
  const testDb = getTestDb();
  const orgId = env.organization.id;
  const sibling = await createOrganization({ partnerId: env.partner.id });
  const foreign = await createOrganization({ partnerId: (await createPartner()).id });
  const empty = await createOrganization({ partnerId: env.partner.id });
  const site2 = await createSite({ orgId });
  const siblingSite = await createSite({ orgId: sibling.id });
  const foreignSite = await createSite({ orgId: foreign.id });

  const baseline = async (org: string, name: string, osType: string, isActive: boolean) => (await testDb.insert(auditBaselines)
    .values({ orgId: org, name, osType, profile: 'custom', settings: { a: 'b' }, isActive }).returning())[0]!.id;
  const windows = await baseline(orgId, 'Windows', 'windows', true);
  const inactive = await baseline(orgId, 'Windows old', 'windows', false);
  const linux = await baseline(orgId, 'Linux', 'linux', true);
  const deleted = await baseline(orgId, 'Deleted', 'windows', false);
  const siblingBaseline = await baseline(sibling.id, 'Sibling', 'windows', true);
  const foreignBaseline = await baseline(foreign.id, 'Foreign', 'windows', true);

  const add = (siteId: string, org = orgId) => createDevice({ orgId: org, siteId }).then((d) => d.id);
  const [first, second, tied, moved, retired, gone] = [
    await add(env.site.id), await add(site2.id), await add(env.site.id), await add(env.site.id), await add(env.site.id), await add(env.site.id),
  ];
  const siblingDevice = await add(siblingSite.id, sibling.id);
  const foreignDevice = await add(foreignSite.id, foreign.id);
  await testDb.update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, retired));

  const result = (org: string, deviceId: string, baselineId: string, compliant: boolean, score: number, at: string, id?: string) => ({
    ...(id ? { id } : {}), orgId: org, deviceId, baselineId, compliant, score, checkedAt: new Date(at),
    deviations: compliant ? [] : [{ setting: 'a', expected: 'b', actual: 'c', reason: 'mismatch' }],
  });
  const tieId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  await testDb.insert(auditBaselineResults).values([
    // The newest row is stored first, last and in the middle.
    result(orgId, first, windows, true, 100, '2026-12-02T00:00:00Z'),
    result(orgId, first, windows, false, 40, '2026-12-01T00:00:00Z'),
    result(orgId, second, windows, true, 90, '2026-12-01T00:00:00Z'),
    result(orgId, second, windows, false, 30, '2026-12-03T00:00:00Z'),
    result(orgId, first, inactive, false, 10, '2026-11-01T00:00:00Z'),
    result(orgId, first, deleted, false, 1, '2026-12-06T00:00:00Z'),
    result(orgId, second, linux, true, 99, '2026-12-04T00:00:00Z'),
    result(orgId, retired, windows, false, 55, '2026-09-01T00:00:00Z'),
    result(orgId, gone, windows, false, 2, '2026-12-05T00:00:00Z'),
    result(orgId, moved, windows, false, 20, '2026-12-01T12:00:00Z'),
    // One instant, three verdicts: the highest id is neither first nor last.
    result(orgId, tied, windows, false, 5, '2026-12-01T06:00:00Z', tieId(1)),
    result(orgId, tied, windows, true, 77, '2026-12-01T06:00:00Z', tieId(3)),
    result(orgId, tied, windows, false, 6, '2026-12-01T06:00:00Z', tieId(2)),
    result(sibling.id, siblingDevice, siblingBaseline, true, 80, '2026-12-07T00:00:00Z'),
    result(foreign.id, foreignDevice, foreignBaseline, false, 7, '2026-12-08T00:00:00Z'),
  ]);

  const get = async (path: string) => {
    const res = await app.request(path, { headers: { Authorization: `Bearer ${env.token}` } });
    return { status: res.status, body: await res.json() };
  };
  return {
    env, testDb, orgId, sibling: sibling.id, siblingSite: siblingSite.id, foreign: foreign.id, empty: empty.id, site2: site2.id,
    windows, inactive, linux, deleted, first, second, tied, moved, retired, gone, get,
    async check(query: string, total: number, keep: (row: Stored) => boolean, keepTool = keep) {
      const route = await newest(keep);
      const body = (await get(`/audit-baselines/compliance?${query}`)).body;
      expect(JSON.stringify(body), `route ${query}`).toBe(JSON.stringify(routeAnswer(route)));
      expect(body.totalDevices).toBe(total);
      expect((await get(`/tool?${query}`)).body, `tool ${query}`).toEqual(toolAnswer(await newest(keepTool)));
      return body;
    },
  };
}

describe('the newest audit baseline result per device and baseline (real Postgres)', () => {
  let s: Awaited<ReturnType<typeof seed>>;
  const own = (row: Stored) => row.result.orgId === s.orgId;

  describe('for an organization user', () => {
    beforeEach(async () => { s = await seed(); });

    it('counts ties, retired devices, inactive baselines and several baselines per device, in the order of the newest result', async () => {
      const body = await s.check('', 9, own);
      expect(body.baselines.map((b: { baselineName: string }) => b.baselineName)).toEqual(['Deleted', 'Windows', 'Linux', 'Windows old']);
      expect(body.baselines[1]).toMatchObject({ total: 6, compliant: 2, nonCompliant: 4, averageScore: Math.round((100 + 30 + 77 + 20 + 55 + 2) / 6) });
    });

    it('filters by baseline and by OS', async () => {
      await s.check(`baselineId=${s.windows}`, 6, (r) => own(r) && r.result.baselineId === s.windows);
      await s.check(`baselineId=${s.inactive}`, 1, (r) => own(r) && r.result.baselineId === s.inactive);
      await s.check('osType=linux', 1, (r) => own(r) && r.osType === 'linux');
      await s.check('osType=windows', 8, (r) => own(r) && r.osType === 'windows');
      await s.check(`baselineId=${s.windows}&osType=linux`, 0, () => false);
    });

    it('limits a caller to their sites', async () => {
      await s.testDb.update(organizationUsers).set({ siteIds: [s.site2] }).where(eq(organizationUsers.userId, s.env.user.id));
      await s.check('', 2, (r) => own(r) && r.device.siteId === s.site2);
    });

    it('leaves out a deleted baseline and a deleted device', async () => {
      await s.testDb.delete(auditBaselines).where(eq(auditBaselines.id, s.deleted));
      await s.testDb.delete(auditBaselineResults).where(eq(auditBaselineResults.deviceId, s.gone));
      await s.testDb.delete(devices).where(eq(devices.id, s.gone));
      await s.check('', 7, own);
    });

    it('counts a result whose device is in another organization on the page, and not in the tool', async () => {
      await s.testDb.update(devices).set({ orgId: s.sibling, siteId: s.siblingSite }).where(eq(devices.id, s.moved));
      await s.testDb.update(auditBaselineResults).set({ orgId: s.orgId }).where(eq(auditBaselineResults.deviceId, s.moved));
      await s.check('', 9, own, (r) => own(r) && r.device.orgId === s.orgId);
    });
  });

  describe('for a partner user', () => {
    beforeEach(async () => { s = await seed('partner'); });

    it('reads one organization, all of their own, an empty one, and never another partner\'s', async () => {
      await s.check(`orgId=${s.orgId}`, 9, own);
      await s.check(`orgId=${s.sibling}`, 1, (r) => r.result.orgId === s.sibling);
      await s.check('', 10, (r) => r.result.orgId !== s.foreign);
      await s.check(`orgId=${s.empty}`, 0, () => false);
      expect((await s.get(`/audit-baselines/compliance?orgId=${s.foreign}`)).status).toBe(403);
      expect((await s.get(`/tool?orgId=${s.foreign}`)).body.code).toBe('NOT_FOUND');
    });

    it('counts a moved device in its new organization', async () => {
      // The database moves the results with the device.
      await s.testDb.update(devices).set({ orgId: s.sibling, siteId: s.siblingSite }).where(eq(devices.id, s.moved));
      await s.check(`orgId=${s.orgId}`, 8, own);
      await s.check(`orgId=${s.sibling}`, 2, (r) => r.result.orgId === s.sibling);
    });
  });
});

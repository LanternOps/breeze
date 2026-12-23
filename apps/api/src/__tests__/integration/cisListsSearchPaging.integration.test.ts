/**
 * The three CIS lists search and page on the server: rows and total share one
 * condition, and the caller's organization and sites stay on both. Real router,
 * real Postgres as breeze_app.
 */
import './setup';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { cisBaselineResults, cisBaselines, cisRemediationActions, devices, organizationUsers } from '../../db/schema';
import { cisHardeningRoutes } from '../../routes/cisHardening';
import { clearPermissionCache } from '../../services/permissions';
import { getTestDb } from './setup';
import { createDevice, createSite, setupTestEnvironment } from './db-utils';

const app = new Hono().route('/api/v1/cis', cisHardeningRoutes);

async function seed() {
  const testDb = getTestDb();
  const env = await setupTestEnvironment({ scope: 'organization' });
  const other = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const branch = await createSite({ orgId, name: 'Branch' });
  const baseline = async (owner: string, name: string) =>
    (await testDb.insert(cisBaselines).values({ orgId: owner, name, osType: 'windows', benchmarkVersion: '1', level: 'l1' }).returning())[0]!;
  const servers = await baseline(orgId, 'Servers 100%_L1');
  const desktops = await baseline(orgId, 'Desktops 100 L1');
  const foreign = await baseline(other.organization.id, 'Servers 100%_L1');

  const device = async (hostname: string, owner: string, siteId: string, displayName?: string) => {
    const { id } = await createDevice({ orgId: owner, siteId, hostname });
    if (displayName) await testDb.update(devices).set({ displayName }).where(eq(devices.id, id));
    return id;
  };
  const alpha = await device('ALPHA-01', orgId, env.site.id, 'Front desk');
  const beta = await device('beta_02', orgId, branch.id);
  const betaX = await device('betaX02', orgId, env.site.id);
  const foreignDevice = await device('ALPHA-01', other.organization.id, other.site.id);

  const at = new Date('2026-03-01T00:00:00.000Z');
  // The best score is the newest result, so the two orders differ; the two
  // equal scores share a time as well, so only the id can order them.
  const newer = new Date('2026-03-02T00:00:00.000Z');
  const result = (owner: string, deviceId: string, baselineId: string, score: number) => ({
    orgId: owner, deviceId, baselineId, checkedAt: score === 90 ? newer : at, totalChecks: 10, passedChecks: score / 10,
    failedChecks: 10 - score / 10, score, findings: [], summary: {},
  });
  await testDb.insert(cisBaselineResults).values([
    result(orgId, alpha, servers.id, 90),
    result(orgId, beta, servers.id, 40),
    result(orgId, betaX, desktops.id, 40),
    result(other.organization.id, foreignDevice, foreign.id, 10),
  ]);
  const action = (owner: string, deviceId: string, baselineId: string | null, checkId: string) => ({
    orgId: owner, deviceId, baselineId, checkId, action: 'apply', status: 'pending_approval' as const, createdAt: at,
  });
  await testDb.insert(cisRemediationActions).values([
    action(orgId, alpha, servers.id, '1.1.1'),
    action(orgId, beta, servers.id, '2.2.2'),
    action(orgId, betaX, null, '1.1.10'),
    action(other.organization.id, foreignDevice, foreign.id, '1.1.1'),
  ]);

  const get = async (path: string) => {
    const res = await app.request(`/api/v1/cis${path}`, { headers: { Authorization: `Bearer ${env.token}` } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const limitToMainSite = async () => {
    await testDb.update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgId)));
    await clearPermissionCache(env.user.id);
  };
  return { get, limitToMainSite, alpha, beta, betaX, servers, desktops };
}

const search = (text: string) => `search=${encodeURIComponent(text)}`;

describe('CIS lists search and page on the server (real Postgres)', () => {
  it('compliance: device name, display name and baseline name', async () => {
    const s = await seed();
    const found = async (query: string) => {
      const { status, body } = await s.get(`/compliance?${query}`);
      expect(status).toBe(200);
      expect(body.pagination.total).toBe(body.data.length);
      expect(body.summary.devicesAudited).toBe(body.data.length);
      return body.data.map((r: any) => r.device.id).sort();
    };
    expect(await found('limit=50')).toEqual([s.alpha, s.beta, s.betaX].sort());
    expect(await found(search('alpha'))).toEqual([s.alpha]);
    expect(await found(search('FRONT'))).toEqual([s.alpha]);
    expect(await found(search('desktops'))).toEqual([s.betaX]);
    // `_` and `%` are text, not wildcards.
    expect(await found(search('beta_'))).toEqual([s.beta]);
    expect(await found(search('100%'))).toEqual([s.alpha, s.beta].sort());
    expect(await found(search('\\'))).toEqual([]);
    expect(await found(`${search('l1')}&osType=linux`)).toEqual([]);
  });

  it('compliance: pages in one order, lowest score first when asked', async () => {
    const s = await seed();
    const page = async (query: string) => (await s.get(`/compliance?${query}`)).body;
    const ids: string[] = [];
    for (const offset of [0, 1, 2]) {
      const body = await page(`sort=score&limit=1&offset=${offset}`);
      expect(body.pagination).toEqual({ limit: 1, offset, total: 3 });
      ids.push(body.data[0].device.id);
    }
    expect(ids[2]).toBe(s.alpha);
    expect(new Set(ids)).toEqual(new Set([s.alpha, s.beta, s.betaX]));
    expect((await page('sort=score')).data.map((r: any) => r.device.id)).toEqual(ids);
    // Without `sort` the newest result stays first.
    expect((await page('limit=50')).data[0].device.id).toBe(s.alpha);
  });

  it('baselines: name', async () => {
    const s = await seed();
    const found = async (query: string) => {
      const { body } = await s.get(`/baselines?${query}`);
      return [body.data.map((b: any) => b.id).sort(), body.pagination.total];
    };
    expect(await found('limit=50')).toEqual([[s.servers.id, s.desktops.id].sort(), 2]);
    expect(await found(search('SERVERS'))).toEqual([[s.servers.id], 1]);
    expect(await found(search('100%'))).toEqual([[s.servers.id], 1]);
    const { body } = await s.get(`/baselines?${search('l1')}&limit=1`);
    expect([body.data.length, body.pagination.total]).toEqual([1, 2]);
  });

  it('remediations: check, device and baseline', async () => {
    const s = await seed();
    const found = async (query: string) => {
      const { status, body } = await s.get(`/remediations?${query}`);
      expect(status).toBe(200);
      expect(body.pagination.total).toBe(body.data.length);
      return body.data.map((r: any) => r.deviceId).sort();
    };
    expect(await found(search('1.1.1'))).toEqual([s.alpha, s.betaX].sort());
    expect(await found(search('front desk'))).toEqual([s.alpha]);
    expect(await found(search('beta_'))).toEqual([s.beta]);
    expect(await found(search('servers'))).toEqual([s.alpha, s.beta].sort());
    expect(await found(`${search('servers')}&status=completed`)).toEqual([]);
    const { body } = await s.get(`/remediations?${search('servers')}&limit=1&offset=1`);
    expect([body.data.length, body.pagination.total]).toEqual([1, 2]);
  });

  it('keeps a person limited to one site inside it, in rows and total', async () => {
    const s = await seed();
    await s.limitToMainSite();
    for (const list of ['compliance', 'remediations']) {
      const { body } = await s.get(`/${list}?${search('beta')}`);
      expect(body.data.map((r: any) => r.device?.id ?? r.deviceId), list).toEqual([s.betaX]);
      expect(body.pagination.total, list).toBe(1);
    }
  });

  it('refuses a search that is empty or too long', async () => {
    const s = await seed();
    for (const list of ['compliance', 'baselines', 'remediations']) {
      expect((await s.get(`/${list}?search=`)).status, list).toBe(400);
      expect((await s.get(`/${list}?search=${'x'.repeat(101)}`)).status, list).toBe(400);
      expect((await s.get(`/${list}?search=${'x'.repeat(100)}`)).status, list).toBe(200);
    }
  });
});

/**
 * The three CIS lists search and page on the server: rows and total share one
 * condition, and the caller's organization and sites stay on both. Real router,
 * real Postgres as breeze_app.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { cisBaselineResults, cisBaselines, cisRemediationActions, devices, organizationUsers } from '../../db/schema';
import { cisHardeningRoutes } from '../../routes/cisHardening';
import { clearPermissionCache } from '../../services/permissions';
import { getTestDb } from './setup';
import { createDevice, createOrganization, createSite, setupTestEnvironment } from './db-utils';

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

  it('baselines: a search joins the other filters', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const testDb = getTestDb();
    const second = await createOrganization({ partnerId: env.partner.id, name: 'Second' });
    const add = async (orgId: string, name: string, osType: 'windows' | 'linux', isActive: boolean) =>
      (await testDb.insert(cisBaselines).values({ orgId, name, osType, isActive, benchmarkVersion: '1', level: 'l1' }).returning())[0]!.id;
    const wanted = await add(env.organization.id, 'Servers L1', 'windows', true);
    const linux = await add(env.organization.id, 'Servers linux', 'linux', true);
    const off = await add(env.organization.id, 'Servers off', 'windows', false);
    const elsewhere = await add(second.id, 'Servers second', 'windows', true);
    await add(env.organization.id, 'Desktops', 'windows', true);
    const found = async (query: string) => {
      const res = await app.request(`/api/v1/cis/baselines?${query}`, { headers: { Authorization: `Bearer ${env.token}` } });
      const body = (await res.json()) as any;
      expect(body.pagination.total).toBe(body.data.length);
      return body.data.map((b: any) => b.id).sort();
    };
    const org = `orgId=${env.organization.id}`;
    expect(await found(search('servers'))).toEqual([wanted, linux, off, elsewhere].sort());
    expect(await found(`${search('servers')}&osType=windows`)).toEqual([wanted, off, elsewhere].sort());
    expect(await found(`${search('servers')}&active=true`)).toEqual([wanted, linux, elsewhere].sort());
    expect(await found(`${search('servers')}&${org}`)).toEqual([wanted, linux, off].sort());
    expect(await found(`${search('servers')}&osType=windows&active=true&${org}`)).toEqual([wanted]);
  });

  it('pages in one order when the sort values are equal', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const testDb = getTestDb();
    const orgId = env.organization.id;
    const at = new Date('2026-03-01T00:00:00.000Z');
    // The ids grow with each row, so the order they were written in is not the one asked for.
    const prefix = randomUUID().slice(0, 24);
    const ids = [1, 2, 3, 4].map((i) => `${prefix}${String(i).padStart(12, '0')}`);
    await testDb.insert(cisBaselines).values(ids.map((id) => ({
      id, orgId, name: `Baseline ${id}`, osType: 'windows' as const, benchmarkVersion: '1', level: 'l1' as const, updatedAt: at,
    })));
    for (const [i, id] of ids.entries()) {
      const { id: deviceId } = await createDevice({ orgId, siteId: env.site.id, hostname: `tie-${i}` });
      await testDb.insert(cisBaselineResults).values({
        id, orgId, deviceId, baselineId: ids[0]!, checkedAt: at, totalChecks: 10, passedChecks: 5, failedChecks: 5, score: 50, findings: [], summary: {},
      });
      await testDb.insert(cisRemediationActions).values({
        id, orgId, deviceId, baselineId: ids[0]!, checkId: '1.1.1', action: 'apply', status: 'pending_approval', createdAt: at,
      });
    }
    const pages = async (list: string, query = '') => {
      const seen: string[] = [];
      for (const offset of [0, 1, 2, 3]) {
        const res = await app.request(`/api/v1/cis/${list}?limit=1&offset=${offset}${query}`, { headers: { Authorization: `Bearer ${env.token}` } });
        const [row] = ((await res.json()) as any).data;
        seen.push(row.id ?? row.result.id);
      }
      return seen;
    };
    const newestId = [...ids].reverse();
    expect(await pages('baselines'), 'baselines').toEqual(newestId);
    expect(await pages('remediations'), 'remediations').toEqual(newestId);
    expect(await pages('compliance'), 'compliance').toEqual(newestId);
    expect(await pages('compliance', '&sort=score'), 'compliance by score').toEqual(newestId);
  });

  it('ignores spaces around a search, and refuses an organization that is no id', async () => {
    const s = await seed();
    expect((await s.get(`/compliance?${search('  front desk ')}`)).body.pagination.total).toBe(1);
    expect((await s.get(`/baselines?${search(' servers ')}`)).body.pagination.total).toBe(1);
    expect((await s.get(`/remediations?${search(' 2.2.2 ')}`)).body.pagination.total).toBe(1);
    for (const list of ['compliance', 'baselines', 'remediations']) {
      expect((await s.get(`/${list}?${search('   ')}`)).status, list).toBe(400);
      expect((await s.get(`/${list}?orgId=second`)).status, list).toBe(400);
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

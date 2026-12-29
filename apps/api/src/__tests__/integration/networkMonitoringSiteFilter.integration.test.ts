/**
 * #14512 — `GET /monitoring/assets?siteId=` and `GET /monitors?siteId=` return
 * only what is at that site: a discovered asset by its current site, a check by
 * its own site column, else by its asset's site. Runs as `breeze_app` under
 * forced RLS with real JWTs: two sites in one organization, a sibling
 * organization, a second partner, a site-restricted organization user and an
 * empty allowlist.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { monitoringRoutes } from '../../routes/monitoring';
import { monitorRoutes } from '../../routes/monitors';
import { discoveredAssets, networkMonitors, organizationUsers, partnerUsers, snmpDevices } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { getAppDb, getTestDb } from './setup';

const app = new Hono().route('/monitoring', monitoringRoutes).route('/monitors', monitorRoutes);
const runDb = it.runIf(!!process.env.DATABASE_URL);
const read = [{ resource: 'devices', action: 'read' }];
const PATHS = ['/monitoring/assets', '/monitors'] as const;

type AssetRow = { id: string; snmp: { configured: boolean }; network: { totalCount: number; activeCount: number } };

let ipSeq = 1;
async function insertAsset(orgId: string, siteId: string, label: string) {
  const [row] = await getTestDb().insert(discoveredAssets).values({
    orgId, siteId, label, ipAddress: `10.40.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`, assetType: 'switch',
  }).returning({ id: discoveredAssets.id });
  return row!.id;
}

const check = (name: string) => ({ name, monitorType: 'icmp_ping' as const, target: '192.0.2.1' });

/**
 * An asset-bound check whose own site column is empty. The database fills the
 * column from the asset on every ordinary insert, so its trigger is held off
 * here: only such a row reaches the "else the asset's site" rule.
 */
async function insertCheckWithoutOwnSite(orgId: string, assetId: string, name: string) {
  return getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    const [row] = await tx.insert(networkMonitors).values({ orgId, assetId, ...check(name) })
      .returning({ id: networkMonitors.id, siteId: networkMonitors.siteId });
    expect(row!.siteId).toBeNull();
    return row!.id;
  });
}

/**
 * Per site: an asset with SNMP and an asset-bound check whose own site is
 * empty, an asset nothing monitors, and a check that names only its site.
 * Beside them one check with neither a site nor an asset.
 */
async function seedTenant(orgId: string, siteA: string, siteB: string) {
  const site = async (siteId: string, tag: string) => {
    const monitored = await insertAsset(orgId, siteId, `${tag} monitored`);
    const bare = await insertAsset(orgId, siteId, `${tag} bare`);
    await getTestDb().insert(snmpDevices).values({
      orgId, assetId: monitored, name: `${tag} snmp`, ipAddress: '10.40.0.1', snmpVersion: 'v2c',
    });
    const viaAsset = await insertCheckWithoutOwnSite(orgId, monitored, `${tag} by asset`);
    const [viaSite] = await getTestDb().insert(networkMonitors)
      .values({ orgId, siteId, ...check(`${tag} by site`) }).returning({ id: networkMonitors.id });
    return { monitored, bare, viaAsset, viaSite: viaSite!.id };
  };
  const a = await site(siteA, 'A');
  const b = await site(siteB, 'B');
  const [unbound] = await getTestDb().insert(networkMonitors).values({ orgId, ...check('No site') }).returning({ id: networkMonitors.id });
  return { a, b, unbound: unbound!.id };
}

async function fixture(scope: 'organization' | 'partner' = 'organization', siteScope?: 'A' | 'empty') {
  const client = await createIntegrationTestClient(app, { scope, rolePermissions: read });
  const { organization: org, site: siteA, partner } = client.env;
  const siteB = await createSite({ orgId: org.id });
  const ids = await seedTenant(org.id, siteA.id, siteB.id);
  if (siteScope) {
    await getTestDb().update(organizationUsers)
      .set({ siteIds: siteScope === 'A' ? [siteA.id] : [] })
      .where(eq(organizationUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
  }
  return { client, org, siteA, siteB, partner, ...ids };
}

async function assets(client: IntegrationTestClient, query: string) {
  const res = await client.get(`/monitoring/assets?${query}`);
  expect(res.status, query).toBe(200);
  return (await res.json() as { data: AssetRow[] }).data;
}
async function checks(client: IntegrationTestClient, query: string) {
  const res = await client.get(`/monitors?${query}`);
  expect(res.status, query).toBe(200);
  const body = await res.json() as { data: Array<{ id: string }>; total: number };
  expect(body.total, query).toBe(body.data.length);
  return body.data.map((m) => m.id).sort();
}
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

describe('network monitoring filtered by site (#14512)', () => {
  runDb('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('assets: only those at the site, with their own SNMP and check counts', async () => {
    const f = await fixture();
    for (const [site, own] of [[f.siteA, f.a], [f.siteB, f.b]] as const) {
      const monitored = await assets(f.client, `siteId=${site.id}`);
      expect(monitored).toMatchObject([{ id: own.monitored, snmp: { configured: true }, network: { totalCount: 1, activeCount: 1 } }]);
      const all = await assets(f.client, `siteId=${site.id}&includeUnconfigured=true`);
      expect(ids(all)).toEqual([own.monitored, own.bare].sort());
      expect(all.find((row) => row.id === own.bare)).toMatchObject({ snmp: { configured: false }, network: { totalCount: 0 } });
    }
  });

  runDb('assets: a site with none answers an empty list', async () => {
    const f = await fixture();
    const empty = await createSite({ orgId: f.org.id });
    expect(await assets(f.client, `siteId=${empty.id}&includeUnconfigured=true`)).toEqual([]);
    expect(await checks(f.client, `siteId=${empty.id}`)).toEqual([]);
  });

  runDb('checks: by their own site, else by their asset, and total matches', async () => {
    const f = await fixture();
    expect(await checks(f.client, `siteId=${f.siteA.id}`)).toEqual([f.a.viaAsset, f.a.viaSite].sort());
    expect(await checks(f.client, `siteId=${f.siteB.id}`)).toEqual([f.b.viaAsset, f.b.viaSite].sort());
    // The other filters still apply beside it.
    expect(await checks(f.client, `siteId=${f.siteA.id}&search=by site`)).toEqual([f.a.viaSite]);
    expect(await checks(f.client, `siteId=${f.siteA.id}&assetId=${f.a.monitored}`)).toEqual([f.a.viaAsset]);
    expect(await checks(f.client, `siteId=${f.siteA.id}&assetId=${f.b.monitored}`)).toEqual([]);
  });

  runDb('after an asset moves, the asset is listed at its new site and a check with a site of its own stays at that site', async () => {
    const f = await fixture();
    const moving = await insertAsset(f.org.id, f.siteA.id, 'moving');
    const [stamped] = await getTestDb().insert(networkMonitors).values({ orgId: f.org.id, assetId: moving, ...check('Stamped') })
      .returning({ id: networkMonitors.id, siteId: networkMonitors.siteId });
    expect(stamped!.siteId).toBe(f.siteA.id);
    await getTestDb().update(discoveredAssets).set({ siteId: f.siteB.id }).where(eq(discoveredAssets.id, moving));

    expect(ids(await assets(f.client, `siteId=${f.siteA.id}&includeUnconfigured=true`))).toEqual([f.a.monitored, f.a.bare].sort());
    expect(ids(await assets(f.client, `siteId=${f.siteB.id}&includeUnconfigured=true`))).toEqual([f.b.monitored, f.b.bare, moving].sort());
    expect(await checks(f.client, `siteId=${f.siteA.id}`)).toEqual([f.a.viaAsset, f.a.viaSite, stamped!.id].sort());
    expect(await checks(f.client, `siteId=${f.siteB.id}`)).toEqual([f.b.viaAsset, f.b.viaSite].sort());
  });

  runDb('a partner caller: the site names its organization; partner-wide checks are left out only under the filter', async () => {
    const f = await fixture('partner');
    const sibling = await createOrganization({ partnerId: f.partner.id });
    const siblingSite = await createSite({ orgId: sibling.id });
    const other = await seedTenant(sibling.id, siblingSite.id, (await createSite({ orgId: sibling.id })).id);
    const [wide] = await getTestDb().insert(networkMonitors)
      .values({ partnerId: f.partner.id, ...check('All orgs') }).returning({ id: networkMonitors.id });

    // Two organizations and no orgId: refused without a site, answered with one.
    for (const path of PATHS) expect((await f.client.get(path)).status, path).toBe(400);
    expect(await checks(f.client, `siteId=${f.siteA.id}`)).toEqual([f.a.viaAsset, f.a.viaSite].sort());
    expect(await checks(f.client, `siteId=${siblingSite.id}`)).toEqual([other.a.viaAsset, other.a.viaSite].sort());
    expect(ids(await assets(f.client, `siteId=${siblingSite.id}`))).toEqual([other.a.monitored]);

    expect(await checks(f.client, `orgId=${f.org.id}`))
      .toEqual([f.a.viaAsset, f.a.viaSite, f.b.viaAsset, f.b.viaSite, f.unbound, wide!.id].sort());
    expect(await checks(f.client, `orgId=${f.org.id}&siteId=${f.siteA.id}`)).toEqual([f.a.viaAsset, f.a.viaSite].sort());

    for (const path of PATHS) {
      expect((await f.client.get(`${path}?orgId=${sibling.id}&siteId=${f.siteA.id}`)).status, path).toBe(404);
    }

    // A partner user limited to the sibling organization finds no such site.
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [sibling.id] })
      .where(eq(partnerUsers.userId, f.client.env.user.id));
    await clearPermissionCache(f.client.env.user.id);
    for (const path of PATHS) expect((await f.client.get(`${path}?siteId=${f.siteA.id}`)).status, path).toBe(404);
  });

  runDb('404 for an unknown site and for a site of another partner; 400 for a malformed one', async () => {
    const f = await fixture();
    const foreign = await fixture();
    for (const path of PATHS) {
      for (const [client, siteId] of [[f.client, foreign.siteA.id], [foreign.client, f.siteA.id], [f.client, randomUUID()]] as const) {
        const res = await client.get(`${path}?siteId=${siteId}`);
        expect(res.status, path).toBe(404);
        expect(await res.json()).toEqual({ error: 'Site not found' });
      }
      expect((await f.client.get(`${path}?siteId=not-a-site`)).status, path).toBe(400);
    }
  });

  runDb('a site-limited user reads the allowed site and is refused the other', async () => {
    const f = await fixture('organization', 'A');
    expect(await checks(f.client, `siteId=${f.siteA.id}`)).toEqual([f.a.viaAsset, f.a.viaSite].sort());
    expect(ids(await assets(f.client, `siteId=${f.siteA.id}&includeUnconfigured=true`))).toEqual([f.a.monitored, f.a.bare].sort());
    for (const path of PATHS) {
      const res = await f.client.get(`${path}?siteId=${f.siteB.id}`);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    }
    // Their unfiltered view is the same one site, by the same two rules.
    expect(await checks(f.client, '')).toEqual([f.a.viaAsset, f.a.viaSite].sort());
  });

  runDb('an empty allowlist is refused every site', async () => {
    const f = await fixture('organization', 'empty');
    for (const path of PATHS) {
      for (const site of [f.siteA, f.siteB]) expect((await f.client.get(`${path}?siteId=${site.id}`)).status, path).toBe(403);
    }
  });

  runDb('without siteId both lists cover the whole organization', async () => {
    const f = await fixture();
    expect(ids(await assets(f.client, ''))).toEqual([f.a.monitored, f.b.monitored].sort());
    expect(ids(await assets(f.client, 'includeUnconfigured=true'))).toEqual([f.a.monitored, f.a.bare, f.b.monitored, f.b.bare].sort());
    expect(await checks(f.client, '')).toEqual([f.a.viaAsset, f.a.viaSite, f.b.viaAsset, f.b.viaSite, f.unbound].sort());
  });
});

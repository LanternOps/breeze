/**
 * GET /search?include=flows finds flows by name with the reach of the list of
 * flows (GET /flows), against a real Postgres as the unprivileged app role.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchFlows.integration.test.ts
 */
import './setup';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { flowsRoutes } from '../../routes/flows';
import { flows, organizationUsers, partnerUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import {
  createIntegrationTestClient,
  createOrganization,
  createPartner,
  createSite,
  type IntegrationTestClient,
} from './db-utils';

const DEFINITION = {
  schemaVersion: 1, name: 'Seeded', trigger: { kind: 'manual' },
  steps: [{ id: 'one', tool: 'get_device_details', input: { deviceId: '{{trigger.device.id}}' }, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
};

function buildApp(): Hono {
  const app = new Hono();
  app.route('/flows', flowsRoutes);
  app.use('/search/*', authMiddleware);
  app.route('/search', searchRoutes);
  return app;
}

type Row = { id: string; type: string; title: string; orgId: string | null; orgName: string | null; href: string };

async function find(client: IntegrationTestClient, q: string, extra = ''): Promise<Row[]> {
  const res = await client.get(`/search?q=${encodeURIComponent(q)}&include=flows${extra}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Row[] }).results.filter((r) => r.type === 'flows');
}
const titles = (rows: Row[]) => rows.map((r) => r.title);

async function listed(client: IntegrationTestClient): Promise<string[]> {
  const res = await client.get('/flows');
  expect(res.status).toBe(200);
  return ((await res.json()) as { flows: Array<{ id: string }> }).flows.map((f) => f.id).sort();
}

let slug = 0;
async function seed(owner: { orgId: string } | { partnerId: string }, name: string): Promise<string> {
  const [row] = await getTestDb()
    .insert(flows)
    .values({ orgId: null, partnerId: null, ...owner, slug: `flow_${++slug}`, name, definition: DEFINITION, effectiveTier: 1 })
    .returning({ id: flows.id });
  return row!.id;
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('GET /search: flows by name', () => {
  it('finds own and partner-wide flows, labelled and linked, never those of another partner', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const org = client.env.organization;
    const own = await seed({ orgId: org.id }, 'Nightly cleanup');
    const wide = await seed({ partnerId: client.env.partner.id }, 'NIGHTLY report');
    const foreignPartner = (await createPartner())!.id;
    const foreignOrg = (await createOrganization({ partnerId: foreignPartner }))!.id;
    await seed({ orgId: foreignOrg }, 'Nightly foreign');
    await seed({ partnerId: foreignPartner }, 'Nightly foreign wide');

    const rows = await find(client, 'nightly');
    expect(rows).toEqual([
      { id: own, type: 'flows', title: 'Nightly cleanup', description: 'draft', href: `/flows/${own}`, orgId: org.id, orgName: org.name },
      { id: wide, type: 'flows', title: 'NIGHTLY report', description: 'draft', href: `/flows/${wide}`, orgId: null, orgName: null },
    ]);
    expect((await client.get(`/search?q=nightly&include=flows&orgId=${foreignOrg}`)).status).toBe(403);
    // Without the parameter the answer has no flows.
    const plain = await client.get('/search?q=nightly');
    expect(await plain.json()).toEqual({ results: [] });
  });

  it('a person of another organization finds only the flows of that organization and the partner-wide ones', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    const partnerId = client.env.partner.id;
    const sibling = (await createOrganization({ partnerId }))!.id;
    const own = await seed({ orgId: client.env.organization.id }, 'Backup own');
    const wide = await seed({ partnerId }, 'Backup wide');
    await seed({ orgId: sibling }, 'Backup sibling');

    const rows = await find(client, 'backup');
    expect(rows.map((r) => r.id)).toEqual([own, wide]);
    expect(rows.map((r) => r.id).sort()).toEqual(await listed(client));
    expect((await client.get(`/search?q=backup&include=flows&orgId=${sibling}`)).status).toBe(403);
  });

  it('a partner user limited to one organization never finds the flows of another', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const orgB = (await createOrganization({ partnerId: client.env.partner.id }))!.id;
    await seed({ orgId: client.env.organization.id }, 'Backup A');
    await seed({ orgId: orgB }, 'Backup B');
    expect(titles(await find(client, 'backup'))).toEqual(['Backup A', 'Backup B']);

    await getTestDb()
      .update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [client.env.organization.id] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    const rows = await find(client, 'backup');
    expect(titles(rows)).toEqual(['Backup A']);
    expect(rows.map((r) => r.id)).toEqual(await listed(client));
  });

  it.each([['one site', true], ['no site', false]])('a person limited to %s finds the flows the list of flows shows them', async (_name, hasSite) => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    const orgId = client.env.organization.id;
    const other = (await createOrganization({ partnerId: client.env.partner.id }))!.id;
    await seed({ orgId }, 'Patch own');
    await seed({ orgId: other }, 'Patch other');
    await getTestDb()
      .update(organizationUsers)
      .set({ siteIds: hasSite ? [(await createSite({ orgId }))!.id] : [] })
      .where(eq(organizationUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    const rows = await find(client, 'patch');
    expect(rows.map((r) => r.id).sort()).toEqual(await listed(client));
    expect(titles(rows)).toEqual(['Patch own']);
  });

  it('a person without the right to read flows gets none, and no error', async () => {
    const client = await createIntegrationTestClient(buildApp(), {
      scope: 'organization',
      rolePermissions: [{ resource: 'devices', action: 'read' }],
    });
    await seed({ orgId: client.env.organization.id }, 'Secret flow');
    expect(await find(client, 'secret')).toEqual([]);
    expect((await client.get('/flows')).status).toBe(403);
  });

  it('finds none while flows are switched off, as the list answers 404', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    await seed({ orgId: client.env.organization.id }, 'Nightly');
    expect(await find(client, 'nightly')).toHaveLength(1);
    vi.stubEnv('FLOWS_ENABLED', 'false');
    expect(await find(client, 'nightly')).toEqual([]);
    expect((await client.get('/flows')).status).toBe(404);
  });

  it('orders by preferred organization, match, name and id before the limit, and takes wildcards as text', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const orgA = client.env.organization.id;
    const partnerId = client.env.partner.id;
    const orgB = (await createOrganization({ partnerId }))!.id;
    await seed({ orgId: orgB }, 'A reboot');
    await seed({ orgId: orgA }, 'Reboot weekly');
    await seed({ orgId: orgA }, 'reboot daily');
    await seed({ orgId: orgA }, 'REBOOT');
    const twins = [await seed({ orgId: orgA }, 'Twin'), await seed({ orgId: orgA }, 'Twin')].sort();

    expect(titles(await find(client, 'reboot'))).toEqual(['REBOOT', 'reboot daily', 'Reboot weekly', 'A reboot']);
    expect(titles(await find(client, 'reboot', '&limit=8'))).toEqual(['REBOOT', 'reboot daily']);
    expect(titles(await find(client, 'reboot', `&limit=8&preferOrgId=${orgB}`))).toEqual(['A reboot', 'REBOOT']);
    expect(titles(await find(client, 'reboot', `&orgId=${orgB}`))).toEqual(['A reboot']);
    // A partner-wide flow runs for the preferred organization too.
    await seed({ partnerId }, 'Wide reboot');
    expect(titles(await find(client, 'reboot', `&preferOrgId=${orgB}`)).slice(0, 2)).toEqual(['A reboot', 'Wide reboot']);
    expect((await find(client, 'twin')).map((r) => r.id)).toEqual(twins);
    for (const typed of ['%', '_', 'reb%t', 'reboo_']) expect(await find(client, typed)).toEqual([]);
  });
});

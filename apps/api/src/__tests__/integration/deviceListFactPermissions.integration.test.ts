/**
 * A family of device facts with a permission of its own (feature #15690), on
 * real Postgres as `breeze_app` through the real auth middleware: here the
 * security facts need `audit:read`. Every way to name the family is refused as
 * a whole on rows, counts, export and targets without it, and with it each
 * caller gets exactly the devices of its own organizations and sites.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DEVICE_FACTS } from '@breeze/shared';
import { organizationUsers, partnerUsers, securityStatus } from '../../db/schema';
import { DEVICE_FACTS_WIDE_LIMITS } from '../../services/deviceFacts/open';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { app, insertDevices, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Grant = { resource: string; action: string };
const DEVICES: Grant = { resource: 'devices', action: 'read' };
const AUDIT: Grant = { resource: 'audit', action: 'read' };

type Client = (path: string, body?: unknown) => Promise<Response>;

function client(headers: Record<string, string>): Client {
  return async (path, body) => app.request(`/devices${path}`, body === undefined
    ? { headers }
    : { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function signedIn(o: { userId: string; email: string; roleId: string; scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }): Promise<Client> {
  const token = await createAccessToken({
    sub: o.userId, email: o.email, roleId: o.roleId, orgId: o.orgId, partnerId: o.partnerId, scope: o.scope, mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
  return client({ Authorization: `Bearer ${token}` });
}

/** `orgIds` limits the partner user to those organizations. */
async function partnerUser(partnerId: string, grants: Grant[], orgIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, email: `facts-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, grants);
  await assignUserToPartner(user.id, partnerId, role.id, orgIds ? 'selected' : 'all');
  if (orgIds) await getTestDb().update(partnerUsers).set({ orgIds }).where(eq(partnerUsers.userId, user.id));
  return signedIn({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null });
}

/** `siteIds` limits the user to those sites; an empty list to none. */
async function orgUser(partnerId: string, orgId: string, grants: Grant[], siteIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, orgId, email: `facts-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, grants);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return signedIn({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId });
}

const FIREWALL_ON = { operator: 'AND', conditions: [{ field: 'securityStatus.firewallEnabled', operator: 'equals', value: true }] };
const include = [{ name: 'securityStatus' }];
const COLUMN = { header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' };

interface Seed { f: TwoPartners; a1: string; a2: string; b1: string; c1: string }

/** One device with its firewall on per site, and in site A1 one with it off. */
async function seed(): Promise<Seed> {
  const f = await seedTwoPartners();
  const at = [
    { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
    { orgId: f.p2.orgC, siteId: f.p2.siteC1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
  ];
  const ids = await insertDevices(at.map((place, i) => ({ ...place, hostname: `facts-host-${i}` })));
  await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
  await getTestDb().insert(securityStatus).values(ids.map((deviceId, i) => ({
    deviceId, orgId: at[i]!.orgId, provider: 'windows_defender' as const, firewallEnabled: i !== 4,
  })));
  return { f, a1: ids[0]!, a2: ids[1]!, b1: ids[2]!, c1: ids[3]! };
}

/** The four reads of one query, each naming the family. */
async function readAll(ask: Client, over: Record<string, unknown> = {}) {
  const query = listQuery({ include, filter: FIREWALL_ON, ...over });
  const { filter: _filter, ...unfiltered } = query as Record<string, unknown>;
  return {
    rows: await ask('/query', query),
    counts: await ask('/query/counts', { query: unfiltered, counts: [{ key: 'on', filter: FIREWALL_ON }] }),
    export: await ask('/query/export', { query, columns: ['hostname'], projectionColumns: [COLUMN] }),
    targets: await ask('/query/targets', { query, action: 'run-script' }),
  };
}

async function expectExactly(ask: Client, ids: string[], over: Record<string, unknown> = {}) {
  const res = await readAll(ask, over);
  expect(Object.fromEntries(Object.entries(res).map(([name, r]) => [name, r.status]))).toEqual({ rows: 200, counts: 200, export: 200, targets: 200 });
  const rows = await res.rows.json() as { data: Array<{ id: string; projections: { securityStatus: { firewallEnabled: boolean } } }>; pagination: { total: number } };
  expect(rows.data.map((row) => row.id).sort()).toEqual([...ids].sort());
  expect(rows.data.every((row) => row.projections.securityStatus.firewallEnabled)).toBe(true);
  expect(rows.pagination.total).toBe(ids.length);
  expect((await res.counts.json() as { counts: { on: number } }).counts.on).toBe(ids.length);
  const lines = (await res.export.text()).split('\n');
  expect(lines[0]).toContain('"Firewall"');
  expect(lines.length - 1).toBe(ids.length);
  const targets = await res.targets.json() as { eligibleIds: string[]; eligibleCount: number; deviceReportedFields: string[] };
  expect(targets).toMatchObject({ eligibleCount: ids.length, deviceReportedFields: ['securityStatus.firewallEnabled'] });
  expect([...targets.eligibleIds].sort()).toEqual([...ids].sort());
}

/** One refusal, and nothing of an answer in it. */
async function expectRefused(res: Response, label: string) {
  const text = await res.text();
  expect(res.status, `${label}: ${text}`).toBe(403);
  expect(text, label).not.toMatch(/facts-host|firewallEnabled|"data"|"counts"|eligible/);
  return text;
}

describe('a fact family that needs a permission of its own', () => {
  beforeEach(() => { DEVICE_FACTS.security.permission = { ...AUDIT }; });
  afterEach(() => { delete DEVICE_FACTS.security.permission; });

  runDb('gives each caller exactly the devices it may read', async () => {
    const s = await seed();
    const { p1, p2 } = s.f;
    await expectExactly(await partnerUser(p1.id, [DEVICES, AUDIT]), [s.a1, s.a2, s.b1]);
    await expectExactly(await partnerUser(p1.id, [DEVICES, AUDIT], [p1.orgB]), [s.b1]);
    await expectExactly(await orgUser(p1.id, p1.orgA, [DEVICES, AUDIT]), [s.a1, s.a2]);
    await expectExactly(await orgUser(p1.id, p1.orgA, [DEVICES, AUDIT], [p1.siteA2]), [s.a2]);
    await expectExactly(await orgUser(p1.id, p1.orgA, [DEVICES, AUDIT], []), []);
    await expectExactly(await orgUser(p2.id, p2.orgC, [DEVICES, AUDIT]), [s.c1]);
  });

  runDb('a named organization or site of someone else is 403 on every read', async () => {
    const { f } = await seed();
    const org = await orgUser(f.p2.id, f.p2.orgC, [DEVICES, AUDIT]);
    const limited = await partnerUser(f.p1.id, [DEVICES, AUDIT], [f.p1.orgB]);
    const site = await orgUser(f.p1.id, f.p1.orgA, [DEVICES, AUDIT], [f.p1.siteA2]);
    for (const [ask, scope] of [[org, { orgIds: [f.p1.orgA] }], [limited, { orgIds: [f.p1.orgA] }], [site, { siteIds: [f.p1.siteA1] }]] as const) {
      for (const [name, res] of Object.entries(await readAll(ask, { scope }))) await expectRefused(res, name);
    }
  });

  runDb("without the family's permission every way to name it is one 403, and nothing else is refused", async () => {
    const s = await seed();
    const asks = [
      await partnerUser(s.f.p1.id, [DEVICES]),
      await orgUser(s.f.p1.id, s.f.p1.orgA, [DEVICES]),
    ];
    const nested = { operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: 'facts' }, FIREWALL_ON] };
    const ways: Array<[string, Record<string, unknown>]> = [
      ['include', { include }],
      ['filter', { include, filter: nested }],
      ['filter without include', { filter: nested }],
      ['sort', { include, sort: { key: 'securityStatus.firewallEnabled', dir: 'asc' } }],
      ['sort without include, class all', { class: 'all', sort: { key: 'securityStatus.riskLevel', dir: 'desc' } }],
    ];
    for (const ask of asks) {
      for (const [label, over] of ways) {
        const query = listQuery(over);
        const answers = [
          await ask('/query', query),
          await ask('/query/counts', { query, counts: [{ key: 'total' }] }),
          await ask('/query/export', { query, columns: ['hostname'] }),
          await ask('/query/targets', { query, action: 'run-script' }),
          await ask('/query/targets', { query, countOnly: true, actions: ['run-script'] }),
        ];
        for (const res of answers) expect(JSON.parse(await expectRefused(res, label)), label).toMatchObject({ code: 'ACCESS_DENIED' });
      }
      await expectRefused(await ask('/query/counts', { query: listQuery(), counts: [{ key: 'total' }, { key: 'on', filter: FIREWALL_ON }] }), "a count's filter");
      await expectRefused(await ask('/query/export', { query: listQuery(), columns: ['hostname'], projectionColumns: [COLUMN] }), 'an export column');
      // The list without the family, and with another one, is as it was.
      expect((await ask('/query', listQuery())).status).toBe(200);
      expect((await ask('/query', listQuery({ include: [{ name: 'onedrive' }] }))).status).toBe(200);
    }
  });

  runDb('without devices:read, not signed in or with an API key there is no answer', async () => {
    const { f } = await seed();
    const auditor = await partnerUser(f.p1.id, [AUDIT]);
    for (const [name, res] of Object.entries(await readAll(auditor))) await expectRefused(res, name);
    expect((await auditor('/query/fields')).status).toBe(403);
    for (const ask of [client({}), client({ 'X-API-Key': 'brz_not_a_session' })]) {
      for (const [name, res] of Object.entries(await readAll(ask))) expect(res.status, name).toBe(401);
      expect((await ask('/query/fields')).status).toBe(401);
    }
  });
});

describe('the families of this release', () => {
  runDb('need no more than devices:read, and the endpoint answers every kind of caller', async () => {
    const s = await seed();
    const { p1 } = s.f;
    await expectExactly(await partnerUser(p1.id, [DEVICES]), [s.a1, s.a2, s.b1]);
    const callers = [
      await partnerUser(p1.id, [DEVICES]), await partnerUser(p1.id, [DEVICES], [p1.orgB]),
      await orgUser(p1.id, p1.orgA, [DEVICES], [p1.siteA2]), await orgUser(p1.id, p1.orgA, [DEVICES], []),
    ];
    for (const ask of callers) {
      const res = await ask('/query/fields');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        searchAlso: [],
        limits: DEVICE_FACTS_WIDE_LIMITS
          ? { projections: 8, exportProjectionColumns: 64, classAllSort: true }
          : { projections: 3, exportProjectionColumns: 24, classAllSort: false },
      });
    }
  });
});

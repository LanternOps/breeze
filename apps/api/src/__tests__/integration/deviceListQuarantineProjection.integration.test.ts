/**
 * The `quarantine` projection of `POST /devices/query` (feature #13852 W5,
 * #13866) against real Postgres as `breeze_app`, through the real auth
 * middleware and request RLS context: when and why each device was
 * quarantined, the `quarantine.at` sort, and the same devices and values the
 * Quarantined Devices page reads today from `GET /agents/quarantined`, for
 * partner, organization and site-restricted callers.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { getTestDb } from './setup';
import {
  assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import { organizationUsers } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { deviceRoutes } from '../../routes/devices';
import { agentRoutes } from '../../routes/agents';
import { insertDevices, insertManualAssets, listQuery, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono().route('/devices', deviceRoutes).route('/agents', agentRoutes);

interface QuarantineValue { at: string | null; reason: string | null; agentId: string | null }
interface Row { id: string; class: string; status: string; projections?: { quarantine?: QuarantineValue } }

interface Client {
  list(body: Record<string, unknown>): Promise<Row[]>;
  /** `POST /devices/query/export`: the CSV text. */
  exportCsv(body: Record<string, unknown>): Promise<string>;
  /** `GET /agents/quarantined`: what the page reads today. */
  quarantined(): Promise<Array<{ id: string; quarantinedAt: string; quarantinedReason: string }>>;
}

function client(token: string): Client {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    async list(body) {
      const res = await app.request('/devices/query', { method: 'POST', headers, body: JSON.stringify(listQuery(body)) });
      if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { data: Row[] }).data;
    },
    async exportCsv(body) {
      const res = await app.request('/devices/query/export', { method: 'POST', headers, body: JSON.stringify(body) });
      if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
      return res.text();
    },
    async quarantined() {
      const res = await app.request('/agents/quarantined', { headers });
      if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { devices: Array<{ id: string; quarantinedAt: string; quarantinedReason: string }> }).devices;
    },
  };
}

async function token(opts: { userId: string; email: string; roleId: string; scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }) {
  return createAccessToken({
    sub: opts.userId, email: opts.email, roleId: opts.roleId, orgId: opts.orgId, partnerId: opts.partnerId,
    scope: opts.scope, mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

/** A partner user with every permission; `devices:read` is what both routes require. */
async function partnerClient(partnerId: string): Promise<Client> {
  const user = await createUser({ partnerId, email: `quar-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null }));
}

/** An organization user; `siteIds` restricts it to those sites (an empty list: to none). */
async function orgClient(partnerId: string, orgId: string, siteIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, orgId, email: `quar-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId }));
}

const include = [{ name: 'quarantine' }];
const quarantinedOnly = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'quarantined' }] };

const at = (iso: string) => new Date(iso);

describe('POST /devices/query: quarantine projection', () => {
  runDb('shows when and why for a quarantined device, and nothing for a device in any other status', async () => {
    const f = await seedTwoPartners();
    const [held, cleared, plain] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'quarantined', quarantinedAt: at('2026-12-10T08:15:30.123Z'), quarantinedReason: 'mtls_cert_expired' },
      // Columns left behind on a device no longer quarantined are not shown.
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'online', quarantinedAt: at('2026-11-01T00:00:00Z'), quarantinedReason: 'stale' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const partner = await partnerClient(f.p1.id);

    const rows = await partner.list({ include });
    const value = Object.fromEntries(rows.map((row) => [row.id, row.projections?.quarantine]));
    // The agent id is the device's own, whatever its status (insertDevices gives each device its id as agent id).
    expect(value[held!]).toEqual({ at: '2026-12-10T08:15:30.123Z', reason: 'mtls_cert_expired', agentId: held });
    expect(value[cleared!]).toEqual({ at: null, reason: null, agentId: cleared });
    expect(value[plain!]).toEqual({ at: null, reason: null, agentId: plain });

    const without = await partner.list({});
    expect(without.find((row) => row.id === held)?.projections).toBeUndefined();
  });

  runDb('sorts by the quarantine time; devices without one sort last in both directions', async () => {
    const f = await seedTwoPartners();
    const [older, newer, none] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'quarantined', quarantinedAt: at('2026-12-01T00:00:00Z'), quarantinedReason: 'a' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'quarantined', quarantinedAt: at('2026-12-05T00:00:00Z'), quarantinedReason: 'b' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const partner = await partnerClient(f.p1.id);
    const ids = async (dir: 'asc' | 'desc') =>
      (await partner.list({ include, sort: { key: 'quarantine.at', dir } })).map((row) => row.id);
    expect(await ids('desc')).toEqual([newer, older, none]);
    expect(await ids('asc')).toEqual([older, newer, none]);
  });

  runDb('the sort key needs the projection, and class all carries the empty value on asset rows', async () => {
    const f = await seedTwoPartners();
    const [held] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'quarantined', quarantinedAt: at('2026-12-05T00:00:00Z'), quarantinedReason: 'b' },
    ]);
    const [manual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerClient(f.p1.id);
    await expect(partner.list({ sort: { key: 'quarantine.at', dir: 'desc' } })).rejects.toThrow(/expected 200, got 400/);

    const rows = await partner.list({ class: 'all', include, sort: { key: 'quarantine.at', dir: 'desc' } });
    expect(rows.map((row) => row.id)).toEqual([held, manual]);
    expect(rows[1]!.projections?.quarantine).toEqual({ at: null, reason: null, agentId: null });
  });

  runDb('the page\'s CSV writes the Agent ID column from the projection (#14388)', async () => {
    const f = await seedTwoPartners();
    const [held] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'quar-csv', status: 'quarantined', quarantinedAt: at('2026-12-05T00:00:00Z'), quarantinedReason: 'b' },
    ]);
    const partner = await partnerClient(f.p1.id);
    // What the Quarantined page sends: its preset, the projection, and its own columns.
    const csv = await partner.exportCsv({
      query: listQuery({ include, filter: quarantinedOnly, sort: { key: 'quarantine.at', dir: 'desc' } }),
      columns: ['hostname'],
      projectionColumns: [
        { header: 'Agent ID', projection: 'quarantine', field: 'agentId' },
        { header: 'Reason', projection: 'quarantine', field: 'reason' },
      ],
    });
    const [header, row, ...rest] = csv.trim().split('\n');
    expect(header).toContain('Agent ID');
    expect(row).toContain('quar-csv');
    expect(row).toContain(held!);
    expect(rest).toEqual([]);
  });

  runDb('lists the same devices with the same values as GET /agents/quarantined, for each kind of caller', async () => {
    const f = await seedTwoPartners();
    const quarantined = (orgId: string, siteId: string, day: number) => ({
      orgId, siteId, status: 'quarantined' as const,
      quarantinedAt: at(`2026-12-0${day}T12:00:00Z`), quarantinedReason: `reason-${day}`,
    });
    await insertDevices([
      quarantined(f.p1.orgA, f.p1.siteA1, 1),
      quarantined(f.p1.orgA, f.p1.siteA2, 2),
      quarantined(f.p1.orgB, f.p1.siteB1, 3),
      quarantined(f.p2.orgC, f.p2.siteC1, 4),
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);

    const callers: Array<[string, Client, number]> = [
      ['partner', await partnerClient(f.p1.id), 3],
      ['organization', await orgClient(f.p1.id, f.p1.orgA), 2],
      ['site-restricted', await orgClient(f.p1.id, f.p1.orgA, [f.p1.siteA1]), 1],
      ['empty site allowlist', await orgClient(f.p1.id, f.p1.orgA, []), 0],
      ['other partner', await partnerClient(f.p2.id), 1],
    ];
    for (const [name, caller, expected] of callers) {
      const today = (await caller.quarantined())
        .map((d) => ({ id: d.id, at: new Date(d.quarantinedAt).toISOString(), reason: d.quarantinedReason }))
        .sort((a, b) => a.id.localeCompare(b.id));
      const listed = (await caller.list({ include, filter: quarantinedOnly, sort: { key: 'quarantine.at', dir: 'desc' } }))
        .map((row) => ({ id: row.id, at: row.projections!.quarantine!.at, reason: row.projections!.quarantine!.reason }));
      expect(listed, name).toHaveLength(expected);
      expect([...listed].sort((a, b) => a.id.localeCompare(b.id)), name).toEqual(today);
      // Newest first, as the page's table orders them.
      expect(listed.map((row) => row.at), name).toEqual([...listed.map((row) => row.at)].sort().reverse());
    }
  });
});

/**
 * The `brokenInstall` projection of `POST /devices/query` (#14618 item 2)
 * against real Postgres as `breeze_app`, through the real auth middleware and
 * request RLS context: which app each listed device is missing after an update,
 * for the Patches page's Missing apps list, for partner, organization and
 * site-restricted callers, and never another organization's records.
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
import { deviceBrokenInstalls, organizationUsers, patchInstallOutcomes } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { deviceRoutes } from '../../routes/devices';
import { insertDevices, insertManualAssets, listQuery, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono().route('/devices', deviceRoutes);

interface BrokenInstallValue {
  count: number;
  packages: string | null;
  packageId: string | null;
  fromVersion: string | null;
  failedVersion: string | null;
}
interface Row { id: string; class: string; projections?: { brokenInstall?: BrokenInstallValue } }

interface Client {
  list(body: Record<string, unknown>): Promise<Row[]>;
  /** `POST /devices/query/export`: the CSV text. */
  exportCsv(body: Record<string, unknown>): Promise<string>;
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
  };
}

async function token(opts: { userId: string; email: string; roleId: string; scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }) {
  return createAccessToken({
    sub: opts.userId, email: opts.email, roleId: opts.roleId, orgId: opts.orgId, partnerId: opts.partnerId,
    scope: opts.scope, mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function partnerClient(partnerId: string): Promise<Client> {
  const user = await createUser({ partnerId, email: `broken-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null }));
}

/** An organization user; `siteIds` restricts it to those sites (an empty list: to none). */
async function orgClient(partnerId: string, orgId: string, siteIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, orgId, email: `broken-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId }));
}

interface RecordSeed {
  packageId: string;
  fromVersion?: string | null;
  failedVersion?: string | null;
  status?: 'open' | 'restored' | 'recovered' | 'dismissed';
  openedAt: Date;
}

/** Broken-install records of one device, each opened by its own install outcome (the record's required source row). */
async function insertRecords(orgId: string, deviceId: string, records: RecordSeed[]): Promise<void> {
  const db = getTestDb();
  for (const record of records) {
    const commandId = randomUUID();
    const [outcome] = await db.insert(patchInstallOutcomes).values({
      orgId, deviceId, kind: 'install', commandId, reportedByCommandId: commandId,
      source: 'winget', packageId: record.packageId, fromVersion: record.fromVersion ?? null,
      expectedVersion: record.failedVersion ?? null, outcome: 'missing', bound: true,
    }).returning({ id: patchInstallOutcomes.id });
    const status = record.status ?? 'open';
    await db.insert(deviceBrokenInstalls).values({
      orgId, deviceId, source: 'winget', packageId: record.packageId, status,
      fromVersion: record.fromVersion ?? null, failedVersion: record.failedVersion ?? null,
      openedOutcomeId: outcome!.id, openedAt: record.openedAt,
      closedAt: status === 'open' ? null : new Date(record.openedAt.getTime() + 60_000),
    });
  }
}

const include = [{ name: 'brokenInstall' }];
const missingOnly = { operator: 'AND', conditions: [{ field: 'hasBrokenInstall', operator: 'equals', value: true }] };
const at = (iso: string) => new Date(iso);
const none: BrokenInstallValue = { count: 0, packages: null, packageId: null, fromVersion: null, failedVersion: null };

describe('POST /devices/query: brokenInstall projection', () => {
  runDb('shows the newest open record and every open package; closed records and other devices do not count', async () => {
    const f = await seedTwoPartners();
    const [one, two, closedOnly, plain] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    await insertRecords(f.p1.orgA, one!, [
      { packageId: 'Zoom.Zoom', fromVersion: '6.3.9.1100', failedVersion: '6.4.1.1234', openedAt: at('2026-12-10T08:00:00Z') },
      // Closed: not shown and not counted.
      { packageId: 'Old.App', fromVersion: '1.0', failedVersion: '2.0', status: 'recovered', openedAt: at('2026-12-11T08:00:00Z') },
    ]);
    await insertRecords(f.p1.orgA, two!, [
      { packageId: 'Mozilla.Firefox', fromVersion: '133.0', failedVersion: '134.0', openedAt: at('2026-12-09T08:00:00Z') },
      // The newest open record is the one shown; no previous version is known for it.
      { packageId: 'Git.Git', fromVersion: null, failedVersion: '2.47.1', openedAt: at('2026-12-12T08:00:00Z') },
    ]);
    await insertRecords(f.p1.orgA, closedOnly!, [
      { packageId: 'Zoom.Zoom', fromVersion: '6.3.9', failedVersion: '6.4.1', status: 'dismissed', openedAt: at('2026-12-10T08:00:00Z') },
    ]);
    const partner = await partnerClient(f.p1.id);

    const rows = await partner.list({ include });
    const value = Object.fromEntries(rows.map((row) => [row.id, row.projections?.brokenInstall]));
    expect(value[one!]).toEqual({ count: 1, packages: 'Zoom.Zoom', packageId: 'Zoom.Zoom', fromVersion: '6.3.9.1100', failedVersion: '6.4.1.1234' });
    expect(value[two!]).toEqual({ count: 2, packages: 'Git.Git, Mozilla.Firefox', packageId: 'Git.Git', fromVersion: null, failedVersion: '2.47.1' });
    expect(value[closedOnly!]).toEqual(none);
    expect(value[plain!]).toEqual(none);

    // The Missing apps preset lists exactly the devices with an open record.
    const missing = await partner.list({ include, filter: missingOnly });
    expect(missing.map((row) => row.id).sort()).toEqual([one!, two!].sort());

    const without = await partner.list({});
    expect(without.find((row) => row.id === one)?.projections).toBeUndefined();
  });

  runDb('each kind of caller sees only its own devices and their records, never another organization\'s', async () => {
    const f = await seedTwoPartners();
    const [a1, a2, b1, c1] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
      { orgId: f.p2.orgC, siteId: f.p2.siteC1 },
    ]);
    const opened = at('2026-12-10T08:00:00Z');
    await insertRecords(f.p1.orgA, a1!, [{ packageId: 'App.A1', failedVersion: '1', openedAt: opened }]);
    await insertRecords(f.p1.orgA, a2!, [{ packageId: 'App.A2', failedVersion: '1', openedAt: opened }]);
    await insertRecords(f.p1.orgB, b1!, [{ packageId: 'App.B1', failedVersion: '1', openedAt: opened }]);
    await insertRecords(f.p2.orgC, c1!, [{ packageId: 'App.C1', failedVersion: '1', openedAt: opened }]);

    const callers: Array<[string, Client, Record<string, string>]> = [
      ['partner', await partnerClient(f.p1.id), { [a1!]: 'App.A1', [a2!]: 'App.A2', [b1!]: 'App.B1' }],
      ['organization', await orgClient(f.p1.id, f.p1.orgA), { [a1!]: 'App.A1', [a2!]: 'App.A2' }],
      ['site-restricted', await orgClient(f.p1.id, f.p1.orgA, [f.p1.siteA1]), { [a1!]: 'App.A1' }],
      ['empty site allowlist', await orgClient(f.p1.id, f.p1.orgA, []), {}],
      ['other partner', await partnerClient(f.p2.id), { [c1!]: 'App.C1' }],
    ];
    for (const [name, caller, expected] of callers) {
      const listed = await caller.list({ include, filter: missingOnly });
      const seen = Object.fromEntries(listed.map((row) => [row.id, row.projections!.brokenInstall!.packages]));
      expect(seen, name).toEqual(expected);
    }
  });

  runDb('class all carries the empty value on asset rows', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertRecords(f.p1.orgA, device!, [{ packageId: 'Zoom.Zoom', failedVersion: '6.4.1', openedAt: at('2026-12-10T08:00:00Z') }]);
    const [manual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerClient(f.p1.id);

    const rows = await partner.list({ class: 'all', include });
    const value = Object.fromEntries(rows.map((row) => [row.id, row.projections?.brokenInstall]));
    expect(value[device!]).toMatchObject({ count: 1, packageId: 'Zoom.Zoom' });
    expect(value[manual!]).toEqual(none);
  });

  runDb('the Missing apps CSV writes every open package of the device', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'broken-csv' }]).then(([device]) =>
      insertRecords(f.p1.orgA, device!, [
        { packageId: 'Zoom.Zoom', failedVersion: '6.4.1', openedAt: at('2026-12-10T08:00:00Z') },
        { packageId: 'Git.Git', failedVersion: '2.47.1', openedAt: at('2026-12-11T08:00:00Z') },
      ]));
    const partner = await partnerClient(f.p1.id);
    const csv = await partner.exportCsv({
      query: listQuery({ include, filter: missingOnly }),
      columns: ['hostname'],
      projectionColumns: [{ header: 'Missing app', projection: 'brokenInstall', field: 'packages' }],
    });
    const [header, row, ...rest] = csv.trim().split('\n');
    expect(header).toContain('Missing app');
    expect(row).toContain('broken-csv');
    expect(row).toContain('Git.Git, Zoom.Zoom');
    expect(rest).toEqual([]);
  });
});

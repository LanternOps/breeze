/**
 * The software report, `GET /reports/data/software-inventory` and the
 * assistant's `software_inventory` export list the applications that agents
 * report (#14914 wave 1), on real Postgres as `breeze_app`.
 *
 * Every inventory here is written by the ingest service the agent route calls,
 * so a removed title, a rejected report and a repeated title have the shape
 * they have in production. Only the size case writes rows directly.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { SoftwareInventoryItem, SoftwareInventoryObservationV2 } from '@breeze/shared';

import { withDbAccessContext } from '../../db';
import {
  deviceGroupMemberships,
  deviceGroups,
  devices,
  deviceSoftware,
  organizationUsers,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { reportRoutes } from '../../routes/reports';
import { DATASET_ADAPTERS, EXPORT_DATASETS } from '../../services/aiToolsExportDatasets';
import { createAccessToken } from '../../services/jwt';
import { ingestSoftwareInventoryReport } from '../../services/softwareInventoryObservations';
import { getOrCreateUnassignedPoolOrg } from '../../services/unassignedPool/poolOrg';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { insertDevices } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/reports', reportRoutes);

type ReportRow = {
  softwareName: string;
  version: string | null;
  publisher: string | null;
  installDate: string | null;
  deviceHostname: string;
};
type DataRow = {
  id: string;
  name: string;
  version: string | null;
  publisher: string | null;
  installDate: string | null;
  isSystem: boolean | null;
  deviceId: string;
  deviceHostname: string;
};
type DataBody = {
  data: DataRow[];
  summary: Array<{ name: string; version: string | null; deviceCount: number | string }>;
  total: number;
};
type Item = Partial<SoftwareInventoryItem> & { name: string };

function observation(items: Item[], overrides: Partial<SoftwareInventoryObservationV2> = {}): SoftwareInventoryObservationV2 {
  return {
    schemaVersion: 2,
    observationId: randomUUID(),
    collectorVersion: '1.0.0',
    observedAt: '2026-12-01T12:00:00.000Z',
    completeness: 'complete',
    expectedSources: ['windows:registry:hklm64'],
    succeededSources: ['windows:registry:hklm64'],
    failedSources: [],
    truncated: false,
    itemCount: items.length,
    items: items as SoftwareInventoryItem[],
    ...overrides,
  };
}

let clock = Date.parse('2026-12-01T12:00:00Z');
/** One agent report, received after every earlier one. */
async function agentReports(orgId: string, deviceId: string, items: Item[], overrides?: Partial<SoftwareInventoryObservationV2>) {
  clock += 60_000;
  return ingestSoftwareInventoryReport({
    device: { id: deviceId, orgId, agentVersion: '1.0.0' },
    report: observation(items, overrides),
    receivedAt: new Date(clock),
  });
}

async function orgCaller(partnerId: string, orgId: string, siteIds?: string[]) {
  const user = await createUser({ partnerId, orgId, email: `sr-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const ok = async (res: Response) => {
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return res.json();
  };
  return {
    report: async (filters: Record<string, unknown> = {}): Promise<ReportRow[]> => {
      const body = await ok(await app.request('/reports/generate', {
        method: 'POST', headers, body: JSON.stringify({ type: 'software_inventory', config: { filters } }),
      })) as { data: { rows: ReportRow[]; rowCount: number } };
      expect(body.data.rowCount).toBe(body.data.rows.length);
      return body.data.rows;
    },
    data: async (query = ''): Promise<DataBody> =>
      await ok(await app.request(`/reports/data/software-inventory${query}`, { headers })) as DataBody,
  };
}

/** Two organizations; the first has two sites and a device without inventory. */
async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const site1 = await createSite({ orgId: orgA.id });
  const site2 = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const [a1, a2, bare, b1] = await insertDevices([
    { orgId: orgA.id, siteId: site1.id, hostname: 'a1' },
    { orgId: orgA.id, siteId: site2.id, hostname: 'a2' },
    { orgId: orgA.id, siteId: site1.id, hostname: 'bare' },
    { orgId: orgB.id, siteId: siteB.id, hostname: 'b1' },
  ]);
  return { partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, site1: site1.id, site2: site2.id, a1: a1!, a2: a2!, bare: bare!, b1: b1! };
}
type Seed = Awaited<ReturnType<typeof seed>>;

async function seedInventory(f: Seed) {
  await agentReports(f.orgA, f.a1, [
    { name: 'Editor', version: '2.0', vendor: 'Acme', installDate: '2026-03-04' },
    { name: 'Old Tool', version: '1.0', vendor: 'Acme' },
  ]);
  // The next report no longer has Old Tool: it was removed from the device.
  await agentReports(f.orgA, f.a1, [{ name: 'Editor', version: '2.1', vendor: 'Acme', installDate: '2026-03-04' }]);
  await agentReports(f.orgA, f.a2, [{ name: 'Browser', version: '9' }]);
  await agentReports(f.orgB, f.b1, [{ name: 'Foreign App', version: '1' }]);
  // A row of the former table is not a source any more.
  await getTestDb().insert(deviceSoftware).values({ deviceId: f.a1, name: 'Former table', version: '0' });
}

const EDITOR: ReportRow = { softwareName: 'Editor', version: '2.1', publisher: 'Acme', installDate: '2026-03-04', deviceHostname: 'a1' };
const BROWSER: ReportRow = { softwareName: 'Browser', version: '9', publisher: null, installDate: null, deviceHostname: 'a2' };

/** The export the assistant runs for an agent principal, as `breeze_app`. */
async function assistantExport(orgId: string, frame: string[], sites?: string[]): Promise<ReportRow[]> {
  const auth = {
    orgId,
    partnerId: null,
    accessibleOrgIds: [orgId],
    canAccessOrg: (id: string) => id === orgId,
    principal: { kind: 'ai_agent', agentId: randomUUID(), runId: randomUUID() },
    allowedDeviceIds: frame,
    ...(sites ? { allowedSiteIds: sites, canAccessSite: (s: string | null | undefined) => !!s && sites.includes(s) } : {}),
  } as unknown as AuthContext;
  return withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId], userId: null }, async () => {
    const pager = await DATASET_ADAPTERS.software_inventory.createPager({
      auth, orgId, filters: {}, deviceIds: null, runTargets: frame, siteId: null, pageSize: 500, maxRows: 200_000,
      exportGrants: { datasets: [...EXPORT_DATASETS], sensitiveGates: [] }, notes: [],
    });
    const page = await pager(null);
    expect(page.nextCursor).toBeNull();
    return page.rows as ReportRow[];
  });
}

describe('software report source (#14914)', () => {
  runDb('lists what each device\'s last accepted report holds, in one organization', async () => {
    const f = await seed();
    await seedInventory(f);
    const caller = await orgCaller(f.partnerId, f.orgA);

    // No removed title, no other organization, no row for the device without inventory.
    expect(await caller.report()).toEqual([BROWSER, EDITOR]);

    const body = await caller.data();
    expect(body.data).toEqual([
      { id: expect.any(String), name: 'Browser', version: '9', publisher: null, installDate: null, isSystem: null, deviceId: f.a2, deviceHostname: 'a2' },
      { id: expect.any(String), name: 'Editor', version: '2.1', publisher: 'Acme', installDate: '2026-03-04', isSystem: null, deviceId: f.a1, deviceHostname: 'a1' },
    ]);
    expect(body.total).toBe(2);
    expect(body.summary.map((s) => [s.name, s.version, Number(s.deviceCount)]).sort()).toEqual([['Browser', '9', 1], ['Editor', '2.1', 1]]);
  });

  runDb('gives a site-limited caller the devices of the allowed sites only', async () => {
    const f = await seed();
    await seedInventory(f);
    const limited = await orgCaller(f.partnerId, f.orgA, [f.site1]);

    expect(await limited.report()).toEqual([EDITOR]);
    // Naming a device of the other site does not widen it.
    expect(await limited.report({ deviceIds: [f.a1, f.a2] })).toEqual([EDITOR]);
    const body = await limited.data();
    expect(body.data.map((row) => row.name)).toEqual(['Editor']);
    expect(body.summary.map((row) => row.name)).toEqual(['Editor']);
    expect(body.total).toBe(1);

    const none = await orgCaller(f.partnerId, f.orgA, []);
    expect(await none.data()).toEqual({ data: [], summary: [], total: 0 });
  });

  runDb('the assistant\'s export reads the same rows, inside its device frame and sites', async () => {
    const f = await seed();
    await seedInventory(f);

    expect(await assistantExport(f.orgA, [f.a1, f.a2, f.bare, f.b1])).toEqual([BROWSER, EDITOR]);
    expect(await assistantExport(f.orgA, [f.a2])).toEqual([BROWSER]);
    expect(await assistantExport(f.orgA, [f.a1, f.a2], [f.site1])).toEqual([EDITOR]);
  });

  runDb('a report that ingest does not accept leaves the list as it was', async () => {
    const f = await seed();
    await seedInventory(f);
    const partial = await agentReports(f.orgA, f.a1, [{ name: 'Half read' }], { completeness: 'partial', succeededSources: [], failedSources: [] });
    expect(partial.acceptedForInventory).toBe(false);

    expect(await (await orgCaller(f.partnerId, f.orgA)).report()).toEqual([BROWSER, EDITOR]);
  });

  runDb('lists a title once per device and version, however often the agent reports it', async () => {
    const f = await seed();
    // One title in two registry views and in two user profiles, one of them
    // spelled differently, and a second version of it side by side.
    await agentReports(f.orgA, f.a1, [
      { name: 'Chat', version: '5', vendor: 'Acme', installDate: '2026-02-02', installLocation: 'C:\\Users\\one' },
      { name: 'Chat', version: '5', vendor: 'Acme', installDate: '2026-01-01', installLocation: 'C:\\Users\\two' },
      { name: 'CHAT', version: '5', vendor: 'ACME' },
      { name: 'Chat', version: '6', vendor: 'Acme' },
      { name: 'No version' },
      { name: 'No version' },
      // One name from two vendors is two titles, as in the Titles list.
      { name: 'Viewer', version: '1', vendor: 'Acme' },
      { name: 'Viewer', version: '1', vendor: 'Other' },
    ]);
    await agentReports(f.orgA, f.a2, [{ name: 'Chat', version: '5', vendor: 'Acme' }]);
    const caller = await orgCaller(f.partnerId, f.orgA);

    const key = (r: { version: string | null; deviceHostname: string }, name: string) => `${name.toLowerCase()}|${r.version}|${r.deviceHostname}`;
    const expected = ['chat|5|a1', 'chat|5|a2', 'chat|6|a1', 'no version|null|a1', 'viewer|1|a1', 'viewer|1|a1'];
    const rows = await caller.report();
    expect(rows.map((r) => key(r, r.softwareName)).sort()).toEqual(expected);
    expect(rows.filter((r) => r.softwareName === 'Viewer').map((r) => r.publisher)).toEqual(['Acme', 'Other']);
    // The earliest known install date of the repeated rows.
    expect(rows.find((r) => r.version === '5' && r.deviceHostname === 'a1')?.installDate).toBe('2026-01-01');

    const body = await caller.data();
    expect(body.data.map((r) => key(r, r.name)).sort()).toEqual(expected);
    expect(body.total).toBe(6);
    expect(body.summary.map((s) => [s.name.toLowerCase(), s.version, Number(s.deviceCount)])).toEqual([
      ['chat', '5', 2], ['chat', '6', 1], ['no version', null, 1], ['viewer', '1', 1],
    ]);

    // Pages neither repeat nor skip a row.
    const paged: string[] = [];
    for (let offset = 0; offset < 6; offset += 1) {
      const page = await caller.data(`?limit=1&offset=${offset}`);
      expect(page.total).toBe(6);
      expect(page.data).toHaveLength(1);
      paged.push(key(page.data[0]!, page.data[0]!.name));
    }
    expect(paged.sort()).toEqual(expected);
  });

  runDb('pages rows with equal names without a gap or a repeat', async () => {
    const f = await seed();
    const more = await insertDevices(Array.from({ length: 8 }, (_, i) => ({ orgId: f.orgA, siteId: f.site1, hostname: `eq${i}` })));
    // One name throughout: ten devices, two versions, two vendors, repeated rows.
    for (const device of [f.a1, f.a2, ...more]) {
      await agentReports(f.orgA, device, [
        { name: 'Same', version: '1', vendor: 'Acme', installLocation: 'C:\\one' },
        { name: 'Same', version: '1', vendor: 'Acme', installLocation: 'C:\\two' },
        { name: 'Same', version: '1', vendor: 'Other' },
        { name: 'Same', version: '2', vendor: 'Acme' },
      ]);
    }
    const caller = await orgCaller(f.partnerId, f.orgA);
    const ids = (await caller.data()).data.map((row) => row.id);
    expect(new Set(ids).size).toBe(30);
    // Equal names are ordered by the row's own key.
    expect(ids).toEqual([...ids].sort());
    for (const limit of [1, 7]) {
      const walked: string[] = [];
      for (let offset = 0; offset < 30; offset += limit) {
        walked.push(...(await caller.data(`?limit=${limit}&offset=${offset}`)).data.map((row) => row.id));
      }
      expect(walked).toEqual(ids);
    }
  });

  runDb('keeps the device conditions: Quick Support, decommissioned, parked and device group', async () => {
    const f = await seed();
    await seedInventory(f);
    const [quick, retired] = await insertDevices([
      { orgId: f.orgA, siteId: f.site1, hostname: 'quick', isEphemeral: true },
      { orgId: f.orgA, siteId: f.site1, hostname: 'retired' },
    ]);
    await agentReports(f.orgA, quick!, [{ name: 'Quick App' }]);
    await agentReports(f.orgA, retired!, [{ name: 'Retired App' }]);
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, retired!));
    const caller = await orgCaller(f.partnerId, f.orgA);

    expect((await caller.report()).map((r) => r.softwareName)).toEqual(['Browser', 'Editor']);
    // The raw data route has never left out decommissioned devices.
    expect((await caller.data()).data.map((r) => r.name)).toEqual(['Browser', 'Editor', 'Retired App']);

    const [group] = await getTestDb().insert(deviceGroups).values({ orgId: f.orgA, name: 'Second site' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values({ groupId: group!.id, deviceId: f.a2, orgId: f.orgA });
    expect(await caller.report({ groupIds: [group!.id] })).toEqual([BROWSER]);

    // Parked: the device's organization is a holding organization.
    const holding = await getOrCreateUnassignedPoolOrg(f.partnerId);
    const [parked] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      return tx.execute<{ id: string }>(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
        VALUES (${holding.orgId}, ${holding.siteId}, ${randomUUID()}, 'parked', 'windows', '11', 'amd64', '1.0.0')
        RETURNING id`);
    });
    expect((await agentReports(holding.orgId, parked!.id, [{ name: 'Parked App' }])).acceptedForInventory).toBe(true);
    expect(await assistantExport(holding.orgId, [parked!.id])).toEqual([]);
  });

  runDb('1,000 devices with 200 titles: every row, and a bounded result', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    await getTestDb().execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${org.id}::uuid, ${site.id}::uuid, ${randomUUID()} || '-' || n, 'WORKSTATION-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1.0.0'
      FROM generate_series(1, 1000) n`);
    // Ten statements without row triggers: one statement of 200,000 rows takes
    // over a minute with the partner export trigger, which this case does not test.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (let first = 1; first <= 200; first += 20) {
        await tx.execute(sql`
          INSERT INTO software_inventory (device_id, org_id, name, version, vendor, install_date, last_seen)
          SELECT d.id, d.org_id, 'Typical application title ' || lpad(t::text, 3, '0'), '12.' || t || '.4567', 'Typical Vendor Corporation', '2026-01-01', now()
          FROM devices d CROSS JOIN generate_series(${first}::int, ${first + 19}::int) t
          WHERE d.org_id = ${org.id}::uuid`);
      }
    });
    await getTestDb().execute(sql`ANALYZE software_inventory`);
    const frame = (await getTestDb().select({ id: devices.id }).from(devices).where(eq(devices.orgId, org.id))).map((d) => d.id);

    const before = process.memoryUsage().heapUsed;
    const rows = await assistantExport(org.id, frame);
    const heapMb = (process.memoryUsage().heapUsed - before) / 1024 ** 2;
    const jsonMb = Buffer.byteLength(JSON.stringify(rows)) / 1024 ** 2;

    expect(rows).toHaveLength(200_000);
    expect(jsonMb).toBeLessThan(60);
    expect(heapMb).toBeLessThan(400);

    // The data route stays at its page size.
    const page = await (await orgCaller(partner.id, org.id)).data('?limit=5000');
    expect(page.data).toHaveLength(1000);
    expect(page.total).toBe(200_000);
  }, 60_000);
});

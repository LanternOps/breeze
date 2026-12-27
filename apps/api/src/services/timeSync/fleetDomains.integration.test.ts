import '../../__tests__/integration/setup';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { expect, it } from 'vitest';
import type { TimeSyncFindingCode, TimeSyncStatusMethod } from '@breeze/shared';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { devices, deviceTimeStatus } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  createOrganization,
  createPartner,
  createSite,
} from '../../__tests__/integration/db-utils';
import { getTestDb } from '../../__tests__/integration/setup';
import {
  FleetTimeForbidden,
  listFleetTimeStatus,
  type FleetTimeFilters,
} from './fleet';
import { listFleetTimeDomains } from './fleetDomains';

const PAGE = 50;
type Status = {
  domain?: string | null;
  findings?: TimeSyncFindingCode[];
  method?: TimeSyncStatusMethod;
  pdc?: boolean;
  source?: string;
  enforcementFailed?: boolean;
};

async function addDevices(
  orgId: string,
  siteId: string,
  prefix: string,
  rows: Array<Status | null>,
) {
  const inserted = await getTestDb()
    .insert(devices)
    .values(
      rows.map((_, i) => ({
        orgId,
        siteId,
        agentId: randomUUID(),
        hostname: `${prefix}-${String(i).padStart(3, '0')}`,
        osType: 'windows' as const,
        osVersion: 'Server',
        architecture: 'x64',
        agentVersion: '1.0.0',
      })),
    )
    .returning();
  const now = new Date();
  const statuses = inserted.flatMap((device, i) => {
    const status = rows[i];
    if (!status) return [];
    return [
      {
        deviceId: device.id,
        orgId,
        collectedAt: now,
        receivedAt: now,
        statusMethod: status.method ?? ('provider_api' as const),
        findings: status.findings ?? [],
        source: status.source ?? null,
        domainDns: status.domain ?? null,
        domainRole: status.pdc ? ('pdc_emulator' as const) : ('member' as const),
        pdcName: status.domain ? 'PDC' : null,
        timezoneAutoUpdate: 'on' as const,
        ...(status.enforcementFailed
          ? {
              enforcement: {
                ntp: {
                  resultId: randomUUID(),
                  fingerprint: 'f',
                  at: now.toISOString(),
                  outcome: 'failed' as const,
                  reason: 'exec_failed' as const,
                  before: {},
                  after: {},
                  error: 'refused',
                },
                timezone: null,
              },
            }
          : {}),
      },
    ];
  });
  if (statuses.length) await getTestDb().insert(deviceTimeStatus).values(statuses);
  return inserted;
}

async function fixture() {
  const partner = (await createPartner())!;
  const a = (await createOrganization({ partnerId: partner.id }))!;
  const b = (await createOrganization({ partnerId: partner.id }))!;
  const a1 = (await createSite({ orgId: a.id }))!;
  const a2 = (await createSite({ orgId: a.id }))!;
  const b1 = (await createSite({ orgId: b.id }))!;
  // One domain with more devices than a page of the list holds.
  await addDevices(a.id, a1.id, 'big', [
    { domain: 'big.example', pdc: true, source: 'time.example.net' },
    ...Array.from({ length: PAGE + 5 }, (_, i) => ({
      domain: 'big.example',
      findings: (i === PAGE + 4 ? ['sync_stale'] : []) as TimeSyncFindingCode[],
    })),
  ]);
  await addDevices(a.id, a2.id, 'other-site', [
    { domain: 'big.example' },
    { domain: 'aaa.example' },
  ]);
  await addDevices(a.id, a1.id, 'none', [
    { domain: null },
    null,
    { domain: null, method: 'unavailable' },
  ]);
  // The same domain name in another organization is another domain.
  await addDevices(b.id, b1.id, 'b', [
    { domain: 'big.example', findings: ['source_local_clock'] },
    { domain: 'zzz.example' },
    // Only a policy that enforces NTP would make this a finding.
    { domain: 'zzz.example', enforcementFailed: true },
  ]);
  const context: DbAccessContext = {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: [a.id, b.id],
    accessiblePartnerIds: [partner.id],
    currentPartnerId: partner.id,
  };
  const auth = {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: [a.id, b.id],
    orgCondition: (column: never) => inArray(column, [a.id, b.id]),
    canAccessOrg: (id: string) => [a.id, b.id].includes(id),
  } as unknown as AuthContext;
  const orgContext: DbAccessContext = {
    scope: 'organization',
    orgId: a.id,
    accessibleOrgIds: [a.id],
    accessiblePartnerIds: [],
    currentPartnerId: partner.id,
  };
  const siteAuth = {
    scope: 'organization',
    orgId: a.id,
    accessibleOrgIds: [a.id],
    allowedSiteIds: [a2.id],
    orgCondition: (column: never) => eq(column, a.id),
    canAccessOrg: (id: string) => id === a.id,
  } as unknown as AuthContext;
  return { a, b, a1, a2, b1, context, auth, orgContext, siteAuth };
}

const sum = (rows: Array<{ devices: number }>) =>
  rows.reduce((total, row) => total + row.devices, 0);

it('counts every device of every domain, worst health first, and adds up to the list', async () => {
  const f = await fixture();
  await withDbAccessContext(f.context, async () => {
    const value = await listFleetTimeDomains({}, f.auth);
    expect(
      value.data.map((d) => [d.orgId, d.domainDns, d.devices, d.health]),
    ).toEqual([
      [f.b.id, 'big.example', 1, { healthy: 0, warning: 0, critical: 1, unknown: 0 }],
      [f.a.id, 'big.example', PAGE + 7, { healthy: PAGE + 6, warning: 1, critical: 0, unknown: 0 }],
      [f.a.id, null, 3, { healthy: 1, warning: 0, critical: 0, unknown: 2 }],
      [f.a.id, 'aaa.example', 1, { healthy: 1, warning: 0, critical: 0, unknown: 0 }],
      [f.b.id, 'zzz.example', 2, { healthy: 2, warning: 0, critical: 0, unknown: 0 }],
    ]);
    expect(value).toMatchObject({ total: 5, page: 1, limit: 50 });
    expect(value.data[1]).toMatchObject({
      orgName: f.a.name,
      pdcEnrolled: true,
      pdc: { hostname: 'big-000', view: { status: { source: 'time.example.net' } } },
    });
    expect(value.data[2]).toMatchObject({ pdcExpected: false, pdc: null });
    expect(sum(value.data)).toBe((await listFleetTimeStatus({}, f.auth)).total);
    // The pages of the domains do not overlap and leave none out.
    const pages = [];
    for (const page of [1, 2, 3])
      pages.push(...(await listFleetTimeDomains({ page, limit: 2 }, f.auth)).data);
    expect(pages).toEqual(value.data);
  });
});

it('gives for each number exactly the devices that the list gives for it', async () => {
  const f = await fixture();
  await withDbAccessContext(f.context, async () => {
    for (const filters of [
      {},
      { health: 'healthy' },
      { health: 'warning' },
      { health: 'unknown' },
      { finding: 'sync_stale' },
      { role: 'pdc_emulator' },
      { siteId: f.a2.id },
      { orgId: f.b.id },
      { domain: 'big.example' },
      { noDomain: true },
    ] as FleetTimeFilters[]) {
      const { data } = await listFleetTimeDomains(filters, f.auth);
      expect(sum(data), JSON.stringify(filters)).toBe(
        (await listFleetTimeStatus({ ...filters, limit: 1 }, f.auth)).total,
      );
    }
    for (const row of (await listFleetTimeDomains({}, f.auth)).data) {
      const own = {
        orgId: row.orgId,
        limit: 1,
        ...(row.domainDns === null ? { noDomain: true } : { domain: row.domainDns }),
      };
      expect((await listFleetTimeStatus(own, f.auth)).total).toBe(row.devices);
      for (const [health, count] of Object.entries(row.health))
        expect(
          (await listFleetTimeStatus({ ...own, health } as FleetTimeFilters, f.auth)).total,
          `${row.domainDns} ${health}`,
        ).toBe(count);
    }
  });
});

it('counts only the sites and the organization that the person may see', async () => {
  const f = await fixture();
  await withDbAccessContext(f.orgContext, async () => {
    const value = await listFleetTimeDomains({}, f.siteAuth);
    expect(value.data.map((d) => [d.orgId, d.domainDns, d.devices])).toEqual([
      [f.a.id, 'aaa.example', 1],
      [f.a.id, 'big.example', 1],
    ]);
    // The time source of the domain is at a site this person does not see.
    expect(value.data[1]).toMatchObject({ pdcEnrolled: false, pdc: null });
    expect(value.total).toBe(2);
    await expect(
      listFleetTimeDomains({ orgId: f.b.id }, f.siteAuth),
    ).rejects.toBeInstanceOf(FleetTimeForbidden);
  });
});

it('takes an empty domain name for no domain, in the filter and in the groups', async () => {
  const f = await fixture();
  const org = (await createOrganization({ partnerId: f.context.currentPartnerId! }))!;
  const site = (await createSite({ orgId: org.id }))!;
  await addDevices(org.id, site.id, 'empty', [
    { domain: '', findings: ['sync_stale'] },
    { domain: null, findings: ['sync_stale'] },
    { domain: 'named.example', findings: ['sync_stale'] },
  ]);
  const context = { ...f.context, accessibleOrgIds: [org.id] };
  const auth = {
    ...f.auth,
    accessibleOrgIds: [org.id],
    orgCondition: (column: never) => eq(column, org.id),
    canAccessOrg: (id: string) => id === org.id,
  } as unknown as AuthContext;
  await withDbAccessContext(context, async () => {
    expect((await listFleetTimeStatus({ noDomain: true }, auth)).total).toBe(2);
    // With and without a finding the devices are read in different ways.
    for (const filters of [{}, { finding: 'sync_stale' }] as FleetTimeFilters[])
      expect(
        (await listFleetTimeDomains(filters, auth)).data.map((d) => [d.domainDns, d.devices]),
        JSON.stringify(filters),
      ).toEqual([
        ['named.example', 1],
        [null, 2],
      ]);
  });
});

it('counts more devices than one read of the database gives', async () => {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  await addDevices(org.id, site.id, 'many', Array.from({ length: 1005 }, () => ({ domain: 'many.example' })));
  const context: DbAccessContext = {
    scope: 'organization',
    orgId: org.id,
    accessibleOrgIds: [org.id],
    accessiblePartnerIds: [],
    currentPartnerId: partner.id,
  };
  const auth = {
    scope: 'organization',
    orgId: org.id,
    accessibleOrgIds: [org.id],
    orgCondition: (column: never) => eq(column, org.id),
    canAccessOrg: (id: string) => id === org.id,
  } as unknown as AuthContext;
  await withDbAccessContext(context, async () => {
    expect((await listFleetTimeDomains({}, auth)).data).toMatchObject([
      { domainDns: 'many.example', devices: 1005, health: { healthy: 1005 } },
    ]);
  });
});

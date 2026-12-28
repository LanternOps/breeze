import './setup';

import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import {
  devicePatches,
  devices,
  deviceVulnerabilities,
  organizationUsers,
  patchApprovals,
  patches,
  softwareInventory,
  softwareProductResolutions,
  softwareProducts,
  softwareVulnerabilities,
  tickets,
  vulnerabilities,
  vulnerabilitySources,
} from '../../db/schema';
import { vulnerabilityRoutes } from '../../routes/vulnerabilities';
import { clearPermissionCache } from '../../services/permissions';
import { fetchFleetFindingRows } from '../../services/vulnerabilityFleetQueries';
import { computeStats, filterFindings, groupFindings } from '../../services/vulnerabilityFleetAggregation';
import { getTestDb } from './setup';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';

/**
 * #2262 — the fleet "By software" queue, its drawer and the stat cards now
 * aggregate in Postgres instead of loading every finding into JS. These tests
 * run the SQL against real Postgres: the drawer's device rollup contract, the
 * lazy per-device drill-down, and a differential check that the SQL list and
 * stats agree with the (still-shipped, device-tab) JS reducers over the same
 * data.
 */

const runDb = it.runIf(!!process.env.DATABASE_URL);

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/vulnerabilities', vulnerabilityRoutes);
  return app;
}

async function get<T>(env: TestEnvironment, path: string): Promise<{ status: number; body: T }> {
  const res = await buildApp().request(`/api/v1/vulnerabilities${path}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });
  return { status: res.status, body: (await res.json()) as T };
}

beforeEach(async () => {
  await withSystemDbAccessContext(async () => {
    await db.delete(patchApprovals);
    await db.delete(devicePatches);
    await db.delete(patches);
    await db.delete(deviceVulnerabilities);
    await db.delete(softwareVulnerabilities);
    await db.delete(softwareProductResolutions);
    await db.delete(softwareProducts);
    await db.delete(vulnerabilities);
    await db.delete(vulnerabilitySources);
  });
});

let seq = 0;

async function seedDevice(env: TestEnvironment, name: string, opts: { siteId?: string; osType?: 'windows' | 'macos' | 'linux'; orgId?: string } = {}) {
  seq += 1;
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: opts.orgId ?? env.organization.id,
      siteId: opts.siteId ?? env.site.id,
      agentId: `vuln-rollup-${name}-${Date.now()}-${seq}`,
      hostname: name,
      osType: opts.osType ?? 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'offline',
    })
    .returning({ id: devices.id });
  if (!device) throw new Error('failed to seed device');
  return device.id;
}

async function seedInventory(env: TestEnvironment, deviceId: string, name: string, vendor: string | null, version: string | null, orgId?: string) {
  const [row] = await getTestDb()
    .insert(softwareInventory)
    .values({ deviceId, orgId: orgId ?? env.organization.id, name, vendor, version })
    .returning({ id: softwareInventory.id });
  if (!row) throw new Error('failed to seed inventory');
  return row.id;
}

async function seedCve(cveId: string, opts: { severity?: 'low' | 'medium' | 'high' | 'critical' | null; kev?: boolean; patch?: boolean; epss?: string | null } = {}) {
  const [row] = await getTestDb()
    .insert(vulnerabilities)
    .values({
      cveId,
      source: 'nvd',
      description: `${cveId} rollup test`,
      severity: opts.severity === undefined ? 'high' : opts.severity,
      cvssVersion: '3.1',
      cvssScore: '7.5',
      epssScore: opts.epss ?? null,
      knownExploited: opts.kev ?? false,
      patchAvailable: opts.patch ?? true,
      rawPayload: { test: true },
    })
    .returning({ id: vulnerabilities.id });
  if (!row) throw new Error('failed to seed cve');
  return row.id;
}

async function seedFinding(env: TestEnvironment, deviceId: string, vulnerabilityId: string, opts: {
  softwareInventoryId?: string | null;
  status?: 'open' | 'patched' | 'mitigated' | 'accepted';
  riskScore?: string;
  acceptedUntil?: Date;
  detectedAt?: Date;
  orgId?: string;
  ticketId?: string;
} = {}) {
  const [row] = await getTestDb()
    .insert(deviceVulnerabilities)
    .values({
      orgId: opts.orgId ?? env.organization.id,
      ticketId: opts.ticketId,
      deviceId,
      vulnerabilityId,
      softwareInventoryId: opts.softwareInventoryId ?? null,
      status: opts.status ?? 'open',
      riskScore: opts.riskScore ?? '7.50',
      acceptedUntil: opts.acceptedUntil,
      detectedAt: opts.detectedAt ?? new Date('2026-06-23T12:00:00Z'),
    })
    .returning({ id: deviceVulnerabilities.id });
  if (!row) throw new Error('failed to seed finding');
  return row.id;
}

/**
 * One outdated Chrome on three devices (two on 140, one on 141) with four CVEs
 * each, plus a Firefox finding and a Windows OS finding so the fleet has more
 * than one group. Returns the ids the assertions need.
 */
async function seedChromeFleet(env: TestEnvironment) {
  const d1 = await seedDevice(env, 'rollup-ws-01');
  const d2 = await seedDevice(env, 'rollup-ws-02');
  const d3 = await seedDevice(env, 'rollup-ws-03');
  const chrome1 = await seedInventory(env, d1, 'Google Chrome', 'Google LLC', '140.0.1');
  const chrome2 = await seedInventory(env, d2, 'Google Chrome', 'Google LLC', '140.0.1');
  const chrome3 = await seedInventory(env, d3, 'Google Chrome', 'Google LLC', '141.0.2');
  const firefox1 = await seedInventory(env, d1, 'Mozilla Firefox', 'Mozilla', '120.0');

  const cves = [
    await seedCve('CVE-2026-70001', { severity: 'critical', kev: true, epss: '0.91' }),
    await seedCve('CVE-2026-70002', { severity: 'high', patch: false }),
    await seedCve('CVE-2026-70003', { severity: 'medium', epss: '0.10' }),
    await seedCve('CVE-2026-70004', { severity: null }),
  ];
  const ffCve = await seedCve('CVE-2026-70100', { severity: 'low' });
  const osCve = await seedCve('CVE-2026-70200', { severity: 'high' });

  const open: Record<string, string[]> = { [d1]: [], [d2]: [], [d3]: [] };
  let accepted = '';
  const inventory: Record<string, string> = { [d1]: chrome1, [d2]: chrome2, [d3]: chrome3 };
  for (const deviceId of [d1, d2, d3]) {
    for (const [i, vulnId] of cves.entries()) {
      // d1's CVE-70003 is an accepted-risk waiver; everything else is open.
      if (deviceId === d1 && i === 2) {
        accepted = await seedFinding(env, deviceId, vulnId, {
          softwareInventoryId: inventory[deviceId],
          status: 'accepted',
          acceptedUntil: new Date(Date.now() + 5 * 864e5),
          riskScore: '5.00',
        });
        continue;
      }
      open[deviceId]!.push(
        await seedFinding(env, deviceId, vulnId, {
          softwareInventoryId: inventory[deviceId],
          riskScore: (9 - i).toFixed(2),
        }),
      );
    }
  }
  // #7499: "Ready" means Remediate would act on it: an approved, PENDING patch on
  // the device. One such patch advertises CVE-70001/70003 and (via Remediate's
  // product-identity fallback for third-party software) covers CVE-70004 too.
  // CVE-70002's catalog flag is off and nothing patches it → never Ready.
  seq += 1;
  const [chromePatch] = await getTestDb()
    .insert(patches)
    .values({
      source: 'third_party',
      externalId: `rollup-chrome-${Date.now()}-${seq}`,
      title: 'Google Chrome',
      cveIds: ['CVE-2026-70001', 'CVE-2026-70003'],
    })
    .returning({ id: patches.id });
  if (!chromePatch) throw new Error('failed to seed patch');
  for (const deviceId of [d1, d2, d3]) {
    await getTestDb()
      .insert(devicePatches)
      .values({ deviceId, orgId: env.organization.id, patchId: chromePatch.id, status: 'pending' });
  }
  await getTestDb()
    .insert(patchApprovals)
    .values({ partnerId: env.partner.id, patchId: chromePatch.id, status: 'approved' });

  await seedFinding(env, d1, ffCve, { softwareInventoryId: firefox1, riskScore: '3.00' });
  await seedFinding(env, d2, osCve, { softwareInventoryId: null, riskScore: '8.00', status: 'mitigated' });

  return { d1, d2, d3, cves, open, accepted };
}

const CHROME_KEY = 'sw:google chrome|google llc';

/** Strip fields whose value the JS reducer picks from an arbitrary "first" row
 *  so the differential compare only covers deterministic fields. */
function comparable<T extends { tickets: unknown }>(groups: T[]) {
  return groups.map((g) => ({ ...g, tickets: [] }));
}

describe('fleet software rollup (#2262)', () => {
  runDb('GET /software/:groupKey returns one row per DEVICE, not per device x CVE', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const { d1, d2, d3, open } = await seedChromeFleet(env);

    const { status, body } = await get<Record<string, unknown> & {
      group: { deviceCount: number; cveCount: number; versions: string[] };
      cves: Array<{ cveId: string; deviceCount: number; openDeviceCount: number }>;
      versions: Array<{ version: string; deviceCount: number }>;
      devices: Array<{
        deviceId: string;
        deviceName: string;
        installedVersions: string[];
        cveCount: number;
        openFindingCount: number;
        acceptedFindingCount: number;
        patchReadyFindingCount: number;
        worstOpenSeverity: string | null;
        maxOpenRiskScore: number | null;
        openFindingIds: string[];
      }>;
    }>(env, `/software/${encodeURIComponent(CHROME_KEY)}`);

    expect(status).toBe(200);
    // The per-device-per-CVE list is gone from the payload.
    expect(body).not.toHaveProperty('findings');
    expect(body.group.deviceCount).toBe(3);
    expect(body.group.cveCount).toBe(4);

    expect(body.devices.map((d) => d.deviceName)).toEqual(['rollup-ws-01', 'rollup-ws-02', 'rollup-ws-03']);
    const byId = new Map(body.devices.map((d) => [d.deviceId, d]));
    const dev1 = byId.get(d1)!;
    expect(dev1.cveCount).toBe(4);
    expect(dev1.openFindingCount).toBe(3);
    expect(dev1.acceptedFindingCount).toBe(1);
    // 70002 has no patch → 2 of d1's 3 open findings are patch-ready (#7499: via
    // the seeded approved pending patch, not the catalog flag).
    expect(dev1.patchReadyFindingCount).toBe(2);
    expect(dev1.worstOpenSeverity).toBe('critical');
    expect(dev1.maxOpenRiskScore).toBe(9);
    expect(dev1.installedVersions).toEqual(['140.0.1']);
    // Exactly the open ids — never the accepted one.
    expect([...dev1.openFindingIds].sort()).toEqual([...open[d1]!].sort());
    expect(byId.get(d2)!.openFindingIds.sort()).toEqual([...open[d2]!].sort());
    expect(byId.get(d3)!.installedVersions).toEqual(['141.0.2']);

    expect(body.versions).toEqual([
      { version: '140.0.1', deviceCount: 2 },
      { version: '141.0.2', deviceCount: 1 },
    ]);

    const cve3 = body.cves.find((c) => c.cveId === 'CVE-2026-70003')!;
    expect(cve3.deviceCount).toBe(3);
    expect(cve3.openDeviceCount).toBe(2);
    expect(body.cves.find((c) => c.cveId === 'CVE-2026-70001')!.openDeviceCount).toBe(3);
  });

  runDb('GET /:cveId/devices narrows to that CVE in SQL, every status, case-insensitive (#7071)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const { d1, d2, d3, accepted } = await seedChromeFleet(env);

    const { status, body } = await get<{
      cve: { cveId: string };
      findings: Array<{ deviceId: string; cveId: string; status: string; deviceVulnerabilityId: string }>;
    }>(env, '/cve-2026-70003/devices');
    expect(status).toBe(200);
    expect(body.cve.cveId).toBe('CVE-2026-70003');
    // One finding per device, the accepted waiver included; no other CVE leaks in.
    expect(body.findings.map((f) => f.deviceId).sort()).toEqual([d1, d2, d3].sort());
    expect(body.findings.every((f) => f.cveId === 'CVE-2026-70003')).toBe(true);
    expect(body.findings.find((f) => f.deviceId === d1)!.deviceVulnerabilityId).toBe(accepted);

    // Another tenant sees the catalog record but none of these findings.
    const other = await setupTestEnvironment({ scope: 'organization' });
    const cross = await get<{ findings: unknown[] }>(other, '/CVE-2026-70003/devices');
    expect(cross.status).toBe(200);
    expect(cross.body.findings).toEqual([]);
  });

  runDb('Ready counts only findings Remediate would act on, not the catalog flag (#7499)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dA = await seedDevice(env, 'ready-none');
    const dB = await seedDevice(env, 'ready-unapproved');
    const dC = await seedDevice(env, 'ready-approved');
    const acmeCve = await seedCve('CVE-2026-71001'); // catalog patch flag = true
    const lonelyCve = await seedCve('CVE-2026-71002'); // catalog patch flag = true
    const acmeA = await seedInventory(env, dA, 'Acme Agent', 'Acme', '1.0');
    const acmeB = await seedInventory(env, dB, 'Acme Agent', 'Acme', '1.0');
    const acmeC = await seedInventory(env, dC, 'Acme Agent', 'Acme', '1.0');
    const lonelyA = await seedInventory(env, dA, 'Lonely Tool', 'Lonely', '1.0');
    const fA = await seedFinding(env, dA, acmeCve, { softwareInventoryId: acmeA });
    const fB = await seedFinding(env, dB, acmeCve, { softwareInventoryId: acmeB });
    const fC = await seedFinding(env, dC, acmeCve, { softwareInventoryId: acmeC });
    await seedFinding(env, dA, lonelyCve, { softwareInventoryId: lonelyA });

    seq += 1;
    const mkPatch = async (suffix: string) => {
      const [p] = await getTestDb()
        .insert(patches)
        .values({ source: 'third_party', externalId: `ready-${suffix}-${Date.now()}-${seq}`, title: 'Acme Agent', cveIds: ['CVE-2026-71001'] })
        .returning({ id: patches.id });
      if (!p) throw new Error('failed to seed patch');
      return p.id;
    };
    const unapproved = await mkPatch('unapproved');
    const approved = await mkPatch('approved');
    await getTestDb().insert(devicePatches).values([
      { deviceId: dB, orgId: env.organization.id, patchId: unapproved, status: 'pending' },
      { deviceId: dC, orgId: env.organization.id, patchId: approved, status: 'pending' },
    ]);
    await getTestDb().insert(patchApprovals).values({ partnerId: env.partner.id, patchId: approved, status: 'approved' });
    // dA: no pending patch at all. dB: pending but NOT approved. dC: pending + approved.

    const key = (name: string, vendor: string) => `sw:${name.toLowerCase()}|${vendor.toLowerCase()}`;
    const list = await get<{ items: Array<{ groupKey: string; patchReadyFindingCount: number; patchReadyDeviceCount: number }> }>(env, '/software');
    const acme = list.body.items.find((g) => g.groupKey === key('Acme Agent', 'Acme'))!;
    const lonely = list.body.items.find((g) => g.groupKey === key('Lonely Tool', 'Lonely'))!;
    expect([acme.patchReadyFindingCount, acme.patchReadyDeviceCount]).toEqual([1, 1]);
    expect(lonely.patchReadyFindingCount).toBe(0);

    // The patch-ready filter means "has a Ready finding" — a group whose only
    // finding is unready must drop out, even though its catalog flag is set.
    const filtered = await get<{ items: Array<{ groupKey: string }> }>(env, '/software?status=open&patchAvailable=true');
    expect(filtered.body.items.map((g) => g.groupKey)).toEqual([key('Acme Agent', 'Acme')]);

    const stats = await get<{ patchReadyFindingCount: number }>(env, '/stats');
    expect(stats.body.patchReadyFindingCount).toBe(1);

    const detail = await get<{ devices: Array<{ deviceId: string; patchReadyFindingCount: number }> }>(env, `/software/${encodeURIComponent(key('Acme Agent', 'Acme'))}`);
    expect(Object.fromEntries(detail.body.devices.map((d) => [d.deviceId, d.patchReadyFindingCount]))).toEqual({ [dA]: 0, [dB]: 0, [dC]: 1 });

    for (const [deviceId, findingId, ready] of [[dA, fA, false], [dB, fB, false], [dC, fC, true]] as const) {
      const drill = await get<{ findings: Array<{ deviceVulnerabilityId: string; patchAvailable: boolean }> }>(
        env, `/software/${encodeURIComponent(key('Acme Agent', 'Acme'))}/devices/${deviceId}`,
      );
      expect(drill.body.findings.find((f) => f.deviceVulnerabilityId === findingId)!.patchAvailable).toBe(ready);
    }

    // And the device tab / CVE drawer rows (fetchFleetFindingRows) agree.
    const cveRows = await get<{ findings: Array<{ deviceId: string; patchAvailable: boolean }> }>(env, '/CVE-2026-71001/devices');
    expect(Object.fromEntries(cveRows.body.findings.map((f) => [f.deviceId, f.patchAvailable]))).toEqual({ [dA]: false, [dB]: false, [dC]: true });

    // #9533: the By-CVE lens agrees too — Ready is the resolver, the catalog
    // flag is only the vendor-fix signal ("Update to latest").
    const byCve = await get<{ items: Array<{ cveId: string; patchAvailable: boolean; patchReadyDeviceCount: number }> }>(env, '?status=open');
    const cveRow = (id: string) => byCve.body.items.find((r) => r.cveId === id)!;
    expect(cveRow('CVE-2026-71001')).toMatchObject({ patchAvailable: true, patchReadyDeviceCount: 1 });
    expect(cveRow('CVE-2026-71002')).toMatchObject({ patchAvailable: true, patchReadyDeviceCount: 0 });
    const byCveReady = await get<{ items: Array<{ cveId: string }> }>(env, '?status=open&patchAvailable=true');
    expect(byCveReady.body.items.map((r) => r.cveId)).toEqual(['CVE-2026-71001']);
    // A group with no Ready finding still reports its vendor fix.
    const lonelyRow = list.body.items.find((g) => g.groupKey === key('Lonely Tool', 'Lonely')) as unknown as { vendorFixAvailable: boolean };
    expect(lonelyRow.vendorFixAvailable).toBe(true);
  });

  runDb('GET /software/:groupKey 404s for a group the caller has no findings in', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    await seedChromeFleet(env);
    const other = await setupTestEnvironment({ scope: 'organization' });
    const { status } = await get(other, `/software/${encodeURIComponent(CHROME_KEY)}`);
    expect(status).toBe(404);
  });

  runDb('GET /software/:groupKey/devices/:deviceId drills into ONE device\'s findings in the group', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const { d1, accepted } = await seedChromeFleet(env);

    const { status, body } = await get<{ findings: Array<{ deviceId: string; cveId: string; status: string; deviceVulnerabilityId: string }> }>(
      env,
      `/software/${encodeURIComponent(CHROME_KEY)}/devices/${d1}`,
    );
    expect(status).toBe(200);
    // 4 Chrome findings (3 open + 1 accepted) — the Firefox finding on the same
    // device belongs to another group and must not appear.
    expect(body.findings).toHaveLength(4);
    expect(body.findings.every((f) => f.deviceId === d1)).toBe(true);
    expect(body.findings.map((f) => f.cveId).sort()).toEqual([
      'CVE-2026-70001',
      'CVE-2026-70002',
      'CVE-2026-70003',
      'CVE-2026-70004',
    ]);
    expect(body.findings.find((f) => f.deviceVulnerabilityId === accepted)?.status).toBe('accepted');
  });

  runDb('drill-down does not reach a device outside the caller\'s org or allowed sites', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const { d1 } = await seedChromeFleet(env);

    const foreign = await setupTestEnvironment({ scope: 'organization' });
    const cross = await get<{ findings: unknown[] }>(foreign, `/software/${encodeURIComponent(CHROME_KEY)}/devices/${d1}`);
    expect(cross.status).toBe(200);
    expect(cross.body.findings).toEqual([]);

    // Same org, but restricted to a different site → nothing.
    const siteB = await createSite({ orgId: env.organization.id, name: 'Rollup Site B' });
    await withSystemDbAccessContext(async () => {
      await db
        .update(organizationUsers)
        .set({ siteIds: [siteB.id] })
        .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    });
    await clearPermissionCache(env.user.id);
    const siteDenied = await get<{ findings: unknown[] }>(env, `/software/${encodeURIComponent(CHROME_KEY)}/devices/${d1}`);
    expect(siteDenied.status).toBe(200);
    expect(siteDenied.body.findings).toEqual([]);
    const drawerDenied = await get(env, `/software/${encodeURIComponent(CHROME_KEY)}`);
    expect(drawerDenied.status).toBe(404);
  });

  // Differential: the SQL aggregation must reproduce what the JS reducer
  // produced from the full row set, for every filter the route accepts.
  const FILTER_CASES: Array<{ qs: string; filters: Parameters<typeof filterFindings>[1]; search?: string }> = [
    { qs: '', filters: { status: 'open' } },
    { qs: '?status=all', filters: { status: 'all' } },
    { qs: '?status=accepted', filters: { status: 'accepted' } },
    { qs: '?status=mitigated', filters: { status: 'mitigated' } },
    { qs: '?status=all&severity=critical', filters: { status: 'all', severity: 'critical' } },
    { qs: '?status=all&kevOnly=true', filters: { status: 'all', kevOnly: true } },
    { qs: '?status=all&patchAvailable=true', filters: { status: 'all', patchAvailable: true } },
    { qs: '?status=accepted&expiringWithinDays=14', filters: { status: 'accepted', expiringWithinDays: 14 } },
    { qs: '?status=accepted&expiringWithinDays=1', filters: { status: 'accepted', expiringWithinDays: 1 } },
    { qs: '?status=all&search=chrome', filters: { status: 'all' }, search: 'chrome' },
    { qs: '?status=all&search=cve-2026-701', filters: { status: 'all' }, search: 'cve-2026-701' },
    { qs: '?status=all&search=windows', filters: { status: 'all' }, search: 'windows' },
  ];

  runDb('GET /software (SQL) matches the JS reducer across every filter', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    await seedChromeFleet(env);

    const rows = await withSystemDbAccessContext(() =>
      fetchFleetFindingRows({ status: 'all', orgId: env.organization.id }),
    );
    for (const c of FILTER_CASES) {
      const expected = groupFindings(filterFindings(rows, c.filters), { search: c.search });
      const { status, body } = await get<{ items: Parameters<typeof comparable>[0]; hasMore: boolean }>(env, `/software${c.qs}`);
      expect(status, c.qs).toBe(200);
      expect(comparable(body.items), c.qs).toEqual(comparable(expected));
      expect(body.hasMore).toBe(false);
    }
  });

  runDb('GET /stats (SQL) matches the JS reducer', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    await seedChromeFleet(env);

    const rows = await withSystemDbAccessContext(() =>
      fetchFleetFindingRows({ status: 'all', orgId: env.organization.id }),
    );
    const expected = computeStats(rows, new Date());
    const { status, body } = await get(env, '/stats');
    expect(status).toBe(200);
    expect(body).toEqual(expected);
    // Sanity: the fixture actually exercises every card.
    expect(expected.criticalOpen).toBe(3);
    expect(expected.kevCveCount).toBe(1);
    expect(expected.kevDeviceCount).toBe(3);
    expect(expected.acceptedExpiringSoon).toBe(1);
  });

  runDb('an OS finding (no software link) groups under os:<platform>', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const { d2 } = await seedChromeFleet(env);
    const { status, body } = await get<{ group: { name: string; kind: string }; devices: Array<{ deviceId: string; mitigatedFindingCount: number; openFindingIds: string[] }> }>(
      env,
      `/software/${encodeURIComponent('os:windows')}`,
    );
    expect(status).toBe(200);
    expect(body.group).toMatchObject({ kind: 'os', name: 'Windows OS updates' });
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]).toMatchObject({ deviceId: d2, mitigatedFindingCount: 1, openFindingIds: [] });
  });

  runDb('ticket numbers resolve on the group, the device rows and the drill-down', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const deviceId = await seedDevice(env, 'rollup-ticket');
    const inv = await seedInventory(env, deviceId, 'Zoom', 'Zoom Video', '5.0');
    const cve = await seedCve('CVE-2026-71001');
    const [ticket] = await getTestDb()
      .insert(tickets)
      .values({
        orgId: env.organization.id,
        partnerId: env.partner.id,
        ticketNumber: `ROLLUP-${Date.now()}-${seq}`,
        internalNumber: 'T-ROLLUP-1',
        subject: 'rollup fixture ticket',
        source: 'manual',
      } as never)
      .returning({ id: tickets.id });
    const findingId = await seedFinding(env, deviceId, cve, { softwareInventoryId: inv, ticketId: ticket!.id });

    const key = encodeURIComponent('sw:zoom|zoom video');
    const list = await get<{ items: Array<{ groupKey: string; tickets: unknown }> }>(env, '/software');
    expect(list.body.items.find((g) => g.groupKey === 'sw:zoom|zoom video')?.tickets).toEqual([{ id: ticket!.id, number: 'T-ROLLUP-1' }]);

    const detail = await get<{ group: { tickets: unknown }; devices: Array<{ tickets: unknown }> }>(env, `/software/${key}`);
    expect(detail.body.group.tickets).toEqual([{ id: ticket!.id, number: 'T-ROLLUP-1' }]);
    expect(detail.body.devices[0]!.tickets).toEqual([{ id: ticket!.id, number: 'T-ROLLUP-1' }]);

    const drill = await get<{ findings: Array<{ deviceVulnerabilityId: string; ticketId: string; ticketNumber: string }> }>(env, `/software/${key}/devices/${deviceId}`);
    expect(drill.body.findings).toEqual([
      expect.objectContaining({ deviceVulnerabilityId: findingId, ticketId: ticket!.id, ticketNumber: 'T-ROLLUP-1' }),
    ]);
  });

  runDb('a partner caller sees ONE group spanning two orgs, with each device attributed to its own org', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const orgB = await createOrganization({ partnerId: env.partner.id, name: 'Rollup Org B' });
    const siteB = await createSite({ orgId: orgB.id });
    const devA = await seedDevice(env, 'rollup-partner-a');
    const devB = await seedDevice(env, 'rollup-partner-b', { orgId: orgB.id, siteId: siteB.id });
    const invA = await seedInventory(env, devA, 'Google Chrome', 'Google LLC', '140.0.1');
    const invB = await seedInventory(env, devB, 'Google Chrome', 'Google LLC', '141.0.2', orgB.id);
    const cve = await seedCve('CVE-2026-72001');
    const fA = await seedFinding(env, devA, cve, { softwareInventoryId: invA });
    const fB = await seedFinding(env, devB, cve, { softwareInventoryId: invB, orgId: orgB.id });

    const list = await get<{ items: Array<{ groupKey: string; deviceCount: number }> }>(env, '/software');
    expect(list.body.items.filter((g) => g.groupKey === CHROME_KEY)).toEqual([expect.objectContaining({ deviceCount: 2 })]);

    const detail = await get<{ devices: Array<{ deviceId: string; orgId: string; orgName: string; openFindingIds: string[] }> }>(
      env,
      `/software/${encodeURIComponent(CHROME_KEY)}`,
    );
    const byId = new Map(detail.body.devices.map((d) => [d.deviceId, d]));
    expect(byId.get(devA)).toMatchObject({ orgId: env.organization.id, orgName: env.organization.name, openFindingIds: [fA] });
    expect(byId.get(devB)).toMatchObject({ orgId: orgB.id, orgName: 'Rollup Org B', openFindingIds: [fB] });

    // ?orgId narrows the drawer to one org's device.
    const narrowed = await get<{ devices: Array<{ deviceId: string }> }>(env, `/software/${encodeURIComponent(CHROME_KEY)}?orgId=${orgB.id}`);
    expect(narrowed.body.devices.map((d) => d.deviceId)).toEqual([devB]);
  });

  runDb('null vendor and null/empty versions: one group, vendor null, no empty versions (SQL matches JS)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const d1 = await seedDevice(env, 'rollup-null-1');
    const d2 = await seedDevice(env, 'rollup-null-2');
    const inv1 = await seedInventory(env, d1, '7-Zip', null, null);
    const inv2 = await seedInventory(env, d2, '7-Zip ', null, '');
    const cve = await seedCve('CVE-2026-73001');
    await seedFinding(env, d1, cve, { softwareInventoryId: inv1 });
    await seedFinding(env, d2, cve, { softwareInventoryId: inv2 });

    const rows = await withSystemDbAccessContext(() => fetchFleetFindingRows({ status: 'all', orgId: env.organization.id }));
    const expected = groupFindings(filterFindings(rows, { status: 'open' }));
    const list = await get<{ items: Parameters<typeof comparable>[0] }>(env, '/software');
    expect(comparable(list.body.items)).toEqual(comparable(expected));
    expect(list.body.items).toEqual([expect.objectContaining({ groupKey: 'sw:7-zip|', vendor: null, versions: [], deviceCount: 2 })]);

    const detail = await get<{ versions: unknown[]; devices: Array<{ installedVersions: string[] }> }>(env, `/software/${encodeURIComponent('sw:7-zip|')}`);
    expect(detail.body.versions).toEqual([]);
    expect(detail.body.devices.every((d) => d.installedVersions.length === 0)).toBe(true);
  });

  runDb('targetVersion: version-aware max of each CVE fix, null while any CVE has no fix (#7071)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    await seedChromeFleet(env);
    const [product] = await getTestDb()
      .insert(softwareProducts)
      .values({ normalizedName: `google chrome ${Date.now()}`, normalizedVendor: 'google' })
      .returning({ id: softwareProducts.id });
    await getTestDb().insert(softwareProductResolutions).values({
      lookupName: 'google chrome',
      lookupVendor: 'google llc',
      normalizedName: 'google chrome',
      softwareProductId: product!.id,
      confidence: 'authoritative',
      matchedVia: 'test',
      resolverVersion: 1,
      resolvedAt: new Date(),
    });
    const addFix = async (cveId: string, endExcluding: string | null) => {
      const [row] = await getTestDb().select({ id: vulnerabilities.id }).from(vulnerabilities).where(eq(vulnerabilities.cveId, cveId));
      await getTestDb().insert(softwareVulnerabilities).values({
        productId: product!.id,
        vulnerabilityId: row!.id,
        versionEndExcluding: endExcluding,
      });
    };
    const chromeTarget = async () => {
      const list = await get<{ items: Array<{ groupKey: string; targetVersion: string | null }> }>(env, '/software');
      return list.body.items.find((g) => g.groupKey === CHROME_KEY)?.targetVersion;
    };

    await addFix('CVE-2026-70001', '141.0.5');
    await addFix('CVE-2026-70002', '141.0.9');
    await addFix('CVE-2026-70003', '141.0.10');
    // CVE-70004 has no fix row yet → partial knowledge must not render as a target.
    expect(await chromeTarget()).toBeNull();

    await addFix('CVE-2026-70004', '140.5');
    // Numeric max (141.0.10), not the string max (141.0.9).
    expect(await chromeTarget()).toBe('141.0.10');

    const detail = await get<{ group: { targetVersion: string | null } }>(env, `/software/${encodeURIComponent(CHROME_KEY)}`);
    expect(detail.body.group.targetVersion).toBe('141.0.10');

    // A severity filter narrows the displayed CVEs, not what must be fixed:
    // the target still clears the whole group.
    const filtered = await get<{ items: Array<{ groupKey: string; cveCount: number; targetVersion: string | null }> }>(env, '/software?severity=critical');
    const chrome = filtered.body.items.find((g) => g.groupKey === CHROME_KEY);
    expect(chrome?.cveCount).toBe(1);
    expect(chrome?.targetVersion).toBe('141.0.10');
  });

  runDb('targetVersion: vendorless software resolves through a NULL lookup_vendor, and mobile-only ranges are left out (#7071, #15185)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const d1 = await seedDevice(env, 'rollup-target-nullvendor');
    const inv = await seedInventory(env, d1, '7-Zip', null, '23.0');
    const cve = await seedCve('CVE-2026-74001');
    await seedFinding(env, d1, cve, { softwareInventoryId: inv });
    const [product] = await getTestDb()
      .insert(softwareProducts)
      .values({ normalizedName: `7-zip ${Date.now()}`, normalizedVendor: null })
      .returning({ id: softwareProducts.id });
    await getTestDb().insert(softwareProductResolutions).values({
      lookupName: '7-zip',
      lookupVendor: null,
      normalizedName: '7-zip',
      softwareProductId: product!.id,
      confidence: 'authoritative',
      matchedVia: 'test',
      resolverVersion: 1,
      resolvedAt: new Date(),
    });
    await getTestDb().insert(softwareVulnerabilities).values({ productId: product!.id, vulnerabilityId: cve, versionEndExcluding: '23.01' });
    // A mobile-only range of the same CVE is not a fix for this device (#15185).
    await getTestDb().insert(softwareVulnerabilities).values({ productId: product!.id, vulnerabilityId: cve, versionEndExcluding: '99.0', platforms: [] });
    const list = await get<{ items: Array<{ groupKey: string; targetVersion: string | null }> }>(env, '/software');
    expect(list.body.items.find((g) => g.groupKey === 'sw:7-zip|')?.targetVersion).toBe('23.01');
  });
});

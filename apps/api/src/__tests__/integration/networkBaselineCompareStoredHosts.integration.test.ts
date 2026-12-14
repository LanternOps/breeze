/**
 * A baseline comparison reads the hosts a scan saw from what that scan stored:
 * the org's discovered assets the completed discovery job last wrote. Host
 * lists carried by the queued comparison are not read, and a comparison runs
 * only for the baseline's own last scan.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { discoveredAssets, discoveryJobs, discoveryProfiles, networkBaselines, networkChangeEvents } from '../../db/schema';
import { compareBaselineScan } from '../../services/networkBaseline';
import { createOrganization, createPartner, createSite } from './db-utils';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function seed(options: { completed?: boolean; lastScan?: boolean } = {}) {
  const { completed = true, lastScan = true } = options;
  return sys(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [profile] = await db.insert(discoveryProfiles).values({
      orgId: org.id, siteId: site!.id, name: 'baseline profile', subnets: ['10.1.0.0/24'],
    }).returning({ id: discoveryProfiles.id });
    const [job] = await db.insert(discoveryJobs).values({
      profileId: profile!.id, orgId: org.id, siteId: site!.id,
      status: completed ? 'completed' : 'running', completedAt: completed ? new Date() : null,
    }).returning({ id: discoveryJobs.id });
    const [baseline] = await db.insert(networkBaselines).values({
      orgId: org.id, siteId: site!.id, subnet: '10.1.0.0/24',
      lastScanJobId: lastScan ? job!.id : null,
      alertSettings: { newDevice: false, disappeared: false, changed: false, rogueDevice: false },
    }).returning({ id: networkBaselines.id });
    await db.insert(discoveredAssets).values({
      orgId: org.id, siteId: site!.id, ipAddress: '10.1.0.5', macAddress: 'aa:bb:cc:00:00:05',
      hostname: 'printer-5', assetType: 'printer', lastJobId: job!.id, lastSeenAt: new Date(),
    });
    return { org, site: site!, job: job!, baseline: baseline! };
  });
}

async function knownIps(baselineId: string): Promise<string[]> {
  const [row] = await sys(() => db.select({ knownDevices: networkBaselines.knownDevices })
    .from(networkBaselines).where(eq(networkBaselines.id, baselineId)));
  return (row?.knownDevices ?? []).map((d) => d.ip).sort();
}

async function eventIps(baselineId: string): Promise<string[]> {
  const rows = await sys(() => db.select({ ip: networkChangeEvents.ipAddress })
    .from(networkChangeEvents).where(eq(networkChangeEvents.baselineId, baselineId)));
  return rows.map((r) => r.ip).sort();
}

const UNSCANNED_HOST = { ip: '10.1.0.99', mac: 'de:ad:00:00:00:99', hostname: 'not-scanned', assetType: 'workstation' };
const STORED_HOST = { ip: '10.1.0.5', mac: 'aa:bb:cc:00:00:05', hostname: 'printer-5', assetType: 'printer' };

function compare(f: Awaited<ReturnType<typeof seed>>, hosts: unknown[]) {
  // `hosts` is what a queued comparison used to carry; it must not be read.
  return sys(() => compareBaselineScan({
    baselineId: f.baseline.id, orgId: f.org.id, siteId: f.site.id, jobId: f.job.id, hosts,
  } as never));
}

describe('baseline comparison reads the stored scan result (real DB)', () => {
  it('ignores hosts carried in the comparison input', async () => {
    const f = await seed();
    await compare(f, [UNSCANNED_HOST]);
    expect(await knownIps(f.baseline.id)).toEqual(['10.1.0.5']);
    expect(await eventIps(f.baseline.id)).toEqual(['10.1.0.5']);
  });

  it('honest path: the hosts the completed job stored are compared and merged', async () => {
    const f = await seed();
    const result = await compare(f, [STORED_HOST]);
    expect(result).toMatchObject({ processedHosts: 1, newDevices: 1 });
    expect(await knownIps(f.baseline.id)).toEqual(['10.1.0.5']);
  });

  it('does not compare a job that is not the baseline\'s last scan', async () => {
    const f = await seed({ lastScan: false });
    const result = await compare(f, [UNSCANNED_HOST]);
    expect(result).toMatchObject({ processedHosts: 0, eventsCreated: 0 });
    expect(await knownIps(f.baseline.id)).toEqual([]);
    expect(await eventIps(f.baseline.id)).toEqual([]);
  });

  it('does not compare a job that has not completed', async () => {
    const f = await seed({ completed: false });
    const result = await compare(f, [UNSCANNED_HOST]);
    expect(result).toMatchObject({ processedHosts: 0, eventsCreated: 0 });
    expect(await knownIps(f.baseline.id)).toEqual([]);
  });
});

/**
 * Known devices recorded by the earlier comparison hold the agent's raw type
 * and, for an operator-entered asset, the hostname DNS returned. The stored
 * scan result holds the scan classification and the operator's hostname, so
 * those two fields are not comparable for such a record: comparing them would
 * report every unchanged host as changed once. MAC and scan-written hostnames
 * are the same in both and are still compared.
 */
describe('baseline comparison of known devices recorded before stored-result comparison (real DB)', () => {
  const earlier = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  async function seedRecorded(knownDevices: Array<Record<string, unknown>>) {
    return sys(async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const site = await createSite({ orgId: org.id });
      const [profile] = await db.insert(discoveryProfiles).values({
        orgId: org.id, siteId: site!.id, name: 'baseline profile', subnets: ['10.1.0.0/24'],
      }).returning({ id: discoveryProfiles.id });
      const [job] = await db.insert(discoveryJobs).values({
        profileId: profile!.id, orgId: org.id, siteId: site!.id, status: 'completed', completedAt: new Date(),
      }).returning({ id: discoveryJobs.id });
      const [baseline] = await db.insert(networkBaselines).values({
        orgId: org.id, siteId: site!.id, subnet: '10.1.0.0/24', lastScanJobId: job!.id,
        knownDevices: knownDevices as never,
        alertSettings: { newDevice: false, disappeared: false, changed: false, rogueDevice: false },
      }).returning({ id: networkBaselines.id });
      // A scan-written asset the agent could not classify; the vendor lookup typed it.
      await db.insert(discoveredAssets).values({
        orgId: org.id, siteId: site!.id, ipAddress: '10.1.0.5', macAddress: 'aa:bb:cc:00:00:05',
        hostname: 'printer-5', assetType: 'printer', detectedAssetType: 'printer', detectedTypeSource: 'vendor_oui',
        lastJobId: job!.id, lastSeenAt: new Date(),
      });
      // An operator-entered asset the scan re-found: the stored hostname is the operator's.
      await db.insert(discoveredAssets).values({
        orgId: org.id, siteId: site!.id, ipAddress: '10.1.0.6', macAddress: 'aa:bb:cc:00:00:06',
        hostname: 'Front desk printer', source: 'manual', assetType: 'printer', typeSource: 'manual',
        detectedAssetType: 'printer', detectedTypeSource: 'agent_scan',
        lastJobId: job!.id, lastSeenAt: new Date(),
      });
      return { org, site: site!, job: job!, baseline: baseline!, profileId: profile!.id };
    });
  }

  // As the earlier comparison recorded these hosts from the agent's raw result.
  const RECORDED_5 = {
    ip: '10.1.0.5', mac: 'aa:bb:cc:00:00:05', hostname: 'printer-5', assetType: 'unknown',
    manufacturer: null, linkedDeviceId: null, firstSeen: earlier, lastSeen: earlier,
  };
  const RECORDED_6 = {
    ip: '10.1.0.6', mac: 'aa:bb:cc:00:00:06', hostname: 'npi-0006.local', assetType: 'printer',
    manufacturer: null, linkedDeviceId: null, firstSeen: earlier, lastSeen: earlier,
  };

  async function changedEvents(baselineId: string) {
    return sys(() => db.select({ ip: networkChangeEvents.ipAddress, type: networkChangeEvents.eventType })
      .from(networkChangeEvents).where(eq(networkChangeEvents.baselineId, baselineId)));
  }

  async function nextScan(f: Awaited<ReturnType<typeof seedRecorded>>, assetChanges: Record<string, Record<string, unknown>> = {}) {
    return sys(async () => {
      const [job] = await db.insert(discoveryJobs).values({
        profileId: f.profileId, orgId: f.org.id, siteId: f.site.id, status: 'completed', completedAt: new Date(),
      }).returning({ id: discoveryJobs.id });
      await db.update(networkBaselines).set({ lastScanJobId: job!.id }).where(eq(networkBaselines.id, f.baseline.id));
      for (const ip of ['10.1.0.5', '10.1.0.6']) {
        await db.update(discoveredAssets).set({ lastJobId: job!.id, ...(assetChanges[ip] ?? {}) })
          .where(and(eq(discoveredAssets.orgId, f.org.id), sql`${discoveredAssets.ipAddress} = ${ip}`));
      }
      return job!.id;
    });
  }

  function compareJob(f: Awaited<ReturnType<typeof seedRecorded>>, jobId: string) {
    return sys(() => compareBaselineScan({ baselineId: f.baseline.id, orgId: f.org.id, siteId: f.site.id, jobId }));
  }

  it('raises no change event for unchanged hosts, on the first comparison and the next', async () => {
    const f = await seedRecorded([RECORDED_5, RECORDED_6]);
    const first = await compareJob(f, f.job.id);
    expect(first).toMatchObject({ processedHosts: 2, changedDevices: 0, eventsCreated: 0 });

    const secondJob = await nextScan(f);
    const second = await compareJob(f, secondJob);
    expect(second).toMatchObject({ processedHosts: 2, changedDevices: 0, eventsCreated: 0 });
    expect(await changedEvents(f.baseline.id)).toEqual([]);
  });

  it('still raises a change event for a MAC change on a record from the earlier comparison', async () => {
    const f = await seedRecorded([{ ...RECORDED_5, mac: 'aa:bb:cc:00:00:55' }, RECORDED_6]);
    const result = await compareJob(f, f.job.id);
    expect(result).toMatchObject({ changedDevices: 1 });
    expect(await changedEvents(f.baseline.id)).toEqual([{ ip: '10.1.0.5', type: 'device_changed' }]);
  });

  it('still raises a change event for a scan-written hostname change on a record from the earlier comparison', async () => {
    const f = await seedRecorded([{ ...RECORDED_5, hostname: 'printer-old' }, RECORDED_6]);
    const result = await compareJob(f, f.job.id);
    expect(result).toMatchObject({ changedDevices: 1 });
    expect(await changedEvents(f.baseline.id)).toEqual([{ ip: '10.1.0.5', type: 'device_changed' }]);
  });

  it('raises a change event for a type change once the record holds stored-result values', async () => {
    const f = await seedRecorded([RECORDED_5, RECORDED_6]);
    await compareJob(f, f.job.id);
    const secondJob = await nextScan(f, { '10.1.0.5': { detectedAssetType: 'camera', assetType: 'camera' } });
    const second = await compareJob(f, secondJob);
    expect(second).toMatchObject({ changedDevices: 1 });
    expect(await changedEvents(f.baseline.id)).toEqual([{ ip: '10.1.0.5', type: 'device_changed' }]);
  });

  it('does not report an operator edit of a type or hostname as a host change', async () => {
    const f = await seedRecorded([RECORDED_5, RECORDED_6]);
    await compareJob(f, f.job.id);
    const secondJob = await nextScan(f, {
      '10.1.0.6': { hostname: 'Reception printer', assetType: 'nas', typeSource: 'manual' },
    });
    const second = await compareJob(f, secondJob);
    expect(second).toMatchObject({ changedDevices: 0, eventsCreated: 0 });
  });
});

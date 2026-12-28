/**
 * The web check of a network scan (#15481), from the agent's answer to the
 * stored row, and what a first scan with web checks and more default ports does
 * to an existing baseline. Each answer passes the queue schema and a JSON round
 * trip, as it does between the API and the worker.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { alerts, discoveredAssets, discoveryJobs, discoveryProfiles, networkBaselines, networkChangeEvents } from '../../db/schema';
import { processResults } from '../../jobs/discoveryWorker';
import { discoveryQueueJobDataSchema } from '../../jobs/queueSchemas';
import { createOrganization, createPartner, createSite } from './db-utils';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const IP = '10.1.0.5';
const HTTPS = { scheme: 'https', tls: 'untrusted', checkedAt: '2026-12-28T10:00:00Z' };
const PORT_SCAN = ['ping', 'port_scan'] as const;
type Methods = NonNullable<(typeof discoveryProfiles.$inferInsert)['methods']>;

async function seed(methods: readonly Methods[number][] = PORT_SCAN) {
  return sys(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [profile] = await db.insert(discoveryProfiles).values({
      orgId: org.id, siteId: site!.id, name: 'web check', subnets: ['10.1.0.0/24'], methods: [...methods],
    }).returning({ id: discoveryProfiles.id });
    const [baseline] = await db.insert(networkBaselines).values({
      orgId: org.id, siteId: site!.id, subnet: '10.1.0.0/24',
      alertSettings: { newDevice: true, disappeared: true, changed: true, rogueDevice: true },
    }).returning({ id: networkBaselines.id });
    return { orgId: org.id, siteId: site!.id, profileId: profile!.id, baselineId: baseline!.id };
  });
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** One scan of the profile, delivered the way the queue delivers it. `host` overrides the one host it saw. */
async function scan(f: Fixture, host: Record<string, unknown>, others: Array<Record<string, unknown>> = []) {
  const [job] = await sys(() => db.insert(discoveryJobs).values({
    profileId: f.profileId, orgId: f.orgId, siteId: f.siteId, status: 'running',
  }).returning({ id: discoveryJobs.id }));
  await sys(() => db.update(networkBaselines).set({ lastScanJobId: job!.id }).where(eq(networkBaselines.id, f.baselineId)));
  const queued = JSON.parse(JSON.stringify(discoveryQueueJobDataSchema.parse({
    type: 'process-results', jobId: job!.id, orgId: f.orgId, siteId: f.siteId, hostsScanned: 254, hostsDiscovered: 1,
    hosts: [{ ip: IP, mac: 'aa:bb:cc:00:00:05', assetType: 'workstation', methods: ['ping'], ...host }, ...others],
  })));
  const data = discoveryQueueJobDataSchema.parse(queued);
  if (data.type !== 'process-results') throw new Error('unexpected job type');
  await sys(() => processResults(data));
  const [stored] = await sys(() => db.select({ status: discoveryJobs.status }).from(discoveryJobs).where(eq(discoveryJobs.id, job!.id)));
  expect(stored!.status).toBe('completed');
}

async function storedPorts(f: Fixture) {
  const [row] = await sys(() => db.select({
    openPorts: discoveredAssets.openPorts, isNull: sql<boolean>`${discoveredAssets.openPorts} is null`,
  }).from(discoveredAssets).where(and(eq(discoveredAssets.orgId, f.orgId), sql`${discoveredAssets.ipAddress} = ${IP}`)));
  expect(row!.isNull).toBe(row!.openPorts === null); // SQL NULL, never a jsonb null
  return row!.openPorts;
}

const setMethods = (f: Fixture, methods: Methods) =>
  sys(() => db.update(discoveryProfiles).set({ methods }).where(eq(discoveryProfiles.id, f.profileId)));

const events = (f: Fixture) => sys(() => db.select({ type: networkChangeEvents.eventType, ip: networkChangeEvents.ipAddress })
  .from(networkChangeEvents).where(eq(networkChangeEvents.orgId, f.orgId)));
const alertCount = async (f: Fixture) =>
  (await sys(() => db.select({ id: alerts.id }).from(alerts).where(eq(alerts.orgId, f.orgId)))).length;

describe('a scan answer reaches the stored row (real DB)', () => {
  it('stores web absent, null and object as three different values, on insert and on update', async () => {
    const f = await seed();
    const openPorts = [
      { port: 22, service: 'ssh' },
      { port: 80, service: 'http', web: null },
      { port: 8443, service: 'https-alt', web: HTTPS },
      { port: 9443, service: 'https-alt', web: { scheme: 'https', checkedAt: '2026-12-28T10:00:00Z' } }, // no certificate verdict
    ];
    await scan(f, { openPorts });
    expect(await storedPorts(f)).toEqual(openPorts);

    const next = [{ port: 22, service: 'ssh', web: null }, { port: 8443, service: 'https-alt' }];
    await scan(f, { openPorts: next });
    expect(await storedPorts(f)).toEqual(next);
  });

  it('stores openPorts [] and absent as two different values', async () => {
    const f = await seed();
    await scan(f, { openPorts: [] });
    expect(await storedPorts(f)).toEqual([]);
    await scan(f, {});
    expect(await storedPorts(f)).toBeNull();
  });

  it('stores the scan and drops only an unusable web value', async () => {
    const f = await seed();
    await scan(f, { openPorts: [{ port: 80, service: 'http', web: { scheme: 'gopher' } }, { port: 443, service: 'https', web: HTTPS }] });
    expect(await storedPorts(f)).toEqual([{ port: 80, service: 'http' }, { port: 443, service: 'https', web: HTTPS }]);
  });
});

describe('a scan without port scanning (real DB)', () => {
  const PORTS = [{ port: 443, service: 'https', web: HTTPS }];

  it.each([['absent', {}], ['null', { openPorts: null }]])('keeps the ports an earlier scan found (openPorts %s)', async (_name, host) => {
    const f = await seed();
    await scan(f, { openPorts: PORTS });
    await setMethods(f, ['arp', 'ping']);
    await scan(f, { ...host, hostname: 'renamed' });
    expect(await storedPorts(f)).toEqual(PORTS);
    // The rest of the sighting is stored as before.
    const [row] = await sys(() => db.select({ hostname: discoveredAssets.hostname }).from(discoveredAssets).where(eq(discoveredAssets.orgId, f.orgId)));
    expect(row!.hostname).toBe('renamed');
  });

  // An ARP or SNMP host that does not answer the ping is not port scanned, though the methods include it.
  it('keeps the ports of a host the port scan left out', async () => {
    const f = await seed(['arp', 'ping', 'port_scan']);
    await scan(f, { openPorts: PORTS });
    await scan(f, { methods: ['arp'] }, [{ ip: '10.1.0.6', assetType: 'unknown', methods: ['ping'], openPorts: [] }]);
    expect(await storedPorts(f)).toEqual(PORTS);
  });

  it('an older agent\'s answer without ports clears them as before, whichever way it found the host', async () => {
    const f = await seed(['arp', 'ping', 'port_scan']);
    await scan(f, { openPorts: PORTS });
    await scan(f, { methods: ['arp'] }, [{ ip: '10.1.0.6', assetType: 'unknown', methods: ['ping', 'port_scan'], openPorts: [{ port: 22, service: 'ssh' }] }]);
    expect(await storedPorts(f)).toBeNull();
  });

  it('stores no ports for a device it is the first to see', async () => {
    const f = await seed(['ping']);
    await scan(f, {});
    expect(await storedPorts(f)).toBeNull();
  });

  it('clears the ports when ports were scanned: port_scan in the methods, or no methods (the agent then scans ports)', async () => {
    for (const methods of [['ping', 'port_scan'], []] as Methods[]) {
      const f = await seed();
      await scan(f, { openPorts: PORTS });
      await setMethods(f, methods);
      await scan(f, {});
      expect(await storedPorts(f)).toBeNull();
    }
  });

  it('stores what the agent did send, whatever the methods say now', async () => {
    const f = await seed();
    await scan(f, { openPorts: PORTS });
    await setMethods(f, ['ping']);
    await scan(f, { openPorts: [] });
    expect(await storedPorts(f)).toEqual([]);
  });
});

describe('a partial port list (real DB)', () => {
  const STORED = [
    { port: 22, service: 'ssh', web: null },
    { port: 443, service: 'https', web: HTTPS },
    { port: 8080, service: 'http-alt' },
  ];
  const LATER = { ...HTTPS, tls: 'trusted', checkedAt: '2026-12-28T14:00:00Z' };

  it('adds and updates the ports it names and removes none', async () => {
    const f = await seed();
    await scan(f, { openPorts: STORED });
    await scan(f, { openPortsPartial: true, openPorts: [
      { port: 8443, service: 'https-alt', web: LATER }, { port: 8080, service: 'http-proxy', web: null },
    ] });
    expect(await storedPorts(f)).toEqual([
      STORED[0], STORED[1], // unnamed: web and checkedAt untouched
      { port: 8080, service: 'http-proxy', web: null },
      { port: 8443, service: 'https-alt', web: LATER },
    ]);
  });

  it.each([['absent', {}], ['null', { openPorts: null }], ['empty', { openPorts: [] }]])('changes nothing when openPorts is %s', async (_name, host) => {
    const f = await seed();
    await scan(f, { openPorts: STORED });
    await scan(f, { ...host, openPortsPartial: true });
    expect(await storedPorts(f)).toEqual(STORED);
  });

  it('is stored as it is when nothing is stored yet, and an empty one stores no ports', async () => {
    const f = await seed();
    await scan(f, { openPortsPartial: true, openPorts: [] });
    expect(await storedPorts(f)).toBeNull(); // new row: not "scanned, none open"
    await scan(f, { openPortsPartial: true, openPorts: [STORED[1]] });
    expect(await storedPorts(f)).toEqual([STORED[1]]); // onto a stored null

    const g = await seed();
    await scan(g, { openPortsPartial: true, openPorts: [STORED[1]] });
    expect(await storedPorts(g)).toEqual([STORED[1]]); // new row
  });

  it('a complete list afterwards replaces the stored one, [] included', async () => {
    const f = await seed();
    await scan(f, { openPorts: STORED });
    await scan(f, { openPortsPartial: true, openPorts: [{ port: 8443, service: 'https-alt' }] });
    await scan(f, { openPorts: [STORED[0]] });
    expect(await storedPorts(f)).toEqual([STORED[0]]);
    await scan(f, { openPorts: [] });
    expect(await storedPorts(f)).toEqual([]);
  });

  it('keeps one entry per port and no stored port outside the port range, so the row stays bounded', async () => {
    const f = await seed();
    await scan(f, { openPorts: [...STORED, { port: 99999999999, service: 'x' }] });
    for (let i = 0; i < 3; i++) await scan(f, { openPortsPartial: true, openPorts: [STORED[1]] });
    expect(await storedPorts(f)).toEqual(STORED);
  });

  it('raises no event', async () => {
    const f = await seed();
    await scan(f, { openPorts: STORED });
    const before = await events(f);
    await scan(f, { openPortsPartial: true, openPorts: [{ port: 10000, service: 'webmin', web: LATER }] });
    expect(await events(f)).toEqual(before);
  });
});

describe('an existing baseline and the first scan with web checks (real DB)', () => {
  it('raises no event and no alert for the new ports, the web values or a later checkedAt', async () => {
    const f = await seed();
    await scan(f, { openPorts: [{ port: 22, service: 'ssh' }, { port: 80, service: 'http' }] });
    const before = await events(f);
    expect(before).toEqual([{ type: 'new_device', ip: IP }]);
    const alertsBefore = await alertCount(f);

    for (const checkedAt of ['2026-12-28T10:00:00Z', '2026-12-28T14:00:00Z']) {
      await scan(f, { openPorts: [22, 80, 8006, 8080, 8443, 9443, 10000].map((port) => ({
        port, service: 'x', web: port === 22 ? null : { ...HTTPS, checkedAt },
      })) });
    }
    expect(await events(f)).toEqual(before);
    expect(await alertCount(f)).toBe(alertsBefore);
  });

  // The boundary of the case above: the server compares the type the agent
  // reports, so a type the agent derives from a newly scanned port is a change.
  it('still reports a device whose reported type changed together with its ports', async () => {
    const f = await seed();
    await scan(f, { openPorts: [{ port: 22, service: 'ssh' }] });
    await scan(f, { assetType: 'server', openPorts: [{ port: 22, service: 'ssh' }, { port: 8443, service: 'https-alt' }] });
    expect((await events(f)).map((e) => e.type).sort()).toEqual(['device_changed', 'new_device']);
  });
});

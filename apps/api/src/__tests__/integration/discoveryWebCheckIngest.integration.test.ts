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
async function scan(f: Fixture, host: Record<string, unknown>, others: Array<Record<string, unknown>> = [], sentMethods?: Methods) {
  const [job] = await sys(() => db.insert(discoveryJobs).values({
    profileId: f.profileId, orgId: f.orgId, siteId: f.siteId, status: 'running',
    ...(sentMethods ? { networkDispatch: {
      version: 1, mode: 'unrestricted', agentId: 'agent-1', deviceId: 'device-1', allowedNetworkIds: [], allowedGatewayIds: [],
      decidedAt: new Date().toISOString(), methods: sentMethods,
    } } : {}),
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

async function types(f: Fixture) {
  const [row] = await sys(() => db.select({
    type: discoveredAssets.assetType, detected: discoveredAssets.detectedAssetType, source: discoveredAssets.detectedTypeSource,
  }).from(discoveredAssets).where(and(eq(discoveredAssets.orgId, f.orgId), sql`${discoveredAssets.ipAddress} = ${IP}`)));
  return row!;
}

/** Changes the stored asset directly, for a state no scan writes. */
const setAsset = (f: Fixture, set: Partial<typeof discoveredAssets.$inferInsert>) =>
  sys(() => db.update(discoveredAssets).set(set).where(eq(discoveredAssets.orgId, f.orgId)));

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

  const WINDOWS = { ip: '10.1.0.6', assetType: 'workstation', methods: ['ping', 'port_scan'], openPorts: [
    { port: 135, service: 'msrpc' }, { port: 445, service: 'microsoft-ds' }, // no port a web check asks
  ] };

  it('null keeps the ports although ports were scanned: beside a complete list, and when every host has null', async () => {
    const f = await seed();
    await scan(f, { openPorts: PORTS });
    await scan(f, { openPorts: null }, [WINDOWS]);
    expect(await storedPorts(f)).toEqual(PORTS);
    await scan(f, { openPorts: null }, [{ ...WINDOWS, openPorts: null }]);
    expect(await storedPorts(f)).toEqual(PORTS);
  });

  it('a missing key is an older agent\'s "nothing open" after a port scan: beside a complete list, and in every host', async () => {
    const { openPorts: _none, ...older } = WINDOWS;
    for (const other of [WINDOWS, older]) {
      const f = await seed();
      await scan(f, { openPorts: PORTS });
      await scan(f, {}, [other]);
      expect(await storedPorts(f)).toBeNull();
    }
  });

  it('uses the methods sent with the scan when the profile was edited since', async () => {
    const f = await seed();
    await scan(f, { openPorts: PORTS });
    await scan(f, {}, [], ['ping']); // the profile now scans ports, this scan did not
    expect(await storedPorts(f)).toEqual(PORTS);
    await setMethods(f, ['ping']);
    await scan(f, {}, [], ['ping', 'port_scan']);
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

  /** Puts a value in the row that the schema would no longer let through. */
  const setStored = (f: Fixture, value: unknown) =>
    sys(() => db.update(discoveredAssets).set({ openPorts: value }).where(eq(discoveredAssets.orgId, f.orgId)));

  it('skips stored entries that are not a port, without losing the scan', async () => {
    const f = await seed();
    await scan(f, { openPorts: [] });
    await setStored(f, [
      ...STORED, { port: 'http', service: 'x' }, { port: '81', service: 'x' }, { port: null }, { service: 'x' }, { port: 80.5 },
      { port: 0 }, { port: 65536 }, { port: 1e30 }, 'text', 7, null, [1],
      { port: 443, service: 'older duplicate' },
    ]);
    await scan(f, { hostname: 'renamed', openPortsPartial: true, openPorts: [{ port: 8443, service: 'https-alt' }] });
    expect(await storedPorts(f)).toEqual([...STORED, { port: 8443, service: 'https-alt' }]);
    await setStored(f, { not: 'a list' });
    await scan(f, { openPortsPartial: true, openPorts: [STORED[0]] });
    expect(await storedPorts(f)).toEqual([STORED[0]]);
  });

  it('never holds more entries than there are ports', async () => {
    const f = await seed();
    await scan(f, { openPorts: [] });
    await setStored(f, Array.from({ length: 70_000 }, (_, i) => ({ port: i, service: 'x' })));
    await scan(f, { openPortsPartial: true, openPorts: [STORED[1], STORED[1], { port: 70_000, service: 'x' }] });
    const stored = await storedPorts(f) as Array<{ port: number }>;
    expect(stored).toHaveLength(65_535);
    expect(new Set(stored.map((p) => p.port)).size).toBe(65_535);
    expect(stored[442]).toEqual(STORED[1]);
  });

  it('stores one entry per port on the replace path too', async () => {
    const f = await seed();
    for (let i = 0; i < 2; i++) { // insert, then update
      await scan(f, { openPorts: [{ port: 443, service: 'x' }, STORED[1], { port: 443, service: 'y' }] });
      expect(await storedPorts(f)).toEqual([STORED[1]]);
    }
  });

  it('raises no event', async () => {
    const f = await seed();
    await scan(f, { openPorts: STORED });
    const before = await events(f);
    await scan(f, { openPortsPartial: true, openPorts: [{ port: 10000, service: 'webmin', web: LATER }] });
    expect(await events(f)).toEqual(before);
  });
});

describe('an address that belongs to another device now (real DB)', () => {
  const PORTS = [{ port: 443, service: 'https', web: HTTPS }];
  const OTHER = { mac: 'aa:bb:cc:00:00:99' };
  const PARTIAL = { openPortsPartial: true, openPorts: [{ port: 22, service: 'ssh' }] };

  const changedEvents = (f: Fixture) => sys(() => db.select({ state: networkChangeEvents.currentState, type: networkChangeEvents.assetType }).from(networkChangeEvents)
    .where(and(eq(networkChangeEvents.orgId, f.orgId), eq(networkChangeEvents.eventType, 'device_changed'))));

  it.each([
    ['a partial list', PARTIAL, PARTIAL.openPorts],
    ['null', { openPorts: null }, null],
    ['a partial list without a port', { openPortsPartial: true, openPorts: [] }, null],
  ])('%s takes nothing over from the earlier device, and the event does not list its ports', async (_name, host, expected) => {
    const f = await seed();
    await scan(f, { openPorts: PORTS });
    await scan(f, { ...host, ...OTHER });
    expect(await storedPorts(f)).toEqual(expected);
    const changed = await changedEvents(f);
    expect(changed).toHaveLength(1);
    expect((changed[0]!.state as { openPorts: unknown }).openPorts).toEqual(expected ?? []);
  });

  it('a scan without port scanning takes nothing over either', async () => {
    const f = await seed(['ping']);
    await scan(f, { openPorts: PORTS });
    await scan(f, OTHER);
    expect(await storedPorts(f)).toBeNull();
  });

  it.each([['the incoming', undefined, 'aa:bb:cc:00:00:05'], ['the stored', 'aa:bb:cc:00:00:05', undefined]])(
    'keeps and merges when %s MAC is unknown', async (_name, incoming, first) => {
      for (const [host, expected] of [[{ openPorts: null }, PORTS], [PARTIAL, [...PARTIAL.openPorts, ...PORTS]]] as const) {
        const f = await seed();
        await scan(f, { openPorts: PORTS, mac: first });
        await scan(f, { ...host, mac: incoming });
        expect(await storedPorts(f)).toEqual(expected);
      }
    });

  const NOTATIONS = ['aa:bb:cc:00:00:05', 'AA-BB-CC-00-00-05', 'aabbcc000005', 'aabb.cc00.0005'];

  it.each(NOTATIONS.flatMap((stored) => NOTATIONS.map((incoming) => [stored, incoming] as const)))(
    'stored %j and reported %j are the same device', async (stored, incoming) => {
      const f = await seed();
      await scan(f, { openPorts: PORTS });
      await setAsset(f, { macAddress: stored });
      await scan(f, { openPorts: null, mac: incoming });
      expect(await storedPorts(f)).toEqual(PORTS);
    });

  it('another MAC is another device in every notation, and so is a value that is no MAC', async () => {
    for (const mac of ['AA-BB-CC-00-00-99', 'aabbcc000099', 'aabb.cc00.0099', 'aabbcc00000']) {
      const f = await seed();
      await scan(f, { openPorts: PORTS });
      await scan(f, { openPorts: null, mac });
      expect(await storedPorts(f)).toBeNull();
    }
  });

  // No vendor hint: the OUI of these addresses is unknown.
  it.each([['a complete list', { openPorts: [] }], ['a partial list', { openPortsPartial: true, openPorts: [{ port: 80, service: 'http' }] }], ['null', { openPorts: null }]])(
    'takes no type over when the new device has none, after %s, and the event does not name it', async (_name, host) => {
      const f = await seed();
      await scan(f, { assetType: 'server', openPorts: PORTS });
      await scan(f, { ...host, ...OTHER, assetType: 'unknown' });
      expect(await types(f)).toEqual({ type: 'unknown', detected: null, source: null });
      const changed = await changedEvents(f);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({ type: 'unknown', state: { assetType: 'unknown' } });
    });

  it('keeps a type a person set, without the scan type behind it', async () => {
    const f = await seed();
    await scan(f, { assetType: 'server', openPorts: PORTS });
    await setAsset(f, { assetType: 'nas', typeSource: 'manual' });
    await scan(f, { ...OTHER, openPorts: null, assetType: 'unknown' });
    expect(await types(f)).toEqual({ type: 'nas', detected: null, source: null });
    expect((await changedEvents(f))[0]).toMatchObject({ type: 'unknown', state: { assetType: 'unknown' } });
  });

  it('takes the new device\'s own answer although the earlier one came from a stronger source', async () => {
    for (const [host, expected] of [
      [{ assetType: 'workstation' }, { type: 'workstation', detected: 'workstation', source: 'agent_scan' }],
      [{ assetType: 'unknown', manufacturer: 'Synology' }, { type: 'nas', detected: 'nas', source: 'vendor_oui' }],
    ] as const) {
      const f = await seed();
      await scan(f, { openPorts: PORTS });
      await setAsset(f, { assetType: 'switch', detectedAssetType: 'switch', detectedTypeSource: 'unifi_controller' });
      await scan(f, { ...OTHER, openPorts: [], ...host });
      expect(await types(f)).toEqual(expected);
    }
  });

  it('an unknown type of the same device, or of one whose MAC is unknown, erases nothing', async () => {
    for (const mac of ['AABB.CC00.0005', undefined]) {
      const f = await seed();
      await scan(f, { assetType: 'server', openPorts: PORTS });
      await scan(f, { openPorts: [], assetType: 'unknown', mac });
      expect(await types(f)).toEqual({ type: 'server', detected: 'server', source: 'agent_scan' });
    }
  });
});

describe('the device type after an incomplete port list (real DB)', () => {
  const FEWER = { openPortsPartial: true, openPorts: [{ port: 22, service: 'ssh' }] };

  it('a partial list does not turn a server into a workstation, and raises no event', async () => {
    const f = await seed();
    await scan(f, { assetType: 'server', openPorts: [{ port: 22, service: 'ssh' }, { port: 5432, service: 'postgresql' }] });
    const before = await events(f);
    await scan(f, { ...FEWER, assetType: 'workstation' });
    expect(await types(f)).toEqual({ type: 'server', detected: 'server', source: 'agent_scan' });
    expect(await events(f)).toEqual(before);
    await scan(f, { assetType: 'workstation', openPorts: FEWER.openPorts }); // a complete list decides again
    expect(await types(f)).toMatchObject({ type: 'workstation', detected: 'workstation' });
  });

  const SNMP = { sysDescr: 'Example Firewall 7', sysObjectId: '1.3.6.1.4.1.99999.1', sysName: 'gw' };

  it('null with SNMP data gives a gateway stored as router its real type', async () => {
    const f = await seed();
    await scan(f, { assetType: 'router', openPorts: [{ port: 443, service: 'https' }] });
    await scan(f, { openPorts: null, assetType: 'firewall', snmpData: SNMP });
    expect(await types(f)).toEqual({ type: 'firewall', detected: 'firewall', source: 'agent_scan' });
  });

  it('a partial list that shows more ports turns a workstation into a server', async () => {
    const f = await seed();
    await scan(f, { ...FEWER, assetType: 'workstation' });
    await scan(f, { openPortsPartial: true, openPorts: [...FEWER.openPorts, { port: 5432, service: 'postgresql' }], assetType: 'server' });
    expect(await types(f)).toEqual({ type: 'server', detected: 'server', source: 'agent_scan' });
  });

  it.each([
    ['router without SNMP data', { assetType: 'router' }, 'server'],
    ['router with SNMP data', { assetType: 'router', snmpData: SNMP }, 'router'],
    ['workstation with SNMP data', { assetType: 'workstation', snmpData: SNMP }, 'workstation'],
    ['printer', { assetType: 'printer' }, 'printer'],
  ])('a stored server after a partial list and %s', async (_name, host, expected) => {
    const f = await seed();
    await scan(f, { assetType: 'server', openPorts: FEWER.openPorts });
    await scan(f, { ...FEWER, ...host });
    expect(await types(f)).toMatchObject({ type: expected, detected: expected });
  });

  it.each([
    ['holds a manual type and the scan type behind it', { assetType: 'nas', typeSource: 'manual' }, { type: 'nas', detected: 'server', source: 'agent_scan' }],
    ['holds a manual type while an unknown scan type takes the new one', { assetType: 'nas', typeSource: 'manual', detectedAssetType: null, detectedTypeSource: null }, { type: 'nas', detected: 'workstation', source: 'agent_scan' }],
    ['holds a stronger source', { assetType: 'switch', detectedAssetType: 'switch', detectedTypeSource: 'unifi_controller' }, { type: 'switch', detected: 'switch', source: 'unifi_controller' }],
    ['improves a type taken from the vendor name', { assetType: 'printer', detectedAssetType: 'printer', detectedTypeSource: 'vendor_oui' }, { type: 'workstation', detected: 'workstation', source: 'agent_scan' }],
    ['holds a type from before sources were stored', { detectedTypeSource: null }, { type: 'server', detected: 'server', source: null }],
  ] as const)('%s', async (_name, stored, expected) => {
    const f = await seed();
    await scan(f, { assetType: 'server', openPorts: FEWER.openPorts });
    await setAsset(f, stored);
    await scan(f, { ...FEWER, assetType: 'workstation' });
    expect(await types(f)).toEqual(expected);
  });

  it('gives an unknown type, and another device at the address, the new one', async () => {
    const f = await seed();
    await scan(f, { assetType: 'unknown', openPorts: [] });
    await scan(f, { ...FEWER, assetType: 'workstation' });
    expect(await types(f)).toEqual({ type: 'workstation', detected: 'workstation', source: 'agent_scan' });
    await scan(f, { ...FEWER, assetType: 'printer', mac: 'aa:bb:cc:00:00:99' });
    expect(await types(f)).toMatchObject({ type: 'printer', detected: 'printer' });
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

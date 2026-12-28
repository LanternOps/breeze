import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// compareBaselineScan against a scripted transaction: the selects run in a
// fixed order (baseline, scan job, stored assets, recent events), so each
// call returns the next scripted result. The stored-asset query's WHERE is
// captured so the test can read which assets it selects.
const state = vi.hoisted(() => ({
  storedRows: [] as Array<Record<string, unknown>>,
  storedWhere: null as unknown,
  knownDevices: [] as unknown[],
  mergedKnownDevices: null as unknown,
  insertedEvents: [] as Array<Record<string, unknown>>,
}));

const BASELINE_ID = 'baseline-1';
const ORG_ID = 'org-1';
const SITE_ID = 'site-b';
const JOB_ID = 'job-1';

function makeTx() {
  let selectCall = 0;
  return {
    execute: vi.fn(async () => [{ id: BASELINE_ID }]),
    select: vi.fn(() => {
      selectCall += 1;
      const call = selectCall;
      if (call === 1) {
        return {
          from: () => ({ where: () => ({ limit: async () => [{
            id: BASELINE_ID,
            orgId: ORG_ID,
            siteId: SITE_ID,
            lastScanJobId: JOB_ID,
            knownDevices: state.knownDevices,
            alertSettings: { newDevice: false, disappeared: false, changed: false, rogueDevice: false },
            scanSchedule: null,
          }] }) }),
        };
      }
      if (call === 2) {
        return { from: () => ({ where: () => ({ limit: async () => [{ id: JOB_ID }] }) }) };
      }
      if (call === 3) {
        return {
          from: () => ({
            leftJoin: () => ({
              where: async (where: unknown) => {
                state.storedWhere = where;
                return state.storedRows;
              },
            }),
          }),
        };
      }
      return { from: () => ({ where: () => ({ orderBy: async () => [] }) }) };
    }),
    insert: vi.fn(() => ({
      values: (values: unknown) => {
        if (Array.isArray(values)) state.insertedEvents.push(...(values as Array<Record<string, unknown>>));
        return { returning: async () => [] };
      },
    })),
    update: vi.fn(() => ({
      set: (values: { knownDevices?: unknown }) => {
        state.mergedKnownDevices = values.knownDevices;
        return { where: async () => undefined };
      },
    })),
  };
}

vi.mock('../db', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => unknown) => fn(makeTx()),
    // The org network policy read: no settings.
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  },
  withDbTransactionIfHeld: <T>(fn: () => T) => fn(),
}));
vi.mock('./alertService', () => ({ createSourcedAlert: vi.fn() }));

import { compareBaselineScan } from './networkBaseline';

const dialect = new PgDialect();
const render = (where: unknown) => dialect.sqlToQuery(where as SQL);

function storedRow(overrides: Record<string, unknown>) {
  return {
    ipAddress: '10.0.0.5',
    macAddress: 'aa:bb:cc:00:00:05',
    hostname: 'scan-name',
    source: 'scan',
    detectedAssetType: 'printer',
    manufacturer: 'ScanCo',
    openPorts: null,
    discoveryMethods: ['ping'],
    linkedDeviceId: null,
    siteId: SITE_ID,
    ...overrides,
  };
}

describe('compareBaselineScan host selection and enrichment', () => {
  beforeEach(() => {
    state.storedRows = [];
    state.storedWhere = null;
    state.knownDevices = [];
    state.mergedKnownDevices = null;
    state.insertedEvents = [];
  });

  // The comparison runs in the transaction that stored the scan, so the rows
  // this job last wrote are the scan's hosts.
  it('selects the assets the job stored, by the asset row\'s last writer', async () => {
    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

    const query = render(state.storedWhere);
    expect(query.sql).toContain('"last_job_id"');
    expect(query.params).toContain(JOB_ID);
  });

  it('does not copy an operator hostname, manufacturer or linked device from an asset of another site', async () => {
    state.storedRows = [storedRow({
      siteId: 'site-a',
      source: 'manual',
      hostname: 'site-a-operator-name',
      manufacturer: 'site-a-operator-vendor',
      linkedDeviceId: '11111111-1111-4111-8111-111111111111',
    })];

    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

    const merged = state.mergedKnownDevices as Array<Record<string, unknown>>;
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      ip: '10.0.0.5',
      mac: 'aa:bb:cc:00:00:05',
      hostname: null,
      manufacturer: null,
      linkedDeviceId: null,
    });
  });

  it('does not fall back to an earlier baseline record for values withheld from another site\'s asset', async () => {
    // A baseline written before the withholding existed still holds the
    // sibling site's operator values and device link for this IP.
    state.knownDevices = [{
      ip: '10.0.0.5',
      mac: 'aa:bb:cc:00:00:99',
      hostname: 'site-a-operator-name',
      assetType: 'printer',
      manufacturer: 'site-a-operator-vendor',
      linkedDeviceId: '11111111-1111-4111-8111-111111111111',
      firstSeen: '2026-01-01T00:00:00.000Z',
      lastSeen: '2026-01-02T00:00:00.000Z',
      fieldsFrom: 'stored_scan',
    }];
    state.storedRows = [storedRow({
      siteId: 'site-a',
      source: 'manual',
      hostname: 'site-a-operator-name',
      manufacturer: 'site-a-operator-vendor',
      linkedDeviceId: '11111111-1111-4111-8111-111111111111',
    })];

    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

    const merged = state.mergedKnownDevices as Array<Record<string, unknown>>;
    expect(merged[0]).toMatchObject({ hostname: null, manufacturer: null, linkedDeviceId: null });
    // The MAC moved, so a change event is written: it carries neither the
    // withheld link nor the withheld values as the previous state.
    const changed = state.insertedEvents.find((event) => event.eventType === 'device_changed');
    expect(changed).toBeDefined();
    expect(changed!.linkedDeviceId).toBeNull();
    expect(JSON.stringify(changed!.previousState)).not.toContain('site-a-operator');
  });

  it('reports a known host missing from the stored scan as disappeared, unless told not to', async () => {
    state.knownDevices = [{
      ip: '10.0.0.77',
      mac: null,
      hostname: null,
      assetType: 'unknown',
      manufacturer: null,
      linkedDeviceId: null,
      firstSeen: '2026-01-01T00:00:00.000Z',
      lastSeen: '2026-01-02T00:00:00.000Z',
      fieldsFrom: 'stored_scan',
    }];

    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });
    expect(state.insertedEvents.map((event) => event.eventType)).toEqual(['device_disappeared']);

    state.insertedEvents = [];
    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID, reportDisappeared: false });
    expect(state.insertedEvents).toEqual([]);
  });

  it('keeps the scan-written hostname of another site\'s asset but not its linked device', async () => {
    state.storedRows = [storedRow({
      siteId: 'site-a',
      source: 'scan',
      hostname: 'scan-name',
      manufacturer: 'ScanCo',
      linkedDeviceId: '11111111-1111-4111-8111-111111111111',
    })];

    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

    const merged = state.mergedKnownDevices as Array<Record<string, unknown>>;
    expect(merged[0]).toMatchObject({ hostname: 'scan-name', manufacturer: 'ScanCo', linkedDeviceId: null });
  });

  it('enriches an asset of the baseline\'s own site from the stored row', async () => {
    state.storedRows = [storedRow({
      source: 'manual',
      hostname: 'site-b-operator-name',
      manufacturer: 'site-b-operator-vendor',
      linkedDeviceId: '22222222-2222-4222-8222-222222222222',
    })];

    await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

    const merged = state.mergedKnownDevices as Array<Record<string, unknown>>;
    expect(merged[0]).toMatchObject({
      hostname: 'site-b-operator-name',
      manufacturer: 'site-b-operator-vendor',
      linkedDeviceId: '22222222-2222-4222-8222-222222222222',
    });
  });
});

describe('compareBaselineScan disappeared devices', () => {
  const gone = {
    ip: '10.0.0.99',
    mac: 'aa:bb:cc:00:00:99',
    hostname: 'gone-host',
    assetType: 'workstation',
    firstSeen: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-02T00:00:00.000Z',
  };

  beforeEach(() => {
    state.storedRows = [storedRow({})];
    state.storedWhere = null;
    state.knownDevices = [gone];
    state.mergedKnownDevices = null;
  });

  it('reports a known device the stored scan no longer holds', async () => {
    const result = await compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });
    expect(result.disappearedDevices).toBe(1);
  });

  // A comparison that runs after the scan committed (a job an earlier release
  // queued, or a redelivered one) reads rows a later scan may have re-stamped,
  // so a device missing from them is not evidence that it is gone.
  it('reports no disappeared device when told the stored rows may have been re-stamped since', async () => {
    const result = await compareBaselineScan({
      baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID, reportDisappeared: false,
    });
    expect(result.disappearedDevices).toBe(0);
    // The known device is kept as known.
    const merged = state.mergedKnownDevices as Array<Record<string, unknown>>;
    expect(merged.map((d) => d.ip)).toContain('10.0.0.99');
  });
});

describe('compareBaselineScan and the web check (#15481)', () => {
  const known = {
    ip: '10.0.0.5', mac: 'aa:bb:cc:00:00:05', hostname: 'scan-name', assetType: 'printer', manufacturer: 'ScanCo',
    linkedDeviceId: null, firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-02T00:00:00.000Z', fieldsFrom: 'stored_scan',
  };
  const compare = () => compareBaselineScan({ baselineId: BASELINE_ID, orgId: ORG_ID, siteId: SITE_ID, jobId: JOB_ID });

  beforeEach(() => {
    state.storedRows = [];
    state.knownDevices = [];
    state.mergedKnownDevices = null;
    state.insertedEvents = [];
  });

  it('raises nothing for a known device whose ports or web values are new', async () => {
    state.knownDevices = [known];
    state.storedRows = [storedRow({ openPorts: [8080, 8443, 9443, 8006, 10000].map((port) => ({
      port, service: 'web', web: { scheme: 'https', tls: 'untrusted', checkedAt: '2026-12-28T10:00:00Z' },
    })) })];
    expect(await compare()).toMatchObject({ processedHosts: 1, changedDevices: 0, newDevices: 0, eventsCreated: 0 });
    expect(state.insertedEvents).toEqual([]);
  });

  it('records the ports of a new device without the web value, so a new checkedAt never makes a new event', async () => {
    state.storedRows = [storedRow({ openPorts: [
      { port: 443, service: 'https', web: { scheme: 'https', tls: 'trusted', checkedAt: '2026-12-28T10:00:00Z' } },
      { port: 22, service: 'ssh', web: null },
    ] })];
    await compare();
    expect(state.insertedEvents).toHaveLength(1);
    expect((state.insertedEvents[0]!.currentState as { openPorts: unknown }).openPorts).toEqual([
      { port: 443, service: 'https' }, { port: 22, service: 'ssh' },
    ]);
  });

  it('skips a stored entry that is no object instead of losing the comparison', async () => {
    state.storedRows = [storedRow({ openPorts: [null, { port: 22, service: 'ssh' }] })];
    await compare();
    expect((state.insertedEvents[0]!.currentState as { openPorts: unknown }).openPorts).toEqual([{ port: 22, service: 'ssh' }]);
  });
});

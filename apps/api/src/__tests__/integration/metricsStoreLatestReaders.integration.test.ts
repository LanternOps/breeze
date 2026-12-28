/**
 * How far back each "latest sample" reader looks, over real Postgres as the
 * forced-RLS `breeze_app` role (#14219, decision D5).
 *
 *   device list, its CPU sort, the filter engine   raw retention window (30 days)
 *   diagnose, alert evaluation's latest sample     24 hours
 *   AI device tool                                 7 days
 *   performance report with no range               30 days
 *   process snapshot                               process-sample retention (7 days)
 *
 * The readers are called through their real entry points. `metricsStoreReads`
 * covers the module functions themselves.
 */
import './setup';

import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/commandQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandQueue')>()),
  executeCommand: vi.fn(async () => ({
    status: 'completed',
    stdout: JSON.stringify({ imageBase64: 'AA==', width: 1, height: 1, capturedAt: new Date().toISOString() }),
  })),
}));

import { DEVICE_LIST_PAGE_SIZES, type DeviceListPage } from '@breeze/shared';
import { eq } from 'drizzle-orm';

import { withDbAccessContext } from '../../db';
import { deviceMetrics, deviceProcessSamples, devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import type { AiTool } from '../../services/aiTools';
import { registerDeviceTools } from '../../services/aiToolsDevice';
import { registerDeviceInventoryTools } from '../../services/aiToolsDeviceInventory';
import { getLatestMetric, getRecentMetrics } from '../../services/alertConditions/utils';
import { evaluateFilter } from '../../services/filterEngine';
import { generatePerformanceReport } from '../../services/reportGenerationService';
import { createDevice, createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

const app = new Hono();
app.route('/devices', deviceRoutes);

async function fixture() {
  const client = await createIntegrationTestClient(app, {
    scope: 'organization', userOptions: { mfaEnabled: true }, sessionWithSecondFactor: true,
  });
  const { organization: org, partner, site, user } = client.env;

  const device = async (hostname: string) => {
    const created = await createDevice({ orgId: org.id, siteId: site.id, hostname });
    await getTestDb().update(devices).set({ status: 'online', lastSeenAt: new Date() }).where(eq(devices.id, created.id));
    return created.id;
  };
  const sample = (deviceId: string, timestamp: Date, cpuPercent: number) => getTestDb().insert(deviceMetrics).values({
    deviceId, orgId: org.id, timestamp, cpuPercent, ramPercent: 1, ramUsedMb: 1, diskPercent: 1, diskUsedGb: 1,
  });
  const processes = (deviceId: string, timestamp: Date, name: string) => getTestDb().insert(deviceProcessSamples).values({
    deviceId, orgId: org.id, timestamp, topProcesses: [{ name, pid: 1, cpu: 1, ramMb: 1 }],
  });
  const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(
    { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], currentPartnerId: partner.id }, fn);

  const auth = {
    user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: false },
    token: {}, partnerId: null, orgId: org.id, scope: 'organization', accessibleOrgIds: [org.id],
    orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
  } as unknown as AuthContext;
  const tool = (register: (tools: Map<string, AiTool>) => void, name: string) => async (input: Record<string, unknown>) => {
    const tools = new Map<string, AiTool>();
    register(tools);
    return JSON.parse(await inOrg(() => tools.get(name)!.handler(input, auth)) as string);
  };
  return {
    client, org, user, device, sample, processes, inOrg,
    deviceDetails: tool(registerDeviceTools, 'get_device_details'),
    processSamples: tool(registerDeviceInventoryTools, 'get_process_samples'),
  };
}

describe('device list, sort and filter: newest sample in the raw retention window', () => {
  afterEach(() => { delete process.env.DEVICE_METRICS_RETENTION_DAYS; });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const overNinety = async (f: Fixture) => (await f.inOrg(() => evaluateFilter(
    { operator: 'AND', conditions: [{ field: 'metrics.cpuPercent', operator: 'greaterThan', value: 90 }] },
    { orgId: f.org.id },
  ))).deviceIds;
  /** `GET /devices`: device id → latest CPU (undefined when the row has no metrics). */
  const listCpu = async (f: Fixture) => {
    const body = await (await f.client.get('/devices')).json() as { data: Array<{ id: string; metrics?: { cpuPercent: number } | null }> };
    return new Map(body.data.map((row) => [row.id, row.metrics?.cpuPercent]));
  };
  /** `POST /devices/query` ordered by CPU, descending. */
  const queryByCpu = async (f: Fixture) => {
    const res = await f.client.post('/devices/query', {
      scope: {}, class: 'agent', sort: { key: 'cpu', dir: 'desc' }, page: 1, pageSize: DEVICE_LIST_PAGE_SIZES[0],
    });
    expect(res.status).toBe(200);
    return (await res.json() as DeviceListPage).data.map((row) => [row.id, row.cpuPercent]);
  };

  it('a newest sample two days old still shows, sorts and matches a CPU filter', async () => {
    const f = await fixture();
    const stale = await f.device('stale');
    const busy = await f.device('busy');
    await f.sample(stale, ago(3 * DAY), 5);
    await f.sample(stale, ago(2 * DAY), 91);
    await f.sample(busy, ago(HOUR), 40);

    expect(await overNinety(f)).toEqual([stale]);
    expect(await listCpu(f)).toEqual(new Map([[stale, 91], [busy, 40]]));
    expect(await queryByCpu(f)).toEqual([[stale, 91], [busy, 40]]);
  });

  it('follows a configured retention', async () => {
    const f = await fixture();
    const device = await f.device('short-retention');
    await f.sample(device, ago(2 * DAY), 95);
    expect(await overNinety(f)).toEqual([device]);

    process.env.DEVICE_METRICS_RETENTION_DAYS = '1';
    expect(await overNinety(f)).toEqual([]);
    expect((await listCpu(f)).get(device)).toBeUndefined();
  });

  describe('a sample past the retention window, or dated more than a day ahead, is not a latest sample', () => {
    const seeded = async () => {
      const f = await fixture();
      const expired = await f.device('expired');
      const ahead = await f.device('ahead');
      await f.sample(expired, ago(31 * DAY), 95);
      await f.sample(ahead, ago(HOUR), 91);
      await f.sample(ahead, ago(-2 * DAY), 1);
      return { f, expired, ahead };
    };
    it('filter engine', async () => {
      const { f, ahead } = await seeded();
      expect(await overNinety(f)).toEqual([ahead]);
    });
    it('GET /devices', async () => {
      const { f, expired, ahead } = await seeded();
      const cpu = await listCpu(f);
      expect([cpu.has(expired), cpu.get(expired)]).toEqual([true, undefined]);
      expect(cpu.get(ahead)).toBe(91);
    });
    it('POST /devices/query, the row and its sort', async () => {
      const { f, expired, ahead } = await seeded();
      expect(await queryByCpu(f)).toEqual([[ahead, 91], [expired, null]]);
    });
  });
});

describe('diagnose and alert evaluation: the last 24 hours', () => {
  it('a sample two days old is left out of a diagnosis; newer ones are returned newest first', async () => {
    const f = await fixture();
    const device = await f.device('diagnosed');
    await f.sample(device, ago(2 * DAY), 88);

    const diagnose = async () => {
      const res = await f.client.post(`/devices/${device}/diagnose`);
      expect(res.status).toBe(200);
      return (await res.json() as { recentMetrics: Array<{ cpuPercent: number }> }).recentMetrics.map((m) => m.cpuPercent);
    };
    expect(await diagnose()).toEqual([]);

    for (const [hours, cpu] of [[4, 4], [3, 3], [2, 2], [1, 1]] as const) await f.sample(device, ago(hours * HOUR), cpu);
    expect(await diagnose()).toEqual([1, 2, 3]);
  });

  it('getLatestMetric ignores a sample two days old; getRecentMetrics keeps its own window', async () => {
    const f = await fixture();
    const device = await f.device('alerting');
    await f.sample(device, ago(2 * DAY), 88);

    expect(await f.inOrg(() => getLatestMetric(device))).toBeNull();
    const threeDays = await f.inOrg(() => getRecentMetrics(device, 3 * 24 * 60));
    expect(threeDays.map((m) => m.cpuPercent)).toEqual([88]);

    await f.sample(device, ago(23 * HOUR), 42);
    expect((await f.inOrg(() => getLatestMetric(device)))?.cpuPercent).toBe(42);
    expect(await f.inOrg(() => getRecentMetrics(device, 60))).toEqual([]);
  });
});

describe('device detail: the last 24 hours', () => {
  it('returns at most 288 samples, newest first, none older than a day', async () => {
    const f = await fixture();
    const device = await f.device('detailed');
    await f.sample(device, ago(25 * HOUR), 25);
    await f.sample(device, ago(23 * HOUR), 23);
    const cpus = async () => {
      const res = await f.client.get(`/devices/${device}`);
      expect(res.status).toBe(200);
      return (await res.json() as { recentMetrics: Array<{ cpuPercent: number }> }).recentMetrics.map((m) => m.cpuPercent);
    };
    expect(await cpus()).toEqual([23]);

    await getTestDb().insert(deviceMetrics).values(Array.from({ length: 300 }, (_, i) => ({
      deviceId: device, orgId: f.org.id, timestamp: ago((i + 1) * 60_000), cpuPercent: i % 100, ramPercent: 1,
      ramUsedMb: 1, diskPercent: 1, diskUsedGb: 1,
    })));
    expect(await cpus()).toEqual(Array.from({ length: 288 }, (_, i) => i % 100));
  });
});

describe('AI device tool: the last 7 days', () => {
  it('returns at most five samples and none older than seven days', async () => {
    const f = await fixture();
    const device = await f.device('asked');
    await f.sample(device, ago(8 * DAY), 8);
    await f.sample(device, ago(6 * DAY), 6);
    const cpus = async () => (await f.deviceDetails({ deviceId: device })).recentMetrics
      .map((m: { cpuPercent: number }) => m.cpuPercent);
    expect(await cpus()).toEqual([6]);

    for (const days of [5, 4, 3, 2, 1]) await f.sample(device, ago(days * DAY), days);
    expect(await cpus()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('performance report', () => {
  it('with no range covers the last 30 days; an explicit range is inclusive at both ends', async () => {
    const f = await fixture();
    const device = await f.device('reported');
    const start = ago(40 * DAY);
    await f.sample(device, start, 90);
    await f.sample(device, ago(29 * DAY), 20);
    await f.sample(device, ago(DAY), 40);
    const run = (config: Record<string, unknown>) => f.inOrg(() => generatePerformanceReport(f.org.id, config, {
      principalKind: 'user', scope: { version: 1, kind: 'unrestricted', orgId: f.org.id },
      principalUserId: f.user.id, capturedAt: new Date(), fingerprint: 'f'.repeat(64),
    }));

    expect((await run({})).rows).toMatchObject([{ hostname: 'reported', avgCpu: 30, maxCpu: 40 }]);
    const dateRange = { start: start.toISOString(), end: start.toISOString() };
    expect((await run({ dateRange })).rows).toMatchObject([{ hostname: 'reported', avgCpu: 90, maxCpu: 90 }]);
  });
});

describe('process snapshot: the process-sample retention window', () => {
  afterEach(() => { delete process.env.PROCESS_SAMPLE_RETENTION_DAYS; });

  it('the route and the AI tool return the newest snapshot at or before the time, inside retention only', async () => {
    const f = await fixture();
    const device = await f.device('sampled');
    await f.processes(device, ago(9 * DAY), 'expired');

    const route = async (at: Date) => {
      const res = await f.client.get(`/devices/${device}/process-samples?at=${at.toISOString()}`);
      expect(res.status).toBe(200);
      return res.json() as Promise<{ sample: { topProcesses: Array<{ name: string }> } | null; hasAnySample: boolean }>;
    };
    const tool = (at: Date) => f.processSamples({ deviceId: device, at: at.toISOString() });

    // Only an expired sample: nothing to show, and nothing recorded either.
    for (const read of [route, tool]) {
      expect(await read(new Date())).toMatchObject({ sample: null, hasAnySample: false });
    }

    const sampledAt = ago(2 * DAY);
    await f.processes(device, sampledAt, 'two-days');
    await f.processes(device, ago(HOUR), 'one-hour');
    for (const read of [route, tool]) {
      expect((await read(new Date())).sample?.topProcesses[0]?.name).toBe('one-hour');
      // At the sample's own instant: "at or before" includes it.
      expect((await read(sampledAt)).sample?.topProcesses[0]?.name).toBe('two-days');
      expect(await read(ago(3 * DAY))).toMatchObject({ sample: null, hasAnySample: true });
    }

    // A longer configured retention keeps the older sample readable.
    process.env.PROCESS_SAMPLE_RETENTION_DAYS = '14';
    expect((await route(ago(8 * DAY))).sample?.topProcesses[0]?.name).toBe('expired');
  });

  it('range markers include both ends of the requested range', async () => {
    const f = await fixture();
    const device = await f.device('marked');
    const times = [ago(3 * HOUR), ago(2 * HOUR), ago(HOUR)];
    for (const at of times) await f.processes(device, at, 'p');

    const res = await f.client.get(
      `/devices/${device}/process-samples?from=${times[0]!.toISOString()}&to=${times[1]!.toISOString()}`);
    expect(await res.json()).toEqual({ markers: [times[0]!.toISOString(), times[1]!.toISOString()] });
  });
});

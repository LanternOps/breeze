import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { Registry, type Counter } from 'prom-client';

import { deviceMetrics, devices } from '../../db/schema';
import type { AgentAuthContext } from '../../middleware/agentAuth';
import { processSampleRoutes } from '../../routes/agents/processSample';
import { rollupDeviceMetricsRange } from '../../services/metricRollups';
import { metricsRegistry } from '../../services/metricsRegistry';
import {
  METRIC_ROWS_WRITTEN_METRIC,
  METRIC_TABLE_BYTES_METRIC,
  createMetricStorageSampler,
  queryMetricTableSizes,
  registerMetricStorageGauge,
} from '../../services/metricsStore/storageMetrics';
import { CURRENT_METRIC_TABLES, PLANNED_METRIC_TABLES } from '../../services/metricsStore/tables';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

/**
 * #14216 W01. The unit suite injects the size query and mocks the writers, so
 * it cannot show that the query runs as the app role, that it reaches the
 * second level of partitions, or that the driver reports an upsert's row count.
 */

/** Sizes as the sampler publishes them, through the app's own pool. */
async function publishedSizes(): Promise<Map<string, number>> {
  const sampler = createMetricStorageSampler({ querySizes: queryMetricTableSizes });
  const registry = new Registry();
  registerMetricStorageGauge(registry, sampler);
  await sampler.sample();
  const { values } = await registry.getSingleMetric(METRIC_TABLE_BYTES_METRIC)!.get();
  return new Map(values.map((sample) => [String(sample.labels.table), sample.value]));
}

/** The partition tree walked one level at a time from the test, not by the query under test. */
async function treeBytes(root: string): Promise<{ bytes: number; relations: string[]; depth: number }> {
  let level = [root];
  const relations: string[] = [];
  let bytes = 0;
  let depth = 0;
  while (level.length > 0) {
    const next: string[] = [];
    for (const name of level) {
      relations.push(name);
      const [size] = (await getTestDb().execute(
        sql`select pg_total_relation_size(${name}::regclass)::text as bytes`,
      )) as unknown as Array<{ bytes: string }>;
      bytes += Number(size!.bytes);
      const children = (await getTestDb().execute(
        sql`select inhrelid::regclass::text as name from pg_inherits where inhparent = ${name}::regclass`,
      )) as unknown as Array<{ name: string }>;
      next.push(...children.map((child) => child.name));
    }
    level = next;
    if (next.length > 0) depth += 1;
  }
  return { bytes, relations, depth };
}

/**
 * The published sizes beside the test's own, read while nothing moved: autovacuum
 * can grow a table between two reads, so measure again until both sides agree.
 */
async function settledSizes(tables: string[]) {
  const measure = async () => Promise.all(tables.map((table) => treeBytes(table)));
  for (let attempt = 0; ; attempt += 1) {
    const before = await measure();
    const published = await publishedSizes();
    const after = await measure();
    const still = before.every((tree, i) => tree.bytes === after[i]!.bytes);
    if (still || attempt === 4) return { published, trees: after };
  }
}

async function rowsWritten(table: string): Promise<number> {
  const { values } = await (metricsRegistry.getSingleMetric(METRIC_ROWS_WRITTEN_METRIC) as Counter<'table'>).get();
  return values.find((sample) => sample.labels.table === table)?.value ?? 0;
}

async function createDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: org.id,
      siteId: site.id,
      agentId: `metrics-store-${Date.now()}`,
      hostname: 'metrics-store',
      osType: 'linux',
      osVersion: 'test',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
    })
    .returning({ id: devices.id, agentId: devices.agentId });
  return { org, partner, site, device: device! };
}

describe('metricsStore storage metrics (#14216 W01)', () => {
  it('metric_rollups is the parent plus every partition below it', async () => {
    const { published, trees } = await settledSizes(['metric_rollups']);
    const tree = trees[0]!;
    // Two levels (month, then bucket size): a query that stopped at the first would read about 0.
    expect(tree.depth).toBeGreaterThanOrEqual(2);
    expect(tree.bytes).toBeGreaterThan(0);
    expect(published.get('metric_rollups')).toBe(tree.bytes);
  });

  it('publishes every metric table that exists, and no label for a planned one that does not', async () => {
    const names = [...CURRENT_METRIC_TABLES, ...PLANNED_METRIC_TABLES];
    const existing: string[] = [];
    for (const name of names) {
      const [row] = (await getTestDb().execute(
        sql`select to_regclass(${`public.${name}`}) is not null as present`,
      )) as unknown as Array<{ present: boolean }>;
      if (row!.present) existing.push(name);
    }
    expect(existing).toEqual(expect.arrayContaining(['device_metrics', 'device_process_samples']));

    const { published, trees } = await settledSizes(existing);
    expect(Object.fromEntries(published)).toEqual(
      Object.fromEntries(existing.map((name, i) => [name, trees[i]!.bytes])),
    );
  });

  it('counts the rollup rows a pass wrote, inserted and then updated', async () => {
    const { org, device } = await createDevice();
    const now = new Date();
    const from = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - 3_600_000);
    const to = new Date(from.getTime() + 900_000);
    await getTestDb().insert(deviceMetrics).values({
      orgId: org.id,
      deviceId: device.id,
      timestamp: new Date(from.getTime() + 60_000),
      cpuPercent: 10,
      ramPercent: 50,
      ramUsedMb: 2048,
      diskPercent: 40,
      diskUsedGb: 120,
    });

    const before = await rowsWritten('metric_rollups');
    await rollupDeviceMetricsRange({ orgId: org.id, from, to, now });
    const [stored] = (await getTestDb().execute(
      sql`select count(*)::int as rows from metric_rollups where org_id = ${org.id}`,
    )) as unknown as Array<{ rows: number }>;
    expect(stored!.rows).toBeGreaterThan(0);
    const inserted = (await rowsWritten('metric_rollups')) - before;
    expect(inserted).toBe(stored!.rows);

    await rollupDeviceMetricsRange({ orgId: org.id, from, to, now });
    expect((await rowsWritten('metric_rollups')) - before).toBe(inserted * 2);
  });

  it('counts one row per accepted process sample', async () => {
    const { org, partner, site, device } = await createDevice();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', {
        deviceId: device.id,
        agentId: device.agentId,
        orgId: org.id,
        partnerId: partner.id,
        siteId: site.id,
        role: 'agent',
      } as AgentAuthContext);
      await next();
    });
    app.route('/', processSampleRoutes);
    const post = (timestamp: string) =>
      app.request(`/${device.agentId}/process-sample`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp, processes: [] }),
      });

    const before = await rowsWritten('device_process_samples');
    expect((await post(new Date().toISOString())).status).toBe(201);
    expect(await rowsWritten('device_process_samples')).toBe(before + 1);
    expect((await post('not a time')).status).toBe(400);
    expect(await rowsWritten('device_process_samples')).toBe(before + 1);
  });
});

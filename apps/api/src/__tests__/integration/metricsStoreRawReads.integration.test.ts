import './setup';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceMetrics, deviceProcessSamples, devices } from '../../db/schema';
import { exportSamplesPage, interfaceHistory, telemetryFreshness } from '../../services/metricsStore';
import { performanceDeviceSeries } from '../../services/portal/performanceReadModel';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

/**
 * #14216 W04: the moved raw reads on real Postgres. The unit suite pins the SQL
 * text; this shows what it returns, and that the query's own org and site
 * filters hold where RLS alone would let the row through (the system context).
 */
const NOW = new Date('2026-10-07T12:00:00.000Z');
const RANGE = { from: new Date('2026-10-06T12:00:00.000Z'), to: NOW };
const SYSTEM: DbAccessContext = { scope: 'system', orgId: null, accessibleOrgIds: null, userId: null };

const at = (iso: string) => new Date(`2026-10-0${iso}Z`);
const eth = (name: string, rate: number) => ({
  name, speed: 1000, inBytesPerSec: rate, outBytesPerSec: rate + 1, inErrors: 0, outErrors: 2,
  inBytes: 1, outBytes: 1, inPackets: 1, outPackets: 1,
});

async function addSample(orgId: string, deviceId: string, timestamp: Date, interfaceStats: unknown = null) {
  await getTestDb().insert(deviceMetrics).values({
    orgId, deviceId, timestamp,
    cpuPercent: 10, ramPercent: 20, ramUsedMb: 3000, diskPercent: 40, diskUsedGb: 50,
    interfaceStats: interfaceStats as never,
  });
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA1 = await createSite({ orgId: orgA.id });
  const siteA2 = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const a1 = await createDevice({ orgId: orgA.id, siteId: siteA1.id, hostname: 'a1' });
  const a2 = await createDevice({ orgId: orgA.id, siteId: siteA2.id, hostname: 'a2' });
  const b1 = await createDevice({ orgId: orgB.id, siteId: siteB.id, hostname: 'b1' });
  return {
    orgA: orgA.id, orgB: orgB.id, siteA1: siteA1.id, siteA2: siteA2.id, a1: a1.id, a2: a2.id, b1: b1.id,
    ctxA: {
      scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], userId: null, currentPartnerId: partner.id,
    } as DbAccessContext,
  };
}

describe('metricsStore raw reads (#14216 W04)', () => {
  it('interfaceHistory returns the portal series: newest sample per bucket, both interfaces, range bounds', async () => {
    const t = await seed();
    await addSample(t.orgA, t.a1, at('6T11:59:59.999'), [eth('eth0', 900)]); // before `from`
    await addSample(t.orgA, t.a1, RANGE.from, [eth('eth0', 90)]); // at `from`
    await addSample(t.orgA, t.a1, at('7T11:45:00.000'), null);
    await addSample(t.orgA, t.a1, at('7T11:46:00.000'), { name: 'not a list' });
    await addSample(t.orgA, t.a1, at('7T11:50:10.000'), [eth('eth0', 100), eth('wlan0', 200)]);
    await addSample(t.orgA, t.a1, at('7T11:53:00.000'), [eth('eth0', 110), { name: 5 }, eth('', 1)]); // same bucket, newer
    await addSample(t.orgA, t.a1, at('7T11:55:00.000'), [eth('eth0', 120), eth('wlan0', 220)]);
    await addSample(t.orgA, t.a1, NOW, [eth('eth0', 901)]); // at `to`
    await addSample(t.orgA, t.a2, at('7T11:55:00.000'), [eth('eth0', 902)]); // another device

    const rows = await withDbAccessContext(t.ctxA, () => interfaceHistory({ orgIds: [t.orgA] }, RANGE, t.a1, 300));
    const bucket = (value: Date | string) =>
      (value instanceof Date ? value : new Date(`${value.replace(' ', 'T')}Z`)).toISOString();
    const series = rows.map((row) => [bucket(row.bucket_start), row.name, Number(row.in_bytes_per_sec)]);
    expect(series).toEqual([
      ['2026-10-06T12:00:00.000Z', 'eth0', 90],
      ['2026-10-07T11:50:00.000Z', 'eth0', 110],
      ['2026-10-07T11:50:00.000Z', 'wlan0', 200],
      ['2026-10-07T11:55:00.000Z', 'eth0', 120],
      ['2026-10-07T11:55:00.000Z', 'wlan0', 220],
    ]);
    expect(rows[1]).toMatchObject({ speed: 1000, out_bytes_per_sec: 111, in_errors: 0, out_errors: 2 });

    const portal = await withDbAccessContext(t.ctxA, () => performanceDeviceSeries(t.orgA, t.a1, '24h', NOW));
    expect(
      portal!.interfaces.flatMap((point) => point.interfaces.map((i) => [point.timestamp, i.name, i.inBytesPerSec])),
    ).toEqual(series);

    await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, t.a1));
    expect(await withDbAccessContext(t.ctxA, () => interfaceHistory({ orgIds: [t.orgA] }, RANGE, t.a1, 300))).toEqual([]);
  });

  it('exportSamplesPage starts after `from`, ends before `to`, and pages without a gap or a repeat', async () => {
    const t = await seed();
    for (const time of [RANGE.from, at('7T09:00:00.000'), at('7T09:00:00.001'), at('7T10:00:00.000'), NOW]) {
      await addSample(t.orgA, t.a1, time);
    }
    const seen: string[] = [];
    await withDbAccessContext(t.ctxA, async () => {
      let after: string[] | null = null;
      for (let page = 0; page < 6; page += 1) {
        const rows: Awaited<ReturnType<typeof exportSamplesPage>> =
          await exportSamplesPage({ orgIds: [t.orgA] }, RANGE, { after, limit: 1 });
        if (rows.length === 0) break;
        seen.push(rows[0]!.timestamp.toISOString());
        after = [rows[0]!.deviceId, rows[0]!.timestampText];
      }
    });
    expect(seen).toEqual(['2026-10-07T09:00:00.000Z', '2026-10-07T09:00:00.001Z', '2026-10-07T10:00:00.000Z']);
  });

  it('every read applies the org, site and device restriction itself, not only through RLS', async () => {
    const t = await seed();
    const ts = at('7T11:55:00.000');
    await addSample(t.orgA, t.a1, ts, [eth('eth0', 1)]);
    await addSample(t.orgA, t.a2, ts, [eth('eth0', 2)]);
    await addSample(t.orgB, t.b1, ts, [eth('eth0', 3)]);
    const probe = { source: 'device_metrics', column: 'cpu_percent', bucketSeconds: 1800 } as const;

    await withDbAccessContext(SYSTEM, async () => {
      const exported = async (scope: Parameters<typeof exportSamplesPage>[0]) =>
        (await exportSamplesPage(scope, RANGE, { after: null, limit: 10 })).map((row) => row.deviceId).sort();
      expect(await exported({ orgIds: [t.orgA, t.orgB] })).toEqual([t.a1, t.a2, t.b1].sort());
      expect(await exported({ orgIds: [t.orgA] })).toEqual([t.a1, t.a2].sort());
      expect(await exported({ orgIds: [t.orgA], siteIds: [t.siteA2] })).toEqual([t.a2]);
      expect(await exported({ orgIds: [t.orgA], deviceIds: [t.a1, t.b1] })).toEqual([t.a1]);
      expect(await exported({ orgIds: [t.orgA], siteIds: [] })).toEqual([]);

      for (const [scope, found] of [
        [{ orgIds: [t.orgA] }, 1],
        [{ orgIds: [t.orgB] }, 0],
        [{ orgIds: [t.orgA], siteIds: [t.siteA2] }, 0],
        [{ orgIds: [t.orgA], deviceIds: [t.a2] }, 0],
      ] as const) {
        expect(await interfaceHistory(scope, RANGE, t.a1, 300)).toHaveLength(found);
        expect(await telemetryFreshness(scope, RANGE, { ...probe, deviceId: t.a1 })).toBe(found);
      }
    });

    // And RLS still applies under it: org A's context cannot read org B by naming it.
    await withDbAccessContext(t.ctxA, async () => {
      expect(await exportSamplesPage({ orgIds: [t.orgB] }, RANGE, { after: null, limit: 10 })).toEqual([]);
      expect(await interfaceHistory({ orgIds: [t.orgB] }, RANGE, t.b1, 300)).toEqual([]);
      expect(await telemetryFreshness({ orgIds: [t.orgB] }, RANGE, { ...probe, deviceId: t.b1 })).toBe(0);
    });
  });

  it('telemetryFreshness counts buckets with a sample of either source, inside the range only', async () => {
    const t = await seed();
    for (const time of ['6T11:59:59.999', '7T09:00:00.000', '7T09:29:59.000', '7T10:00:00.000', '7T12:00:00.000']) {
      await addSample(t.orgA, t.a1, at(time));
      await getTestDb().insert(deviceProcessSamples).values({
        orgId: t.orgA, deviceId: t.a1, timestamp: at(time), agentTimestamp: at(time), topProcesses: [],
      });
    }
    await withDbAccessContext(t.ctxA, async () => {
      const count = (source: 'device_metrics' | 'device_process_samples', column: string) =>
        telemetryFreshness({ orgIds: [t.orgA] }, RANGE, { deviceId: t.a1, source, column, bucketSeconds: 1800 });
      expect(await count('device_metrics', 'cpu_percent')).toBe(2);
      expect(await count('device_process_samples', 'top_processes')).toBe(2);
      expect(await count('device_metrics', 'disk_read_bps')).toBe(0); // never reported
    });
  });
});

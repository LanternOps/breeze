/**
 * Bounds on what one device's reports can store, against real Postgres and
 * Redis: the active address-history limit (with its per-device advisory lock
 * and the single-statement refresh), and the per-device failure-counter hash
 * the monitoring-results route keeps.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceIpHistory } from '../../db/schema';
import {
  checkIpHistoryNewRowBudget,
  DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT,
  IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY,
  processDeviceIPHistoryUpdate,
  recordIpHistoryNewRows,
} from '../../services/deviceIpHistory';
import {
  applyMonitoringFailureCounters,
  MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE,
  monitoringFailureCounterKey,
  MONITORING_FAILURE_COUNTER_TTL_SECONDS,
} from '../../services/monitoringResultsIngest';
import { getRedis } from '../../services/redis';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';

async function newDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return { orgId: org.id, deviceId: device.id };
}

/** 100 distinct IPv4 entries on one interface. */
function batch(octet: number) {
  return Array.from({ length: 100 }, (_, i) => ({
    interfaceName: `eth${octet}`,
    ipAddress: `10.${octet}.${Math.floor(i / 250)}.${(i % 250) + 1}`,
    ipType: 'ipv4',
  }));
}

async function counts(deviceId: string) {
  return withSystemDbAccessContext(async () => {
    const rows = await db
      .select({ active: deviceIpHistory.isActive, n: sql<number>`count(*)::int` })
      .from(deviceIpHistory)
      .where(eq(deviceIpHistory.deviceId, deviceId))
      .groupBy(deviceIpHistory.isActive);
    return {
      active: rows.find((r) => r.active)?.n ?? 0,
      inactive: rows.find((r) => !r.active)?.n ?? 0,
    };
  });
}

describe('address history per device', () => {
  it('keeps at most the active-row limit, keeping the newest report active', async () => {
    const { orgId, deviceId } = await newDevice();

    for (const octet of [1, 2, 3]) {
      await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
        changedIPs: batch(octet),
        detectedAt: new Date(Date.now() - (4 - octet) * 60_000).toISOString(),
      }));
    }

    const after = await counts(deviceId);
    expect(after.active).toBe(DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT);
    expect(after.inactive).toBe(300 - DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT);

    const newestActive = await withSystemDbAccessContext(() => db
      .select({ n: sql<number>`count(*)::int` })
      .from(deviceIpHistory)
      .where(and(
        eq(deviceIpHistory.deviceId, deviceId),
        eq(deviceIpHistory.interfaceName, 'eth3'),
        eq(deviceIpHistory.isActive, true),
      )));
    expect(newestActive[0]!.n).toBe(100);
  });

  it('refreshes a report that changes nothing without adding rows, and seeds an empty device', async () => {
    const { orgId, deviceId } = await newDevice();

    // No active rows yet: current addresses seed the history.
    await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
      currentIPs: batch(7).slice(0, 3),
      detectedAt: new Date(Date.now() - 120_000).toISOString(),
    }));
    expect(await counts(deviceId)).toEqual({ active: 3, inactive: 0 });

    // The same addresses again: last_seen moves, nothing is added.
    await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
      currentIPs: batch(7).slice(0, 3),
      changedIPs: [],
      removedIPs: [],
      detectedAt: new Date().toISOString(),
    }));
    expect(await counts(deviceId)).toEqual({ active: 3, inactive: 0 });
    const lastSeen = await withSystemDbAccessContext(() => db
      .select({ lastSeen: deviceIpHistory.lastSeen })
      .from(deviceIpHistory)
      .where(eq(deviceIpHistory.deviceId, deviceId)));
    for (const row of lastSeen) {
      expect(Date.now() - row.lastSeen.getTime()).toBeLessThan(60_000);
    }
  });

  it('dates a removal no later than the server clock', async () => {
    const { orgId, deviceId } = await newDevice();
    const [entry] = batch(9);
    await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, { changedIPs: [entry!] }));
    await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
      removedIPs: [entry!],
      detectedAt: '2099-01-01T00:00:00Z',
    }));

    const [row] = await withSystemDbAccessContext(() => db
      .select({ deactivatedAt: deviceIpHistory.deactivatedAt })
      .from(deviceIpHistory)
      .where(eq(deviceIpHistory.deviceId, deviceId)));
    expect(row!.deactivatedAt).not.toBeNull();
    expect(row!.deactivatedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
  });
});

describe('new address rows per device per day', () => {
  it('past the daily budget, records new addresses over inactive rows: current addresses right, no rows added', async () => {
    const { orgId, deviceId } = await newDevice();
    const redis = getRedis();
    expect(redis).toBeTruthy();
    const quotaKey = `ingest_quota:ip_history_new_rows:rows:device:${deviceId}:${new Date().toISOString().slice(0, 10)}`;
    try {
      expect(await checkIpHistoryNewRowBudget(deviceId)).toBe(true);
      const seeded = await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
        changedIPs: batch(1),
        detectedAt: new Date(Date.now() - 120_000).toISOString(),
      }, { newRowsAllowed: true }));
      expect(seeded.insertedRows).toBe(100);
      await recordIpHistoryNewRows(deviceId, seeded.insertedRows);
      expect(Number(await redis!.get(quotaKey))).toBe(100);

      await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
        removedIPs: batch(1),
        detectedAt: new Date(Date.now() - 60_000).toISOString(),
      }));
      expect(await counts(deviceId)).toEqual({ active: 0, inactive: 100 });

      await recordIpHistoryNewRows(deviceId, IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY);
      const allowed = await checkIpHistoryNewRowBudget(deviceId);
      expect(allowed).toBe(false);
      const result = await withSystemDbAccessContext(() => processDeviceIPHistoryUpdate(deviceId, orgId, {
        changedIPs: batch(2),
        detectedAt: new Date().toISOString(),
      }, { newRowsAllowed: allowed }));

      expect(result.insertedRows).toBe(0);
      expect(await counts(deviceId)).toEqual({ active: 100, inactive: 0 });
      const active = await withSystemDbAccessContext(() => db
        .select({ interfaceName: deviceIpHistory.interfaceName, deactivatedAt: deviceIpHistory.deactivatedAt })
        .from(deviceIpHistory)
        .where(and(eq(deviceIpHistory.deviceId, deviceId), eq(deviceIpHistory.isActive, true))));
      expect(new Set(active.map((r) => r.interfaceName))).toEqual(new Set(['eth2']));
      expect(active.every((r) => r.deactivatedAt === null)).toBe(true);
    } finally {
      await redis!.del(quotaKey, quotaKey.replace(':rows:', ':bytes:'));
    }
  });
});

describe('monitoring failure counters per device', () => {
  it('keeps one hash per device, never past its field cap, with a TTL', async () => {
    const redis = getRedis();
    expect(redis).toBeTruthy();
    const deviceId = randomUUID();
    const key = monitoringFailureCounterKey(deviceId);
    try {
      const fill = Array.from({ length: MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE }, (_, i) => ({
        watchType: 'service' as const,
        name: `svc-${i}`,
        status: 'stopped' as const,
      }));
      const first = await applyMonitoringFailureCounters(redis!, deviceId, fill);
      expect(first.every((n) => n === 1)).toBe(true);

      const next = await applyMonitoringFailureCounters(redis!, deviceId, [
        { watchType: 'service', name: 'svc-1', status: 'stopped' },
        { watchType: 'service', name: 'brand-new', status: 'stopped' },
        { watchType: 'service', name: 'svc-2', status: 'running' },
      ]);
      expect(next).toEqual([2, -1, 1]);
      expect(await redis!.hlen(key)).toBe(MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE - 1);
      const ttl = await redis!.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3600);
    } finally {
      await redis!.del(key);
    }
  });

  it('a counter expires a TTL after its own last failure, and a recovery-only batch does not extend the hash', async () => {
    const redis = getRedis();
    expect(redis).toBeTruthy();
    const deviceId = randomUUID();
    const key = monitoringFailureCounterKey(deviceId);
    const t0 = Date.now();
    try {
      await applyMonitoringFailureCounters(redis!, deviceId, [
        { watchType: 'service', name: 'removed-later', status: 'stopped' },
        { watchType: 'service', name: 'sshd', status: 'stopped' },
        { watchType: 'process', name: 'sshd', status: 'stopped' },
      ], t0);
      // A service and a process of the same name count apart.
      expect(await redis!.hlen(key)).toBe(3);

      // A recovery-only batch leaves the hash TTL alone.
      await redis!.expire(key, 100);
      await applyMonitoringFailureCounters(redis!, deviceId, [
        { watchType: 'process', name: 'sshd', status: 'running' },
      ], t0 + 1_000);
      expect(await redis!.ttl(key)).toBeLessThanOrEqual(100);

      // Past the TTL, the removed watch's field is pruned while the device
      // keeps reporting another watch; a re-added watch starts at 1.
      const later = t0 + (MONITORING_FAILURE_COUNTER_TTL_SECONDS + 5) * 1000;
      const [count] = await applyMonitoringFailureCounters(redis!, deviceId, [
        { watchType: 'service', name: 'sshd', status: 'stopped' },
      ], later);
      expect(count).toBe(1);
      expect(await redis!.hexists(key, 'service:removed-later')).toBe(0);
      expect(await redis!.ttl(key)).toBeGreaterThan(100);
    } finally {
      await redis!.del(key);
    }
  });
});

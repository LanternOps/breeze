/**
 * What a fleet-wide status change costs the device-group re-evaluation queue
 * (#13956), against real Postgres and real Redis.
 *
 * Every `devices.status` writer calls `requestStatusTransitionReevaluation`
 * after its write commits. Before #13956 each transition enqueued one job and
 * each job opened one system transaction, even in an organization where no
 * dynamic group can use status. This suite drives the real writers (the
 * offline detector's WS-close path and a heartbeat's liveness write) for a
 * fleet of `FLEET_SIZE` devices and counts:
 *   - jobs enqueued (the queue's job counts once every after-commit enqueue
 *     has settled);
 *   - transactions opened by the jobs (`withSystemDbAccessContext` calls made
 *     while the jobs run, as the BullMQ worker runs them:
 *     `runDeviceGroupReevaluationJob`, one at a time);
 *   - the longest single job transaction, in milliseconds.
 *
 * Each case also checks the membership result, which must not depend on how
 * many jobs ran:
 *   1. warm: an organization whose groups do not use status, after one earlier
 *      job has run there, sees no job and no transaction for a whole fleet
 *      going offline and coming back; its hostname group keeps its members.
 *   2. cold: the same fleet going offline before any job has run there enqueues
 *      one job per device (nothing is known yet), and only the first job
 *      opens a transaction.
 *   3. an organization WITH a status group: every transition is still queued
 *      and evaluated, and the group follows the fleet offline and back.
 *
 * The numbers each case measured are printed as one `[#13956 cost]` line
 * (set `GROUP_STATUS_COST_REPORT` to a file path to collect them).
 */
import './setup';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { appendFileSync } from 'fs';
import { eq, inArray } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import {
  getDeviceGroupReevaluationQueue,
  previousDeviceStatus,
  requestStatusTransitionReevaluation,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
  type DeviceGroupReevaluationJobData,
} from '../../jobs/deviceGroupJobs';
import { getOfflineQueue, shutdownOfflineDetector, transitionDeviceOffline } from '../../jobs/offlineDetector';
import { closeRedis } from '../../services/redis';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { evaluateGroupMembership } from '../../services/groupMembership';
import { setupTestEnvironment } from './db-utils';

/**
 * Count and time every system transaction while `recording` is on. The
 * re-evaluation job looks `withSystemDbAccessContext` up on the module object
 * at call time, so this wrapper is what it opens.
 */
const txStats = vi.hoisted(() => ({ recording: false, count: 0, longestMs: 0 }));
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  const wrapped = (async (fn: () => Promise<unknown>, ...rest: unknown[]) => {
    if (!txStats.recording) return (actual.withSystemDbAccessContext as (...args: unknown[]) => Promise<unknown>)(fn, ...rest);
    txStats.count += 1;
    const started = performance.now();
    try {
      return await (actual.withSystemDbAccessContext as (...args: unknown[]) => Promise<unknown>)(fn, ...rest);
    } finally {
      txStats.longestMs = Math.max(txStats.longestMs, performance.now() - started);
    }
  }) as typeof actual.withSystemDbAccessContext;
  return { ...actual, withSystemDbAccessContext: wrapped };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

/** The stated fleet size for the measurements in the PR. */
const FLEET_SIZE = 200;

const SERVER_HOSTNAME_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }],
};
const OFFLINE_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'offline' }],
};

interface SeededDevice { id: string; agentId: string }

async function seedFleet(orgId: string, siteId: string, size: number): Promise<SeededDevice[]> {
  const lastSeenAt = new Date(Date.now() - 600_000);
  return withSystemDbAccessContext(async () => db.insert(devices).values(
    Array.from({ length: size }, (_, i) => ({
      orgId,
      siteId,
      agentId: `agent-${randomUUID()}`,
      // Every other device matches the hostname group.
      hostname: `${i % 2 === 0 ? 'srv' : 'wks'}-${i}-${randomUUID().slice(0, 6)}`,
      osType: 'windows' as const,
      osVersion: '10',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      status: 'online' as const,
      lastSeenAt,
    })),
  ).returning({ id: devices.id, agentId: devices.agentId }));
}

async function seedDynamicGroup(orgId: string, filter: FilterConditionGroup): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(deviceGroups).values({
      orgId,
      name: `dyn ${randomUUID().slice(0, 8)}`,
      type: 'dynamic',
      filterConditions: filter,
      filterFieldsUsed: extractFieldsFromFilter(filter),
    }).returning({ id: deviceGroups.id });
    return row!.id;
  });
}

async function memberIds(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((row) => row.deviceId).sort();
}

async function statuses(ids: string[]): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ status: devices.status }).from(devices).where(inArray(devices.id, ids)));
  return [...new Set(rows.map((row) => row.status))];
}

/** A heartbeat's liveness write: the previous status read in the same statement, then the request. */
async function heartbeatOnline(deviceId: string, orgId: string): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const [row] = await db.update(devices)
      .set({ status: 'online', lastSeenAt: new Date() })
      .where(eq(devices.id, deviceId))
      .returning({ previousStatus: previousDeviceStatus() });
    requestStatusTransitionReevaluation({ deviceId, orgId, from: row?.previousStatus ?? null, to: 'online' });
  });
}

async function goOffline(fleet: SeededDevice[]): Promise<void> {
  for (const device of fleet) {
    expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
  }
}

async function comeOnline(fleet: SeededDevice[], orgId: string): Promise<void> {
  for (const device of fleet) await heartbeatOnline(device.id, orgId);
}

/**
 * The enqueues are fire-and-forget after commit: wait until the queue's job
 * count has stopped moving, then read every queued job.
 */
async function settledJobs(): Promise<DeviceGroupReevaluationJobData[]> {
  const queue = getDeviceGroupReevaluationQueue();
  let previous = -1;
  let stableFor = 0;
  for (let i = 0; i < 100 && stableFor < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const counts = await queue.getJobCounts('delayed', 'waiting', 'active', 'completed', 'failed');
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    stableFor = total === previous ? stableFor + 1 : 0;
    previous = total;
  }
  const jobs = await queue.getJobs(['delayed', 'waiting'], 0, -1);
  return jobs.map((job) => job.data);
}

/** Run every queued job the way the worker does, counting its transactions. */
async function runJobs(jobs: DeviceGroupReevaluationJobData[]): Promise<{ transactions: number; longestMs: number }> {
  txStats.count = 0;
  txStats.longestMs = 0;
  txStats.recording = true;
  try {
    for (const job of jobs) await runDeviceGroupReevaluationJob(job);
  } finally {
    txStats.recording = false;
  }
  await getDeviceGroupReevaluationQueue().obliterate({ force: true });
  return { transactions: txStats.count, longestMs: Math.round(txStats.longestMs * 10) / 10 };
}

/** One line per case; also appended to `$GROUP_STATUS_COST_REPORT` when set (the runner hides passing tests' logs). */
function report(label: string, values: Record<string, number>): void {
  const line = `[#13956 cost] ${label} ${JSON.stringify({ fleet: FLEET_SIZE, ...values })}`;
  console.log(line);
  if (process.env.GROUP_STATUS_COST_REPORT) appendFileSync(process.env.GROUP_STATUS_COST_REPORT, `${line}\n`);
}

describe('a fleet-wide status change costs the re-evaluation queue only where a group uses status (#13956)', () => {
  beforeEach(async () => {
    txStats.recording = false;
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
    await getOfflineQueue().obliterate({ force: true }).catch(() => {});
  });

  afterAll(async () => {
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
    await getOfflineQueue().obliterate({ force: true }).catch(() => {});
    await shutdownDeviceGroupJobs();
    await shutdownOfflineDetector();
    await closeRedis();
  });

  runDb('warm: no job and no transaction when no group in the organization uses status', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const hostnameGroupId = await seedDynamicGroup(orgId, SERVER_HOSTNAME_FILTER);
    const fleet = await seedFleet(orgId, env.site.id, FLEET_SIZE + 1);
    const [first, ...rest] = fleet;
    // The hostname group's members, from a whole evaluation of the group.
    await withSystemDbAccessContext(() => evaluateGroupMembership(hostnameGroupId));
    const servers = await memberIds(hostnameGroupId);
    expect(servers.length).toBeGreaterThan(0);

    // One earlier transition in this organization, and its job.
    await goOffline([first!]);
    await runJobs(await settledJobs());

    await goOffline(rest);
    const offlineJobs = await settledJobs();
    const offlineRun = await runJobs(offlineJobs);
    expect(await statuses(rest.map((d) => d.id))).toEqual(['offline']);

    await comeOnline(rest, orgId);
    const onlineJobs = await settledJobs();
    const onlineRun = await runJobs(onlineJobs);
    expect(await statuses(rest.map((d) => d.id))).toEqual(['online']);

    report('warm, no status group', {
      offlineJobs: offlineJobs.length, offlineTransactions: offlineRun.transactions, offlineLongestTxMs: offlineRun.longestMs,
      onlineJobs: onlineJobs.length, onlineTransactions: onlineRun.transactions, onlineLongestTxMs: onlineRun.longestMs,
    });
    // Membership does not depend on the job count.
    expect(await memberIds(hostnameGroupId)).toEqual(servers);
    expect(offlineJobs.length).toBe(0);
    expect(onlineJobs.length).toBe(0);
    expect(offlineRun.transactions).toBe(0);
    expect(onlineRun.transactions).toBe(0);
  }, 120_000);

  runDb('cold: before anything is known only the first job opens a transaction', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const hostnameGroupId = await seedDynamicGroup(orgId, SERVER_HOSTNAME_FILTER);
    const fleet = await seedFleet(orgId, env.site.id, FLEET_SIZE);

    await goOffline(fleet);
    const jobs = await settledJobs();
    const run = await runJobs(jobs);

    report('cold, no status group', { jobs: jobs.length, transactions: run.transactions, longestTxMs: run.longestMs });
    expect(await memberIds(hostnameGroupId)).toEqual([]);
    // Nothing was known when these transitions happened, so each was queued.
    expect(jobs.length).toBe(FLEET_SIZE);
    expect(run.transactions).toBe(1);
  }, 120_000);

  runDb('an organization with a status group: every transition is still queued and evaluated', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const statusGroupId = await seedDynamicGroup(orgId, OFFLINE_FILTER);
    const hostnameGroupId = await seedDynamicGroup(orgId, SERVER_HOSTNAME_FILTER);
    const fleet = await seedFleet(orgId, env.site.id, FLEET_SIZE);
    const ids = fleet.map((d) => d.id).sort();

    await goOffline(fleet);
    const offlineJobs = await settledJobs();
    const offlineRun = await runJobs(offlineJobs);
    expect(await memberIds(statusGroupId)).toEqual(ids);

    await comeOnline(fleet, orgId);
    const onlineJobs = await settledJobs();
    const onlineRun = await runJobs(onlineJobs);
    expect(await memberIds(statusGroupId)).toEqual([]);

    report('status group present', {
      offlineJobs: offlineJobs.length, offlineTransactions: offlineRun.transactions, offlineLongestTxMs: offlineRun.longestMs,
      onlineJobs: onlineJobs.length, onlineTransactions: onlineRun.transactions, onlineLongestTxMs: onlineRun.longestMs,
    });
    // A status-only request never evaluates the hostname group.
    expect(await memberIds(hostnameGroupId)).toEqual([]);
    expect(offlineJobs.length).toBe(FLEET_SIZE);
    expect(onlineJobs.length).toBe(FLEET_SIZE);
    expect(offlineRun.transactions).toBe(FLEET_SIZE);
    expect(onlineRun.transactions).toBe(FLEET_SIZE);
  }, 120_000);
});

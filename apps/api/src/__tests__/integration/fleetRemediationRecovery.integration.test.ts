/**
 * A fleet remediation run whose queue jobs are gone: the findings tick starts
 * it again while it is in time, closes it as not sent after that, and reads the
 * results of what was sent.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices, fleetFindings, fleetRemediationRuns, fleetRemediationRunTargets } from '../../db/schema';
import {
  getFleetRemediationDispatchQueue,
  recoverOpenRemediationRuns,
  shutdownFleetRemediationDispatchJobs,
} from '../../jobs/fleetRemediationDispatch';
import { dispatchRunChunk, pollRunProgress } from '../../services/fleetFindings/dispatch';
import { closeRedis } from '../../services/redis';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { jobState } from './helpers/failedJob';
import { getTestDb } from './setup';

const system = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

let env: TestEnvironment;
let deviceId: string;

const commands = (type: string) => getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, type)));

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'execute' }] });
  deviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
  await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
});

afterAll(async () => {
  await shutdownFleetRemediationDispatchJobs();
  await closeRedis();
});

describe('a fleet remediation run', () => {
  async function run(createdAt: Date, commandType: 'restart_service' | 'reboot' = 'restart_service', target: Partial<typeof fleetRemediationRunTargets.$inferInsert> = {}) {
    const [finding] = await getTestDb().insert(fleetFindings).values({
      orgId: env.organization.id, kind: 'reliability_offenders', semanticKey: randomUUID(), title: 'finding',
      firstSeenAt: createdAt, lastSeenAt: createdAt,
    }).returning({ id: fleetFindings.id });
    const [row] = await getTestDb().insert(fleetRemediationRuns).values({
      orgId: env.organization.id, findingId: finding!.id, findingRevision: 1, actionKind: 'command', commandType,
      targetCount: 1, createdAt,
    }).returning({ id: fleetRemediationRuns.id });
    await getTestDb().insert(fleetRemediationRunTargets)
      .values({ runId: row!.id, orgId: env.organization.id, targetDeviceUuid: deviceId, ...target });
    return row!.id;
  }
  const statusOf = async (id: string) => {
    const [row] = await getTestDb().select().from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, id));
    const [target] = await getTestDb().select().from(fleetRemediationRunTargets).where(eq(fleetRemediationRunTargets.runId, id));
    return { run: row!.status, target: target!.status, reason: target!.skipReason };
  };
  const chunk = (id: string) => jobState('fleet-remediation-dispatch', `fleet-run-dispatch-${id}-0`);
  const poll = (id: string) => getFleetRemediationDispatchQueue().getJobScheduler(`fleet-run-poll-${id}`);

  it('whose jobs are gone is started again, and its command sent once', async () => {
    const id = await run(minutesAgo(5));
    await recoverOpenRemediationRuns();
    expect(await chunk(id)).toBe('waiting');
    expect(await poll(id)).toBeTruthy();
    await Promise.all([system(() => dispatchRunChunk(id, 0)), system(() => dispatchRunChunk(id, 0))]);
    await getFleetRemediationDispatchQueue().obliterate({ force: true });
    await recoverOpenRemediationRuns();
    expect(await chunk(id)).toBeNull();
    expect(await poll(id)).toBeTruthy();
    expect(await commands('restart_service')).toHaveLength(1);
  });

  it('is left to its own jobs in the first two minutes', async () => {
    const id = await run(minutesAgo(1));
    await recoverOpenRemediationRuns();
    expect(await chunk(id)).toBeNull();
    expect(await poll(id)).toBeFalsy();
    expect(await statusOf(id)).toEqual({ run: 'queued', target: 'pending', reason: null });
  });

  it('gets back only the page of targets that is still open', async () => {
    const id = await run(minutesAgo(5), 'restart_service', { status: 'succeeded', targetDeviceUuid: '00000000-0000-4000-8000-000000000000' });
    await getTestDb().insert(fleetRemediationRunTargets).values(Array.from({ length: 499 }, (_, n) => ({
      runId: id, orgId: env.organization.id, status: 'succeeded' as const,
      targetDeviceUuid: `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`,
    })));
    await getTestDb().insert(fleetRemediationRunTargets)
      .values({ runId: id, orgId: env.organization.id, targetDeviceUuid: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
    await recoverOpenRemediationRuns();
    expect(await chunk(id)).toBeNull();
    expect(await jobState('fleet-remediation-dispatch', `fleet-run-dispatch-${id}-1`)).toBe('waiting');
  });

  it('closes a restart that was not sent in time from the poll as well', async () => {
    const id = await run(minutesAgo(11), 'reboot');
    await system(() => pollRunProgress(id));
    expect(await statusOf(id)).toEqual({ run: 'failed', target: 'skipped', reason: 'not_sent_in_time' });
  });

  it.each([['restart_service', 31], ['reboot', 11]] as const)('that is too old is closed as not sent (%s, %i minutes)', async (type, age) => {
    const id = await run(minutesAgo(age), type);
    await recoverOpenRemediationRuns();
    expect(await statusOf(id)).toEqual({ run: 'failed', target: 'skipped', reason: 'not_sent_in_time' });
    expect(await chunk(id)).toBeNull();
  });

  it('sends no restart from a job that comes late', async () => {
    const id = await run(minutesAgo(11), 'reboot');
    await system(() => dispatchRunChunk(id, 0));
    expect(await commands('reboot')).toEqual([]);
    expect(await statusOf(id)).toEqual({ run: 'failed', target: 'skipped', reason: 'not_sent_in_time' });
  });

  it('whose command has finished gets its result', async () => {
    const [command] = await getTestDb().insert(deviceCommands)
      .values({ deviceId, type: 'restart_service', status: 'completed', payload: {}, result: {}, completedAt: minutesAgo(600) })
      .returning({ id: deviceCommands.id });
    const id = await run(minutesAgo(601), 'restart_service', { status: 'queued', queuedAt: minutesAgo(601), deviceCommandId: command!.id });
    await recoverOpenRemediationRuns();
    expect(await statusOf(id)).toMatchObject({ run: 'succeeded', target: 'succeeded' });
  });
});

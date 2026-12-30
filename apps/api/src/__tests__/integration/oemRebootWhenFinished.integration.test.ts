/**
 * The restart agreed to for a vendor update run, when the decision about it was
 * lost: the vendor updates tick asks for it once, and not late.
 */
import './setup';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceCommands, deviceOemUpdateStatus, devices } from '../../db/schema';
import { runOemUpdatesTick } from '../../jobs/oemUpdatesWorker';
import { settleRebootWhenFinished } from '../../services/oemUpdates/rebootWhenFinished';
import { closeRedis } from '../../services/redis';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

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
  await closeRedis();
});

describe('the restart agreed to for a vendor update run', () => {
  /** A finished Run now that needs a restart; the device has been up ever since. */
  async function finished(completedAt: Date, payload: Record<string, unknown> = {}, result: Record<string, unknown> = {}) {
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId, type: 'oem_update_run', status: 'completed', submittedOrgId: env.organization.id,
      createdAt: new Date(completedAt.getTime() - 600_000), executedAt: new Date(completedAt.getTime() - 590_000), completedAt,
      payload: { trigger: 'on_demand', rebootControlled: true, lane: 'dell', categories: ['firmware'], ...payload },
      result: { status: 'completed', stdout: JSON.stringify({
        lane: 'dell', outcome: 'success_reboot_required', toolVersion: '5.7.2', rawExitCode: 1, errorCode: null,
        rebootRequired: true, shutdownRequired: false, items: [], skippedCategories: [], takeover: 'not_attempted', ...result,
      }) },
    }).returning({ id: deviceCommands.id });
    await getTestDb().insert(deviceOemUpdateStatus).values({
      deviceId, orgId: env.organization.id, lane: 'dell', applicability: 'applicable', lastCommandId: command!.id,
      lastOutcome: 'success_reboot_required', rebootRequired: true, rebootPendingSince: completedAt,
    });
    await getTestDb().update(devices).set({ lastSeenAt: new Date(), uptimeSeconds: 30 * 24 * 3600 }).where(eq(devices.id, deviceId));
    return command!.id;
  }
  const owed = async () => (await getTestDb().select().from(deviceOemUpdateStatus)
    .where(eq(deviceOemUpdateStatus.deviceId, deviceId)))[0]!.rebootPendingSince;

  it('is sent by the tick when its decision was lost, once', async () => {
    const commandId = await finished(minutesAgo(10));
    await runOemUpdatesTick();
    expect(await commands('schedule_reboot')).toHaveLength(1);
    // Again, and from the job that was not lost after all.
    await runOemUpdatesTick();
    await settleRebootWhenFinished({ commandId, deviceId, orgId: env.organization.id });
    expect(await commands('schedule_reboot')).toHaveLength(1);
  });

  it('is sent once when two processes decide at the same time', async () => {
    const run = { commandId: await finished(minutesAgo(10)), deviceId, orgId: env.organization.id };
    await Promise.all([settleRebootWhenFinished(run), settleRebootWhenFinished(run), settleRebootWhenFinished(run)]);
    expect(await commands('schedule_reboot')).toHaveLength(1);
  });

  it('is left to its own decision in the first three minutes', async () => {
    await finished(minutesAgo(2));
    await runOemUpdatesTick();
    expect(await commands('schedule_reboot')).toEqual([]);
  });

  it('is not sent late: the device keeps reading as waiting for a restart', async () => {
    const commandId = await finished(minutesAgo(40));
    await runOemUpdatesTick();
    await settleRebootWhenFinished({ commandId, deviceId, orgId: env.organization.id });
    expect(await commands('schedule_reboot')).toEqual([]);
    expect(await owed()).not.toBeNull();
  });

  it('is not sent for a run that was refused while a restart was pending', async () => {
    await finished(minutesAgo(10), {}, { outcome: 'blocked_reboot_pending', errorCode: 'flash_guard_busy', rebootRequired: false });
    await runOemUpdatesTick();
    expect(await commands('schedule_reboot')).toEqual([]);
    expect(await owed()).not.toBeNull();
  });

  it.each([['a scheduled run', { trigger: 'scheduled' }], ['a run without the restart option', { rebootControlled: false }]])(
    'is not sent for %s', async (_what, payload) => {
      await finished(minutesAgo(10), payload);
      await runOemUpdatesTick();
      expect(await commands('schedule_reboot')).toEqual([]);
    });
});

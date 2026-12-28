/**
 * #15407 — what an offline device under "When offline: Skip" does to the later
 * actions of its run, against real PostgreSQL.
 *
 * The device is left out, never failed: under "On failure" Stop or Notify its
 * later actions are recorded as skipped and nobody is notified; under Continue
 * they run. The same holds for `run_script` and `execute_command`, in a
 * standalone automation and in one of a configuration policy.
 *
 * The later actions close in the transaction that records the skip, so a
 * replay reaches the same result whatever happened to the first attempt, also
 * when the device came online in between. The stall case below holds the first
 * attempt right after that transaction committed.
 *
 * All tenants, devices and commands are synthetic; no agent is connected.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import {
  automationActionResults,
  automationRunDeviceResults,
  automationRuns,
  automations,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  deviceCommands,
  devices,
  notificationChannelConfigs,
  notificationChannels,
  scripts,
  softwareCatalog,
  softwareVersions,
} from '../../db/schema';
import {
  type AutomationAction,
  createAutomationRunRecord,
  executeAutomationRun,
  executeConfigPolicyAutomationRun,
  replaceAutomationResourceBindings,
  resolveAutomationReferencesForOwner,
} from '../../services/automationRuntime';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const { sendWebhookNotificationMock, stall } = vi.hoisted(() => ({
  sendWebhookNotificationMock: vi.fn(),
  // When armed, the first attempt hangs on a ledger write made after a dispatch
  // transaction committed (one per action; `skipWrites` lets some through): a
  // stalled worker.
  stall: { arm: null as null | { reached: () => void; released: Promise<void>; skipWrites?: number } },
}));
vi.mock('../../services/eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue('event-id') }));
vi.mock('../../services/notificationSenders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/notificationSenders')>()),
  sendWebhookNotification: sendWebhookNotificationMock,
}));
vi.mock('../../services/automationActionResults', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/automationActionResults')>();
  return {
    ...actual,
    recordAutomationActionDispatch: async (...args: Parameters<typeof actual.recordAutomationActionDispatch>) => {
      const held = stall.arm;
      if (held?.skipWrites) {
        held.skipWrites -= 1;
      } else if (held) {
        stall.arm = null;
        held.reached();
        await held.released;
      }
      return actual.recordAutomationActionDispatch(...args);
    },
  };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

const OFFLINE = 'Device is offline, cannot execute command';
const MAINTENANCE = 'Device is in a maintenance window that suppresses script execution';
const LATER = 'Skipped: the device was offline at an earlier action';

type OnFailure = 'stop' | 'continue' | 'notify';
type FirstAction = 'run_script' | 'execute_command';
type Lane = 'standalone' | 'configuration policy';

async function fixture(
  lane: Lane,
  first: FirstAction,
  onFailure: OnFailure,
  /** A notification first, then the skipped action, then a software deployment. */
  deployLast = false,
) {
  const adminDb = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await adminDb.insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: `offline-skip-${randomUUID()}`,
    hostname: 'offline-skip',
    osType: 'linux' as const,
    osVersion: 'test',
    architecture: 'amd64',
    agentVersion: 'test',
    status: 'offline' as const,
  }).returning({ id: devices.id });
  const [script] = await adminDb.insert(scripts).values({
    orgId: org.id,
    partnerId: partner.id,
    name: `offline-skip-${randomUUID()}`,
    language: 'bash',
    content: 'echo synthetic',
    osTypes: ['linux'],
    runAs: 'system',
    timeoutSeconds: 60,
  }).returning({ id: scripts.id });
  const [channel] = await adminDb.insert(notificationChannels).values({
    orgId: org.id,
    partnerId: null,
    name: 'Offline skip webhook',
    type: 'webhook',
  }).returning({ id: notificationChannels.id });
  await adminDb.insert(notificationChannelConfigs).values({
    channelId: channel!.id,
    config: { url: 'https://hooks.example.invalid/automation', method: 'POST' },
  });

  const [catalogItem] = await adminDb.insert(softwareCatalog).values({
    orgId: org.id, name: `offline-skip-${randomUUID()}`, vendor: 'synthetic',
  }).returning({ id: softwareCatalog.id });
  await adminDb.insert(softwareVersions).values({
    catalogId: catalogItem!.id,
    version: '1.0.0',
    isLatest: true,
    fileType: 'deb',
    supportedOs: ['linux'],
    downloadUrl: 'https://downloads.example.invalid/synthetic.deb',
    checksum: 'a'.repeat(64),
  });

  const skipped = first === 'run_script'
    ? { type: 'run_script', scriptId: script!.id, whenOffline: 'skip' }
    : { type: 'execute_command', command: 'synthetic-skip-first', whenOffline: 'skip' };
  const actions = deployLast ? [
    { type: 'send_notification', notificationChannelId: channel!.id },
    skipped,
    { type: 'deploy_software', catalogId: catalogItem!.id },
  ] : [
    skipped,
    // Would queue for the offline device if it were dispatched.
    { type: 'execute_command', command: 'synthetic-skip-later', whenOffline: 'queue' },
    { type: 'send_notification', notificationChannelId: channel!.id },
  ];

  let runId: string;
  let execute: () => Promise<{ status: string; devicesFailed: number }>;
  if (lane === 'standalone') {
    const [automation] = await adminDb.insert(automations).values({
      orgId: org.id,
      partnerId: null,
      name: `Offline skip ${randomUUID()}`,
      trigger: { type: 'manual' },
      conditions: { type: 'devices', deviceIds: [device!.id] },
      actions,
      onFailure,
      ...(onFailure === 'notify' ? { notificationTargets: { channelIds: [channel!.id] } } : {}),
    }).returning();
    const axes = { orgId: org.id, partnerId: null };
    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      const resolved = await resolveAutomationReferencesForOwner(
        tx, axes, automation!.actions as AutomationAction[], automation!.notificationTargets ?? undefined,
      );
      await replaceAutomationResourceBindings(tx, automation!.id, axes, resolved);
    }));
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation: automation!, triggeredBy: 'offline-skip-integration' }));
    runId = run.id;
    execute = () => executeAutomationRun(run.id, [device!.id]);
  } else {
    const [policy] = await adminDb.insert(configurationPolicies)
      .values({ orgId: org.id, name: `Offline skip policy ${randomUUID()}` })
      .returning({ id: configurationPolicies.id });
    const [link] = await adminDb.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    const [item] = await adminDb.insert(configPolicyAutomations).values({
      featureLinkId: link!.id,
      name: `Offline skip item ${randomUUID()}`,
      triggerType: 'schedule',
      cronExpression: '0 2 * * *',
      timezone: 'UTC',
      actions,
      onFailure,
    }).returning();
    const occurrenceKey = `${item!.id}:schedule:202701010200`;
    runId = '';
    execute = () => executeConfigPolicyAutomationRun(
      item!, policy!.id, [device!.id], 'offline-skip-integration', { occurrenceKey },
    );
  }

  const readRunId = async () => {
    if (runId) return runId;
    const [row] = await getTestDb().select({ runId: automationRunDeviceResults.runId })
      .from(automationRunDeviceResults).where(eq(automationRunDeviceResults.deviceId, device!.id));
    return row!.runId;
  };
  return {
    deviceId: device!.id,
    execute,
    setOnline: () => getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, device!.id)),
    /** The window a script dispatch honours: that of the device's configuration policy. */
    openMaintenanceWindow: async () => {
      const [policy] = await getTestDb().insert(configurationPolicies)
        .values({ orgId: org.id, name: `Offline skip window ${randomUUID()}` })
        .returning({ id: configurationPolicies.id });
      const [link] = await getTestDb().insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'maintenance' })
        .returning({ id: configPolicyFeatureLinks.id });
      await getTestDb().insert(configPolicyMaintenanceSettings).values({
        featureLinkId: link!.id,
        recurrence: 'once',
        windowStart: new Date(Date.now() - 3_600_000).toISOString().slice(0, 19),
        durationHours: 4,
        timezone: 'UTC',
        suppressScripts: true,
      });
      await getTestDb().insert(configPolicyAssignments).values({
        configPolicyId: policy!.id, level: 'organization', targetId: org.id, priority: 0,
      });
    },
    /** Everything an operator can see of the run, for comparing attempts. */
    state: async () => {
      const id = await readRunId();
      const ledger = await getTestDb().select().from(automationActionResults).where(and(
        eq(automationActionResults.runId, id), eq(automationActionResults.deviceId, device!.id),
      )).orderBy(asc(automationActionResults.actionIndex));
      const [deviceRow] = await getTestDb().select().from(automationRunDeviceResults)
        .where(eq(automationRunDeviceResults.runId, id));
      const [run] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, id));
      const commands = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)
        .where(eq(deviceCommands.deviceId, device!.id));
      return {
        actions: ledger.map((row) => [row.status, row.message]),
        notified: ledger.some((row) => row.failureNotifiedAt !== null),
        device: { status: deviceRow!.status, error: deviceRow!.error },
        run: { status: run!.status, succeeded: run!.devicesSucceeded, failed: run!.devicesFailed },
        commands: commands.length,
      };
    },
  };
}

const LEFT_OUT = {
  actions: [['skipped', OFFLINE], ['skipped', LATER], ['skipped', LATER]],
  notified: false,
  device: { status: 'skipped', error: null },
  run: { status: 'completed', succeeded: 0, failed: 0 },
  commands: 0,
};

beforeEach(() => {
  sendWebhookNotificationMock.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => {
  stall.arm = null;
});

describe.each(['standalone', 'configuration policy'] as const)('an offline device under Skip, %s run (#15407)', (lane) => {
  for (const first of ['run_script', 'execute_command'] as const) {
    for (const onFailure of ['stop', 'notify'] as const) {
      runDb(`${first} with ${onFailure}: the later actions are skipped, nobody is notified, and a replay changes nothing`, async () => {
        const f = await fixture(lane, first, onFailure);

        expect(await f.execute()).toMatchObject({ status: 'completed', devicesFailed: 0 });
        expect(await f.state()).toEqual(LEFT_OUT);

        await f.setOnline();
        expect(await f.execute()).toMatchObject({ status: 'completed', devicesFailed: 0 });
        expect(await f.state()).toEqual(LEFT_OUT);
        expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
      }, 60_000);
    }

    runDb(`${first} with continue: the later actions run`, async () => {
      const f = await fixture(lane, first, 'continue');

      expect(await f.execute()).toMatchObject({ status: 'running' });

      const state = await f.state();
      expect(state.actions.map(([status]) => status)).toEqual(['skipped', 'queued', 'succeeded']);
      expect(state.actions[0]![1]).toBe(OFFLINE);
      expect(state.commands).toBe(1);
      expect(sendWebhookNotificationMock).toHaveBeenCalledTimes(1);
    }, 60_000);

    runDb(`${first} in a maintenance window with stop: the later actions still go on`, async () => {
      const f = await fixture(lane, first, 'stop');
      await f.openMaintenanceWindow();

      expect(await f.execute()).toMatchObject({ status: 'completed', devicesFailed: 0 });

      const state = await f.state();
      expect(state.actions.slice(0, 2)).toEqual([
        ['skipped', MAINTENANCE], ['skipped', MAINTENANCE],
      ]);
      expect(state.actions[2]![0]).toBe('succeeded');
      expect(sendWebhookNotificationMock).toHaveBeenCalledTimes(1);
    }, 60_000);

    runDb(`${first}: a replay of an attempt that stalled right after the skip sends nothing, though the device is online now`, async () => {
      const f = await fixture(lane, first, 'stop');
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const reached = new Promise<void>((resolve) => { stall.arm = { reached: resolve, released }; });

      const stalled = f.execute();
      await reached;
      await f.setOnline();
      const replay = await f.execute();
      const afterReplay = await f.state();
      release();
      const resumed = await stalled;

      expect(replay).toMatchObject({ status: 'completed', devicesFailed: 0 });
      expect(afterReplay).toEqual(LEFT_OUT);
      expect(resumed).toMatchObject({ status: 'completed', devicesFailed: 0 });
      expect(await f.state()).toEqual(LEFT_OUT);
      expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
    }, 60_000);

    runDb(`${first} after a notification: a software deployment that follows is not started, also by a replay with the device online`, async () => {
      const f = await fixture(lane, first, 'stop', true);
      // The notification counts as the device's own success, as for every skip beside one.
      const expected = {
        actions: [['succeeded', expect.any(String)], ['skipped', OFFLINE], ['skipped', LATER]],
        notified: false,
        device: { status: 'success', error: null },
        run: { status: 'completed', succeeded: 1, failed: 0 },
        commands: 0,
      };
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const reached = new Promise<void>((resolve) => { stall.arm = { reached: resolve, released, skipWrites: 1 }; });

      // Stalled after the skip committed: the replay goes through the deployment's batch claim.
      const stalled = f.execute();
      await reached;
      await f.setOnline();
      expect(await f.execute()).toMatchObject({ status: 'completed', devicesFailed: 0 });
      expect(await f.state()).toEqual(expected);
      release();
      expect(await stalled).toMatchObject({ status: 'completed', devicesFailed: 0 });

      expect(await f.state()).toEqual(expected);
      expect(sendWebhookNotificationMock).toHaveBeenCalledTimes(1);
    }, 60_000);

    runDb(`${first} with continue: a software deployment that follows is dispatched`, async () => {
      const f = await fixture(lane, first, 'continue', true);

      await f.execute();

      const state = await f.state();
      expect(state.actions.slice(0, 2).map(([status]) => status)).toEqual(['succeeded', 'skipped']);
      expect(state.actions[2]![1]).not.toBe(LATER);
      expect(state.commands).toBe(1);
    }, 60_000);

    runDb(`${first}: concurrent attempts reach the same result`, async () => {
      const f = await fixture(lane, first, 'notify');

      const outcomes = await Promise.all([f.execute(), f.execute(), f.execute()]);

      for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'completed', devicesFailed: 0 });
      expect(await f.state()).toEqual(LEFT_OUT);
      expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
    }, 60_000);
  }
});

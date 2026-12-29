/**
 * A recorded automation run and the devices it names.
 *
 * A run records the devices it was created for (automation_runs.target_device_ids)
 * and the executor dispatches to that list later. Between the two, a device on
 * the list can be reinstalled (the install incarnation boundary), deleted,
 * moved to another organization or decommissioned. A run created before any of
 * those must not act on the device afterwards: a reinstalled device's new
 * install is not the install the run was created for, so it gets no command
 * from that run (the automation reaches it as fresh work on its next firing).
 * The other devices of the same run are unaffected. The run records the install
 * incarnation of each target when it is created and compares it with the
 * device's current incarnation, so the decision does not depend on the
 * application's and the database's clocks agreeing. All rows are synthetic.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  automationActionResults,
  automationRunDeviceResults,
  automationRuns,
  automations,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
} from '../../db/schema';
import {
  createAutomationRunRecord,
  executeAutomationRun,
  executeConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRun,
} from '../../services/automationRuntime';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// A seam between two actions of one pass: after a raw command is delivered
// (outside the claim transaction), the hook may run, e.g. a reinstall.
const afterDelivery = vi.hoisted(() => ({
  hook: null as null | ((deviceId: string, content: string) => Promise<void>),
}));
vi.mock('../../services/scriptDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/scriptDispatch')>();
  return {
    ...actual,
    dispatchScriptToDevice: async (input: Parameters<typeof actual.dispatchScriptToDevice>[0]) => {
      const result = await actual.dispatchScriptToDevice(input);
      const hook = afterDelivery.hook;
      if (!hook || input.source.kind !== 'raw' || !result.ok || !result.deliver) return result;
      const deliver = result.deliver;
      const content = input.source.content;
      return {
        ...result,
        deliver: async () => {
          const delivered = await deliver();
          await hook(input.device.id, content);
          return delivered;
        },
      };
    },
  };
});

function deviceValues(orgId: string, siteId: string, name: string) {
  return {
    orgId,
    siteId,
    agentId: `${name}-${randomUUID()}`,
    hostname: name,
    osType: 'linux' as const,
    osVersion: 'test',
    architecture: 'amd64',
    agentVersion: 'test',
    status: 'online' as const,
  };
}

async function fixture() {
  const adminDb = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const otherSite = await createSite({ orgId: otherOrg.id });
  const [changed, unchanged] = await adminDb.insert(devices).values([
    deviceValues(org.id, site.id, 'run-target-changed'),
    deviceValues(org.id, site.id, 'run-target-unchanged'),
  ]).returning();
  const [automation] = await adminDb.insert(automations).values({
    orgId: org.id,
    partnerId: null,
    name: `Recorded run boundary automation ${randomUUID()}`,
    trigger: { type: 'manual' },
    conditions: { type: 'devices', deviceIds: [changed!.id, unchanged!.id] },
    actions: [{ type: 'execute_command', command: 'synthetic-run-boundary' }],
    onFailure: 'continue',
  }).returning();
  const { run, targetDeviceIds } = await withSystemDbAccessContext(() =>
    createAutomationRunRecord({ automation: automation!, triggeredBy: 'run-boundary-test' }));
  expect([...targetDeviceIds].sort()).toEqual([changed!.id, unchanged!.id].sort());
  return { adminDb, org, otherOrg, otherSite, changed: changed!, unchanged: unchanged!, run };
}

async function commandDevices(deviceIds: string[]) {
  const rows = await getTestDb()
    .select({ deviceId: deviceCommands.deviceId })
    .from(deviceCommands)
    .where(inArray(deviceCommands.deviceId, deviceIds));
  return rows.map((row) => row.deviceId);
}

async function commandContents(deviceId: string) {
  const rows = await getTestDb()
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(eq(deviceCommands.deviceId, deviceId));
  return rows.map((row) => JSON.stringify(row.payload));
}

function reinstall(deviceId: string, expectedIncarnation = 1) {
  return withSystemDbAccessContext(() => runInstallIncarnationBoundary({
    deviceId,
    expectedIncarnation,
    actorUserId: null,
  }));
}

/**
 * Stand-in for an application clock that differs from the database clock. The
 * install start is guarded (it changes only with the incarnation), so the
 * run's creation time is moved instead: it is set `offsetSeconds` after the
 * device's install start (read in the session time zone, as the executor
 * reads both).
 */
async function setRunCreatedRelativeToInstallStart(runId: string, deviceId: string, offsetSeconds: number) {
  await getTestDb().execute(sql`
    UPDATE automation_runs
       SET created_at = (SELECT d.incarnation_started_at FROM devices d WHERE d.id = ${deviceId}::uuid)::timestamp
         + make_interval(secs => ${offsetSeconds})
     WHERE id = ${runId}::uuid`);
}

async function deviceResult(runId: string, deviceId: string) {
  const [row] = await getTestDb()
    .select({ status: automationRunDeviceResults.status, error: automationRunDeviceResults.error })
    .from(automationRunDeviceResults)
    .where(and(eq(automationRunDeviceResults.runId, runId), eq(automationRunDeviceResults.deviceId, deviceId)));
  return row;
}

describe('a recorded automation run does not act on a device that changed after the run was created', () => {
  runDb('a device reinstalled after the run was created gets no command from it; the other target still does', async () => {
    const { changed, unchanged, run } = await fixture();
    await withSystemDbAccessContext(() => runInstallIncarnationBoundary({
      deviceId: changed.id,
      expectedIncarnation: 1,
      actorUserId: null,
    }));

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('reinstalled'),
    });
  }, 30_000);

  runDb('a device reinstalled BEFORE the run was created is fresh work and is dispatched', async () => {
    const adminDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [device] = await adminDb.insert(devices).values(deviceValues(org.id, site.id, 'reinstalled-first')).returning();
    await withSystemDbAccessContext(() => runInstallIncarnationBoundary({
      deviceId: device!.id,
      expectedIncarnation: 1,
      actorUserId: null,
    }));
    const [automation] = await adminDb.insert(automations).values({
      orgId: org.id,
      partnerId: null,
      name: `Fresh run automation ${randomUUID()}`,
      trigger: { type: 'manual' },
      conditions: { type: 'devices', deviceIds: [device!.id] },
      actions: [{ type: 'execute_command', command: 'synthetic-fresh-run' }],
      onFailure: 'stop',
    }).returning();
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation: automation!, triggeredBy: 'fresh-run-test' }));

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([device!.id])).toEqual([device!.id]);
  }, 30_000);

  runDb('a device deleted after the run was created gets no command; the other target still does', async () => {
    const { adminDb, changed, unchanged, run } = await fixture();
    await adminDb.delete(devices).where(eq(devices.id, changed.id));

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    const [row] = await adminDb.select({ logs: automationRuns.logs }).from(automationRuns).where(eq(automationRuns.id, run.id));
    expect(JSON.stringify(row!.logs)).toContain(changed.id);
  }, 30_000);

  runDb('a device moved to another organization after the run was created gets no command', async () => {
    const { adminDb, otherOrg, otherSite, changed, unchanged, run } = await fixture();
    await adminDb.update(devices).set({ orgId: otherOrg.id, siteId: otherSite.id }).where(eq(devices.id, changed.id));

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({ status: 'failed' });
  }, 30_000);

  runDb('a device decommissioned after the run was created gets no command', async () => {
    const { adminDb, changed, unchanged, run } = await fixture();
    await adminDb.update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, changed.id));

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('decommissioned'),
    });
  }, 30_000);

  runDb('a configuration-policy run recorded before a target was reinstalled gives it no command', async () => {
    const adminDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [changed, unchanged] = await adminDb.insert(devices).values([
      deviceValues(org.id, site.id, 'cp-run-reinstalled'),
      deviceValues(org.id, site.id, 'cp-run-unchanged'),
    ]).returning();
    const [policy] = await adminDb.insert(configurationPolicies)
      .values({ orgId: org.id, name: `Run boundary policy ${randomUUID()}` })
      .returning({ id: configurationPolicies.id });
    const [link] = await adminDb.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    const [cpAutomation] = await adminDb.insert(configPolicyAutomations)
      .values({
        featureLinkId: link!.id,
        name: `Run boundary policy automation ${randomUUID()}`,
        triggerType: 'schedule',
        cronExpression: '0 2 * * *',
        timezone: 'UTC',
        actions: [{ type: 'execute_command', command: 'synthetic-config-policy-boundary' }],
      })
      .returning();
    const occurrenceKey = `${cpAutomation!.id}:schedule:202701010200`;
    const targets = [changed!.id, unchanged!.id];
    await withSystemDbAccessContext(() => recordConfigPolicyAutomationRun({
      automation: cpAutomation!,
      configPolicyId: policy!.id,
      targetDeviceIds: targets,
      triggeredBy: 'run-boundary-test',
      occurrenceKey,
    }));
    await withSystemDbAccessContext(() => runInstallIncarnationBoundary({
      deviceId: changed!.id,
      expectedIncarnation: 1,
      actorUserId: null,
    }));

    const outcome = await withSystemDbAccessContext(() => executeConfigPolicyAutomationRun(
      cpAutomation!,
      policy!.id,
      targets,
      'run-boundary-test',
      { occurrenceKey },
    ));

    expect(await commandDevices(targets)).toEqual([unchanged!.id]);
    expect(await deviceResult(outcome.runId, changed!.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('reinstalled'),
    });
  }, 30_000);
});

describe('the install a recorded run was created for is its recorded incarnation, not a time', () => {
  runDb('a reinstall is refused even when the application clock wrote an install start before the run was created', async () => {
    const { changed, unchanged, run } = await fixture();
    await reinstall(changed.id);
    // The application clock lagged the database clock: the new install's start
    // reads as earlier than the run's creation.
    await setRunCreatedRelativeToInstallStart(run.id, changed.id, 5);

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('reinstalled'),
    });
  }, 30_000);

  runDb('a device not reinstalled since the run was created is served even when its install start reads as later', async () => {
    const adminDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [device] = await adminDb.insert(devices).values(deviceValues(org.id, site.id, 'reinstalled-earlier')).returning();
    await reinstall(device!.id);
    const [automation] = await adminDb.insert(automations).values({
      orgId: org.id,
      partnerId: null,
      name: `Clock ahead automation ${randomUUID()}`,
      trigger: { type: 'manual' },
      conditions: { type: 'devices', deviceIds: [device!.id] },
      actions: [{ type: 'execute_command', command: 'synthetic-clock-ahead' }],
      onFailure: 'stop',
    }).returning();
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation: automation!, triggeredBy: 'clock-ahead-test' }));
    // The application clock ran ahead of the database clock: the install that
    // began before the run reads as starting after it.
    await setRunCreatedRelativeToInstallStart(run.id, device!.id, -5);

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([device!.id])).toEqual([device!.id]);
  }, 30_000);

  runDb('a run with a target list but no recorded incarnations still refuses a device reinstalled after it was created', async () => {
    const { adminDb, changed, unchanged, run } = await fixture();
    await adminDb.execute(sql`UPDATE automation_runs SET target_device_incarnations = NULL WHERE id = ${run.id}::uuid`);
    await reinstall(changed.id);

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('reinstalled'),
    });
  }, 30_000);

  runDb('a run with no stored target list refuses a device reinstalled after it was created', async () => {
    const { adminDb, changed, unchanged, run } = await fixture();
    await adminDb.execute(sql`
      UPDATE automation_runs SET target_device_ids = NULL, target_device_incarnations = NULL
       WHERE id = ${run.id}::uuid`);
    await reinstall(changed.id);

    await withSystemDbAccessContext(() => executeAutomationRun(run.id));

    expect(await commandDevices([changed.id, unchanged.id])).toEqual([unchanged.id]);
    expect(await deviceResult(run.id, changed.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('reinstalled'),
    });
  }, 30_000);

  runDb('a device reinstalled between two actions of one pass gets no later action, and the reason says so', async () => {
    const adminDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [changed, unchanged] = await adminDb.insert(devices).values([
      deviceValues(org.id, site.id, 'mid-pass-reinstalled'),
      deviceValues(org.id, site.id, 'mid-pass-unchanged'),
    ]).returning();
    const firstStep = `synthetic-mid-pass-first-${randomUUID()}`;
    const secondStep = `synthetic-mid-pass-second-${randomUUID()}`;
    const [automation] = await adminDb.insert(automations).values({
      orgId: org.id,
      partnerId: null,
      name: `Mid-pass reinstall automation ${randomUUID()}`,
      trigger: { type: 'manual' },
      conditions: { type: 'devices', deviceIds: [changed!.id, unchanged!.id] },
      actions: [
        { type: 'execute_command', command: firstStep },
        { type: 'execute_command', command: secondStep },
      ],
      onFailure: 'continue',
    }).returning();
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation: automation!, triggeredBy: 'mid-pass-test' }));

    let reinstalled = false;
    afterDelivery.hook = async (deviceId, content) => {
      if (deviceId !== changed!.id || content !== firstStep) return;
      await runOutsideDbContext(() => reinstall(changed!.id));
      reinstalled = true;
    };
    try {
      await withSystemDbAccessContext(() => executeAutomationRun(run.id));
    } finally {
      afterDelivery.hook = null;
    }

    expect(reinstalled).toBe(true);
    const changedCommands = await commandContents(changed!.id);
    expect(changedCommands.some((payload) => payload.includes(firstStep))).toBe(true);
    expect(changedCommands.some((payload) => payload.includes(secondStep))).toBe(false);
    const unchangedCommands = await commandContents(unchanged!.id);
    expect(unchangedCommands.some((payload) => payload.includes(secondStep))).toBe(true);
    const [secondAction] = await adminDb
      .select({ status: automationActionResults.status, message: automationActionResults.message })
      .from(automationActionResults)
      .where(and(
        eq(automationActionResults.runId, run.id),
        eq(automationActionResults.deviceId, changed!.id),
        eq(automationActionResults.actionIndex, 1),
      ));
    expect(secondAction).toMatchObject({ status: 'failed', message: expect.stringContaining('device_reinstalled') });
  }, 30_000);
});

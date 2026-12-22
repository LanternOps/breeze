/**
 * An automation run executes against the database, not against its queue job.
 *
 * The execute-run job names a run and carries a device list. The executor
 * re-reads the automation's enabled / retired state and refuses a disabled or
 * retired one, and dispatches only to the devices recorded on the run row when
 * it was created. Extra devices named only by the job are ignored. A run row
 * from before the recorded list existed (target_device_ids NULL) is bounded by
 * the automation's currently configured targets. All rows are synthetic.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { automationRuns, automations, deviceCommands, devices } from '../../db/schema';
import { createAutomationRunRecord, executeAutomationRun } from '../../services/automationRuntime';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function fixture() {
  const adminDb = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const mk = (name: string) => ({
    orgId: org.id,
    siteId: site.id,
    agentId: `${name}-${randomUUID()}`,
    hostname: name,
    osType: 'linux' as const,
    osVersion: 'test',
    architecture: 'amd64',
    agentVersion: 'test',
    status: 'online' as const,
  });
  const [targeted, other] = await adminDb.insert(devices).values([mk('recorded-target'), mk('not-targeted')]).returning();
  const [automation] = await adminDb.insert(automations).values({
    orgId: org.id,
    partnerId: null,
    name: `Recorded target automation ${randomUUID()}`,
    trigger: { type: 'manual' },
    conditions: { type: 'devices', deviceIds: [targeted!.id] },
    actions: [{ type: 'execute_command', command: 'synthetic-recorded-target' }],
    onFailure: 'stop',
  }).returning();
  return { adminDb, targeted: targeted!, other: other!, automation: automation! };
}

async function commandsFor(deviceIds: string[]) {
  return getTestDb()
    .select({ deviceId: deviceCommands.deviceId })
    .from(deviceCommands)
    .where(inArray(deviceCommands.deviceId, deviceIds));
}

describe('automation runs execute against the run row and the live automation', () => {
  runDb('dispatches only to the devices recorded on the run, not extra devices the job names', async () => {
    const { targeted, other, automation } = await fixture();
    const { run, targetDeviceIds } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation, triggeredBy: 'recorded-target-test' }));
    expect(targetDeviceIds).toEqual([targeted.id]);

    await withSystemDbAccessContext(() => executeAutomationRun(run.id, [targeted.id, other.id]));

    expect(await commandsFor([targeted.id, other.id])).toEqual([{ deviceId: targeted.id }]);
  });

  runDb('a run row without a recorded list is bounded by the configured targets', async () => {
    const { adminDb, targeted, other, automation } = await fixture();
    const [run] = await adminDb.insert(automationRuns).values({
      automationId: automation.id,
      triggeredBy: 'legacy-run-test',
      status: 'running',
      devicesTargeted: 1,
    }).returning();

    await withSystemDbAccessContext(() => executeAutomationRun(run!.id, [targeted.id, other.id]));

    expect(await commandsFor([targeted.id, other.id])).toEqual([{ deviceId: targeted.id }]);
  });

  runDb('refuses to dispatch when the automation was disabled after the run was created', async () => {
    const { adminDb, targeted, automation } = await fixture();
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation, triggeredBy: 'disabled-test' }));
    await adminDb.update(automations).set({ enabled: false }).where(eq(automations.id, automation.id));

    const outcome = await withSystemDbAccessContext(() => executeAutomationRun(run.id, [targeted.id]));

    expect(outcome.status).toBe('failed');
    expect(await commandsFor([targeted.id])).toEqual([]);
    const [row] = await adminDb.select({ status: automationRuns.status }).from(automationRuns).where(eq(automationRuns.id, run.id));
    expect(row!.status).toBe('failed');
  });

  runDb('refuses to dispatch for a retired automation', async () => {
    const { adminDb, targeted, automation } = await fixture();
    const { run } = await withSystemDbAccessContext(() =>
      createAutomationRunRecord({ automation, triggeredBy: 'retired-test' }));
    await adminDb.update(automations)
      .set({ retiredAt: new Date(), retiredReason: 'operator_retired' })
      .where(eq(automations.id, automation.id));

    const outcome = await withSystemDbAccessContext(() => executeAutomationRun(run.id, [targeted.id]));

    expect(outcome.status).toBe('failed');
    expect(await commandsFor([targeted.id])).toEqual([]);
  });
});

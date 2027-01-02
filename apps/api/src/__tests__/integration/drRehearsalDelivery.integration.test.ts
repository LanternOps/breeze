// The rule "a rehearsal runs only steps that have a rehearsal form" is checked at
// start, at dispatch and at delivery. This is the check at delivery, on both
// legs: a restore command of a rehearsal is refused and its run fails with the
// reason; the same command of a failover or a failback is delivered. Real claim,
// real run; nothing reaches an agent.
import './setup';

import { randomUUID } from 'node:crypto';
import { DR_REHEARSAL_STEP_TYPES, DR_STEP_TYPES } from '@breeze/shared/constants';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { bareMetalRecoveries, deviceCommands, devices, drExecutions, drPlanGroups, drPlans } from '../../db/schema';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { reconcileDrExecution } from '../../services/drExecutionService';
import { createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';

const dbCases = it.runIf(!!process.env.DATABASE_URL);
const WITHOUT_FORM = DR_STEP_TYPES.filter((type) => !(DR_REHEARSAL_STEP_TYPES as readonly string[]).includes(type));
const MINUTE = 60_000;
const LEGS = ['heartbeat', 'push'] as const;

describe('a DR restore command at the claim, on real PostgreSQL', () => {
  let world: { partnerId: string; orgId: string; deviceId: string };

  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const sfx = randomUUID().slice(0, 8);
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `dr-claim-${sfx}`, hostname: `dr-claim-${sfx}`, osType: 'windows',
      osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online',
    }).returning({ id: devices.id });
    world = { partnerId: partner.id, orgId: org.id, deviceId: device!.id };
  });

  /** A running execution whose one command waits for its device. */
  async function seedRun(executionType: string, commandType: string, queuedAs = executionType) {
    const testDb = getTestDb();
    const { orgId, deviceId } = world;
    const [plan] = await testDb.insert(drPlans).values({ orgId, name: `DR ${randomUUID()}`, status: 'active' })
      .returning({ id: drPlans.id });
    const groups = await testDb.insert(drPlanGroups).values({
      planId: plan!.id, orgId, name: 'Restore tier', sequence: 0, devices: [deviceId],
      restoreConfig: { commandType, payload: {} },
    }).returning();
    const executionId = randomUUID();
    const commandId = randomUUID();
    await testDb.insert(deviceCommands).values({
      id: commandId, deviceId, type: commandType, status: 'pending', targetRole: 'agent', submittedOrgId: orgId,
      deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      payload: { drExecutionId: executionId, drGroupId: groups[0]!.id, executionType: queuedAs },
    });
    await testDb.insert(drExecutions).values({
      id: executionId, planId: plan!.id, orgId, executionType, status: 'running', startedAt: new Date(),
      results: {
        definition: { version: 1, planId: plan!.id, orgId, groups },
        queuedCommands: [{ groupId: groups[0]!.id, groupName: 'Restore tier', deviceId, commandId, commandType, status: 'pending' }],
      },
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: new Date(),
    });
    return { executionId, commandId };
  }

  /** What the device gets, claimed the way that leg claims. */
  async function claim(leg: typeof LEGS[number], commandId: string): Promise<string[]> {
    if (leg === 'push') {
      const outcome = await withSystemDbAccessContext(() => claimPendingCommandForDelivery(commandId));
      return outcome.status === 'claimed' ? [outcome.id] : [];
    }
    const { orgId, partnerId, deviceId } = world;
    const agentId = await deviceAgentId(deviceId);
    const claimed = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: partnerId },
      () => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 }),
    );
    return claimed.map((command) => command.id);
  }
  const commandRow = async (id: string) =>
    (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;

  dbCases.each(LEGS.flatMap((leg) => WITHOUT_FORM.map((type) => [leg, type] as const)))(
    '%s: %s of a rehearsal is refused and its run fails with the reason', async (leg, type) => {
      const { executionId, commandId } = await seedRun('rehearsal', type);

      expect(await claim(leg, commandId)).toEqual([]);
      expect(await commandRow(commandId)).toMatchObject({
        status: 'cancelled', executedAt: null, result: { reason: 'rehearsal_not_supported', cancelledBy: 'claim_eligibility' },
      });

      const outcome = await withSystemDbAccessContext(() => reconcileDrExecution(executionId));
      expect(outcome).toMatchObject({ nextDelayMs: null, deliveries: [] });
      expect(outcome.execution).toMatchObject({
        status: 'failed',
        results: {
          haltReason: 'Group Restore tier failed',
          groupResults: [{
            status: 'failed',
            devices: [{ id: world.deviceId, commandId, status: 'failed', error: 'This step type has no rehearsal form' }],
          }],
        },
      });
    },
  );

  dbCases.each(LEGS.flatMap((leg) => ['failover', 'failback'].flatMap((run) => WITHOUT_FORM.map((type) => [leg, run, type] as const))))(
    '%s: a %s still gets its %s', async (leg, run, type) => {
      const { commandId } = await seedRun(run, type);
      expect(await claim(leg, commandId)).toEqual([commandId]);
      expect(await commandRow(commandId)).toMatchObject({ status: 'sent', result: null });
    },
  );

  dbCases.each(LEGS.flatMap((leg) => WITHOUT_FORM.map((type) => [leg, type] as const)))(
    '%s: %s of a run that was stopped is not delivered', async (leg, type) => {
      const { executionId, commandId } = await seedRun('failover', type);
      await getTestDb().update(drExecutions).set({ status: 'aborted', completedAt: new Date() }).where(eq(drExecutions.id, executionId));

      expect(await claim(leg, commandId)).toEqual([]);
      expect(await commandRow(commandId)).toMatchObject({
        status: 'cancelled', executedAt: null, result: { reason: 'dr_run_stopped', cancelledBy: 'claim_eligibility' },
      });
    },
  );

  // The deadline on the row is one limit. This one holds for a row without it,
  // and for a row that a longer setting gave more time.
  dbCases.each(LEGS.flatMap((leg) => WITHOUT_FORM.flatMap((type) => ([null, 60] as const).map((deadline) => [leg, type, deadline] as const))))(
    '%s: %s is not delivered 15 minutes after it was written (deadline: %s)', async (leg, type, deadline) => {
      const { executionId, commandId } = await seedRun('failover', type);
      const written = (minutes: number) => getTestDb().update(deviceCommands).set({
        createdAt: new Date(Date.now() - minutes * MINUTE), deliverBy: deadline === null ? null : new Date(Date.now() + deadline * MINUTE),
      }).where(eq(deviceCommands.id, commandId));

      await written(16);
      expect(await claim(leg, commandId)).toEqual([]);
      expect(await commandRow(commandId)).toMatchObject({
        status: 'cancelled', executedAt: null,
        result: { reason: 'dr_command_too_late', cancelledBy: 'claim_eligibility', error: expect.stringContaining('within 15 minutes') },
      });
      const { execution } = await withSystemDbAccessContext(() => reconcileDrExecution(executionId));
      expect(execution).toMatchObject({ status: 'failed' });

      const young = await seedRun('failover', type);
      await getTestDb().update(deviceCommands).set({ createdAt: new Date(Date.now() - 14 * MINUTE), deliverBy: null }).where(eq(deviceCommands.id, young.commandId));
      expect(await claim(leg, young.commandId)).toEqual([young.commandId]);
    },
  );

  dbCases.each(LEGS.flatMap((leg) => ([true, false] as const).map((ofRun) => [leg, ofRun] as const)))(
    '%s: a rebuild that waited 16 minutes, of a run: %s', async (leg, ofRun) => {
      const { executionId, commandId } = await seedRun('failover', 'bare_metal_rebuild');
      const [recovery] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId: world.orgId, deviceId: world.deviceId, identity: 'new', executingDeviceId: world.deviceId, drExecutionId: ofRun ? executionId : null,
        codeHash: randomUUID(), nonceHash: randomUUID(), codeExpiresAt: new Date(Date.now() + 60 * MINUTE),
      }).returning({ id: bareMetalRecoveries.id });
      await getTestDb().update(deviceCommands).set({
        payload: { recoveryId: recovery!.id }, createdAt: new Date(Date.now() - 16 * MINUTE), deliverBy: null,
      }).where(eq(deviceCommands.id, commandId));
      expect(await claim(leg, commandId)).toEqual(ofRun ? [] : [commandId]);
      expect(await commandRow(commandId)).toMatchObject(ofRun ? { status: 'cancelled', result: { reason: 'dr_command_too_late' } } : { status: 'sent' });
    },
  );

  // A rebuild names its recovery, and the recovery names the run.
  dbCases.each(LEGS.flatMap((leg) => (['running', 'aborted'] as const).map((status) => [leg, status] as const)))(
    '%s: the rebuild of a rehearsal that is %s', async (leg, status) => {
      const { executionId, commandId } = await seedRun('rehearsal', 'bare_metal_rebuild');
      const [recovery] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId: world.orgId, deviceId: world.deviceId, identity: 'new', executingDeviceId: world.deviceId, drExecutionId: executionId,
        codeHash: randomUUID(), nonceHash: randomUUID(), codeExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }).returning({ id: bareMetalRecoveries.id });
      await getTestDb().update(deviceCommands).set({ payload: { recoveryId: recovery!.id } }).where(eq(deviceCommands.id, commandId));
      await getTestDb().update(drExecutions).set({ status }).where(eq(drExecutions.id, executionId));

      const stopped = status === 'aborted';
      expect(await claim(leg, commandId)).toEqual(stopped ? [] : [commandId]);
      expect(await commandRow(commandId)).toMatchObject(stopped
        ? { status: 'cancelled', executedAt: null, result: { reason: 'dr_run_stopped', cancelledBy: 'claim_eligibility' } }
        : { status: 'sent', result: null });
    },
  );

  // The row of the run decides, whatever the command's payload says.
  dbCases.each(LEGS.flatMap((leg) => ['failover', 'failback'].map((run) => [leg, run] as const)))(
    '%s: a %s is delivered when its payload says rehearsal', async (leg, run) => {
      const { commandId } = await seedRun(run, 'hyperv_restore', 'rehearsal');
      expect(await claim(leg, commandId)).toEqual([commandId]);
      expect(await commandRow(commandId)).toMatchObject({ status: 'sent', result: null });
    },
  );

  dbCases.each(LEGS)('%s: a rehearsal is refused when its payload says failover', async (leg) => {
    const { executionId, commandId } = await seedRun('rehearsal', 'hyperv_restore', 'failover');
    expect(await claim(leg, commandId)).toEqual([]);
    expect(await commandRow(commandId)).toMatchObject({ status: 'cancelled', executedAt: null, result: { reason: 'rehearsal_not_supported' } });
    const { execution } = await withSystemDbAccessContext(() => reconcileDrExecution(executionId));
    expect(execution).toMatchObject({ status: 'failed' });
  });
});

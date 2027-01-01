/**
 * An approved CIS change whose queue job is gone: the hourly tick queues it
 * again as long as the approval is good (7 days). Whether it may still be sent,
 * and how a change that was sent ends, is decided in one place each
 * (jobs/cisJobs.ts, services/cisRemediationSettle.ts); this suite shows that the
 * new job adds neither a second command nor a second end.
 */
import './setup';
import { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cisBaselineResults, cisBaselines, cisRemediationActions, deviceCommands, devices } from '../../db/schema';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { __testOnly as cis, shutdownCisJobs } from '../../jobs/cisJobs';
import { runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { aiTools } from '../../services/aiTools';
import { repairCisRemediations } from '../../services/cisRemediationSettle';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { closeRedis, getBullMQConnection } from '../../services/redis';
import { createDevice, createOrganization, createSite, createUser, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { jobState } from './helpers/failedJob';
import { getTestDb } from './setup';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
/** In minutes. */
const DAY = 24 * 60;
const hourlyTick = () => cis.processCisJob({ data: { type: 'schedule-scans' } } as never);

let env: TestEnvironment;
let deviceId: string;
let baselineId: string;

const commands = (type: string) => getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, type)));

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'execute' }] });
  deviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
  await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
  const [baseline] = await getTestDb().insert(cisBaselines)
    .values({ orgId: env.organization.id, name: 'baseline', osType: 'windows', benchmarkVersion: '1', level: 'l1' }).returning({ id: cisBaselines.id });
  baselineId = baseline!.id;
});

afterAll(async () => {
  await shutdownCisJobs();
  await closeRedis();
});

describe('an approved CIS change', () => {
  async function approved(approvedAt: Date, values: Partial<typeof cisRemediationActions.$inferInsert> = {}) {
    const [row] = await getTestDb().insert(cisRemediationActions).values({
      orgId: env.organization.id, deviceId, baselineId, checkId: '1.1.1', action: 'apply',
      status: 'queued', approvalStatus: 'approved', approvedBy: env.user.id, approvedAt,
      requestedBy: (await createUser({ partnerId: env.partner.id, orgId: env.organization.id })).id, ...values,
    }).returning({ id: cisRemediationActions.id });
    return row!.id;
  }
  /** The job has run and is no longer kept. */
  const endJob = async (id: string) => {
    const queue = new Queue('cis-hardening', { connection: getBullMQConnection() });
    await (await queue.getJob(`cis-remediation-${id}`))?.remove();
    await queue.close();
  };
  const rowOf = async (id: string) =>
    (await getTestDb().select().from(cisRemediationActions).where(eq(cisRemediationActions.id, id)))[0]!;

  it('is queued by the hourly tick and sent once', async () => {
    const id = await approved(minutesAgo(30));
    await cis.requeueApprovedRemediations();
    expect(await jobState('cis-hardening', `cis-remediation-${id}`)).toBe('waiting');
    await Promise.all([cis.processRemediationAction({ type: 'remediate-action', actionId: id }),
      cis.processRemediationAction({ type: 'remediate-action', actionId: id })]);
    await cis.requeueApprovedRemediations();
    expect(await commands('apply_cis_remediation')).toHaveLength(1);
    expect((await rowOf(id)).status).toBe('in_progress');
  });

  it('is left to its own job in the first minutes', async () => {
    const id = await approved(minutesAgo(1));
    await cis.requeueApprovedRemediations();
    expect(await jobState('cis-hardening', `cis-remediation-${id}`)).toBeNull();
  });

  it('is sent as long as its approval is good, and never later than seven days after it', async () => {
    const id = await approved(minutesAgo(6 * DAY));
    await cis.requeueApprovedRemediations();
    await cis.processRemediationAction({ type: 'remediate-action', actionId: id });
    const [command] = await commands('apply_cis_remediation');
    expect((command!.deliverBy!.getTime() - Date.now()) / 3_600_000).toBeCloseTo(24, 1);
    expect(await rowOf(id)).toMatchObject({ status: 'in_progress', commandId: command!.id });
  });

  it('is not sent more than seven days after its approval: it needs a new one', async () => {
    const id = await approved(minutesAgo(7 * DAY + 1));
    await hourlyTick();
    await cis.processRemediationAction({ type: 'remediate-action', actionId: id });
    expect(await rowOf(id)).toMatchObject({
      status: 'pending_approval', approvalStatus: 'pending', approvedBy: null,
      details: { returnedForReapprovalReason: 'approval_expired' },
    });
    expect(await commands('apply_cis_remediation')).toEqual([]);
    await endJob(id);
    await hourlyTick();
    expect(await jobState('cis-hardening', `cis-remediation-${id}`)).toBeNull();
  });

  it('that is a rollback is refused by its new job, and not queued again', async () => {
    const id = await approved(minutesAgo(30), { action: 'rollback' });
    await hourlyTick();
    await cis.processRemediationAction({ type: 'remediate-action', actionId: id });
    expect(await rowOf(id)).toMatchObject({ status: 'failed', details: { errorCode: 'CIS_ROLLBACK_NOT_AVAILABLE' } });
    expect(await commands('apply_cis_remediation')).toEqual([]);
    await endJob(id);
    await hourlyTick();
    expect(await jobState('cis-hardening', `cis-remediation-${id}`)).toBeNull();
  });

  /** Sent for a device that is offline. */
  async function sentToOffline() {
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, deviceId));
    const id = await approved(minutesAgo(1));
    await cis.processRemediationAction({ type: 'remediate-action', actionId: id });
    const [command] = await commands('apply_cis_remediation');
    return { id, command: command! };
  }
  const claim = async () => {
    const [device] = await getTestDb().select({ agentId: devices.agentId }).from(devices).where(eq(devices.id, deviceId));
    return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId: device!.agentId!, installIncarnation: 1 }));
  };
  /** The real move of the device route. */
  async function moveDevice(): Promise<string> {
    const target = await createOrganization({ partnerId: env.partner.id });
    const site = await createSite({ orgId: target.id });
    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId, sourceOrgId: env.organization.id, targetOrgId: target.id, targetSiteId: site.id,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: env.user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    return target.id;
  }
  const ended = (commandId: string, values: Partial<typeof deviceCommands.$inferInsert>) =>
    getTestDb().update(deviceCommands).set(values).where(eq(deviceCommands.id, commandId));
  /** Whatever looks at approved changes, all at once and one after the other. */
  async function everyPass(id: string) {
    await Promise.all([runStaleCommandReaperCycle(), hourlyTick(), withSystemDbAccessContext(() => repairCisRemediations())]);
    await runStaleCommandReaperCycle();
    await cis.processRemediationAction({ type: 'remediate-action', actionId: id });
  }

  describe('whose device moves to another organization', () => {
    it('is cancelled by the move when it was approved and not sent yet: its job then sends nothing', async () => {
      const id = await approved(minutesAgo(30));
      const target = await moveDevice();
      const moved = await rowOf(id);
      expect(moved).toMatchObject({ status: 'cancelled', orgId: target, details: { cancelledReason: 'device_org_changed_before_dispatch' } });
      await everyPass(id);
      expect(await rowOf(id)).toEqual(moved);
      expect(await commands('apply_cis_remediation')).toEqual([]);
    });

    it('is cancelled with the command that waited, and stays so', async () => {
      const { id, command } = await sentToOffline();
      const target = await moveDevice();
      const moved = await rowOf(id);
      expect(moved).toMatchObject({
        status: 'cancelled', orgId: target, commandId: command.id,
        details: { commandStatus: 'cancelled', error: 'The device moved to another organization before the change was sent.' },
      });
      expect(await claim()).toEqual([]);
      await everyPass(id);
      expect(await rowOf(id)).toEqual(moved);
      expect(await commands('apply_cis_remediation')).toHaveLength(1);
    });
  });

  it.each([
    ['never reached the device', { createdAt: minutesAgo(8 * DAY), deliverBy: minutesAgo(1) }, 'failed', 'The device did not check in in time. Nothing was changed.'],
    ['was never answered', { status: 'sent', createdAt: minutesAgo(DAY), executedAt: minutesAgo(DAY) }, 'failed', 'The device did not report a result. The change may have been applied; run a scan to check.'],
  ] as const)('whose command %s is closed once, and nothing is sent again', async (_what, values, status, error) => {
    const { id, command } = await sentToOffline();
    await ended(command.id, values);
    await everyPass(id);
    const closed = await rowOf(id);
    expect(closed).toMatchObject({ status, commandId: command.id, details: { error } });
    await everyPass(id);
    expect(await rowOf(id)).toEqual(closed);
    expect(await commands('apply_cis_remediation')).toHaveLength(1);
    expect(await jobState('cis-hardening', `cis-remediation-${id}`)).toBeNull();
  });
});

describe('a CIS change the assistant makes', () => {
  it('is queued once its call has committed, and not at all when it did not', async () => {
    const [baseline] = await getTestDb().insert(cisBaselines)
      .values({ orgId: env.organization.id, name: 'b', osType: 'windows', benchmarkVersion: '1', level: 'l1' } as typeof cisBaselines.$inferInsert)
      .returning();
    const [device] = await getTestDb().update(devices).set({ osType: 'windows' }).where(eq(devices.id, deviceId)).returning();
    const [result] = await getTestDb().insert(cisBaselineResults).values({
      orgId: env.organization.id, deviceId, baselineId: baseline!.id, checkedAt: new Date(), totalChecks: 1, passedChecks: 0, failedChecks: 1, score: 0,
      findings: [{ checkId: '1.1.1', status: 'fail', title: 't', severity: 'high' }],
    } as typeof cisBaselineResults.$inferInsert).returning();
    const auth = {
      user: { id: env.user.id }, scope: 'organization', orgId: env.organization.id, partnerId: env.partner.id, accessibleOrgIds: [env.organization.id],
      canAccessOrg: (id: string) => id === env.organization.id, orgCondition: () => undefined,
    };
    const context = { scope: 'organization' as const, orgId: env.organization.id, accessibleOrgIds: [env.organization.id], accessiblePartnerIds: [], userId: env.user.id };
    const call = async () => JSON.parse(await aiTools.get('apply_cis_remediation')!.handler(
      { deviceId: device!.id, baselineResultId: result!.id, checkIds: ['1.1.1'] }, auth as never)) as { actionIds: string[] };

    let actionIds: string[] = [];
    await withDbAccessContext(context, async () => {
      ({ actionIds } = await call());
      expect(actionIds).toHaveLength(1);
      expect(await jobState('cis-hardening', `cis-remediation-${actionIds[0]}`)).toBeNull();
    });
    await vi.waitFor(async () => expect(await jobState('cis-hardening', `cis-remediation-${actionIds[0]}`)).toBe('waiting'));

    let rolledBack: string[] = [];
    await expect(withDbAccessContext(context, async () => {
      ({ actionIds: rolledBack } = await call());
      throw new Error('the call failed after all');
    })).rejects.toThrow('the call failed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await jobState('cis-hardening', `cis-remediation-${rolledBack[0]}`)).toBeNull();
  });
});

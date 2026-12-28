/**
 * #12956 W03b (plan D11, D7, B8, B19, B25; wave map C8) — what a person is
 * told when an attempt Wisp's policy authorised ends, on a live database.
 *
 * - The final outcome notification of a policy-decided Wisp restart comes from
 *   its durable terminal event (`intent_completed`, `intent_failed`,
 *   `intent_cancelled`), whichever writer ended it: the release, or the
 *   stale-executing reaper. Exactly one, in D11's words. While the attempt is
 *   in progress at most one bell says so, in D11's in-progress sentence and
 *   under its own key, so it never stands in for the final one.
 * - The device is named only while it still belongs to the attempt's
 *   organization, and only to a recipient who can currently see the device's
 *   site; otherwise the notification says "the device".
 * - An authorisation whose release lease passed before it was claimed is
 *   withdrawn (`wisp_withdrawn:lease_expired`) by the expiry sweep, never
 *   expired generically, and a release job delivered afterwards sends nothing.
 *
 * Outbox rows are delivered here the way the publisher delivers them: each
 * event of the intent, through the real `processIntentReleaseJob`. Times are
 * the database's; stored times are moved with triggers suppressed for that one
 * statement (`withTriggersOff`).
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispUnattendedOutcome.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, deviceCommands } from '../../db/schema';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { reapStaleExecutingWispIntents, runIntentExpiryReaperPass } from '../../jobs/intentExpiryReaper';
import { __setWispDeliveryTestHooks } from '../../services/wisp/unattendedDelivery';
import { assignUserToOrganization, createOrganization, createRole, createSite, createUser } from './db-utils';
import {
  armActing,
  asPerson,
  asSystem,
  authorize,
  claim,
  installFakeAgent,
  proposeAndDecide,
  runSql,
  seedApprover,
  seedBaseWorld,
  seedIntent,
  seedRun,
  seedWorld,
  withTriggersOff,
  type UnattendedWorld,
} from './wispUnattendedFixtures';

const DEVICE_NAME = 'Front-Desk-PC';

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDeliveryTestHooks({});
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

/** The run's admitted recipients include the grantor (a partner member reaching every org). */
async function notifyGrantor(w: Pick<UnattendedWorld, 'grantorId'>, runId: string): Promise<void> {
  await notifyUsers(runId, [w.grantorId]);
}

async function notifyUsers(runId: string, userIds: string[]): Promise<void> {
  await withTriggersOff([sql`
    UPDATE ai_agent_runs
       SET policy_snapshot = jsonb_set(policy_snapshot, '{effective,recipients,userIds}', to_jsonb(ARRAY[${sql.join(userIds.map((id) => sql`${id}::text`), sql`, `)}]::text[]))
     WHERE id = ${runId}`]);
}

/** An active member of the organization whose membership lists exactly `siteIds`. */
async function memberLimitedTo(w: Pick<UnattendedWorld, 'partnerId' | 'orgId'>, siteIds: string[]): Promise<string> {
  const user = await createUser({ partnerId: w.partnerId, orgId: w.orgId });
  const role = await createRole({ scope: 'organization', orgId: w.orgId });
  await assignUserToOrganization(user.id, w.orgId, role.id);
  await getTestDb().execute(sql`
    UPDATE organization_users SET site_ids = ARRAY[${sql.join(siteIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[] WHERE user_id = ${user.id} AND org_id = ${w.orgId}`);
  return user.id;
}

async function nameDevice(deviceId: string, name: string): Promise<void> {
  await withTriggersOff([sql`UPDATE devices SET display_name = ${name}, hostname = ${name.toLowerCase()} WHERE id = ${deviceId}`]);
}

/** Every outbox event of the intent, through the real consumer, in the order written. */
async function deliverOutbox(intentId: string): Promise<string[]> {
  const events = await q<{ event_type: string }>(sql`
    SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId} ORDER BY created_at, id`);
  for (const { event_type: eventType } of events) {
    await processIntentReleaseJob({ intentId, eventType: eventType as never });
  }
  return events.map((e) => e.event_type);
}

interface Bell { title: string; message: string; dedupe_key: string; user_id: string }

/** The outcome bells of the intent (the card's own request notifications are another surface). */
async function bellsFor(intentId: string): Promise<Bell[]> {
  return q<Bell>(sql`
    SELECT title, message, dedupe_key, user_id FROM user_notifications
     WHERE metadata->>'intentId' = ${intentId}
       AND dedupe_key LIKE 'agent-intent-outcome:%'
     ORDER BY created_at, id`);
}

/** A policy-authorised attempt on the world's device under a run that notifies the grantor; claimed, its command bound. */
async function claimedAttempt(w: UnattendedWorld): Promise<{ intentId: string; commandId: string }> {
  const runId = await seedRun(w);
  await notifyGrantor(w, runId);
  const intentId = await seedIntent({ ...w, runId }, w.serviceName);
  await authorize(intentId);
  const commandId = await claim(intentId);
  return { intentId, commandId };
}

/** The bound command holding `result`, and the attempt aged past the stale-executing cutoff. */
async function staleWith(
  w: UnattendedWorld,
  attempt: { intentId: string; commandId: string },
  command: { status: string; result: Record<string, unknown> | null },
): Promise<void> {
  await asSystem(() =>
    db.insert(deviceCommands).values({
      id: attempt.commandId, deviceId: w.deviceId, type: 'restart_service', payload: { name: w.serviceName },
      status: command.status, result: command.result,
    } as never),
  );
  await withTriggersOff([sql`
    UPDATE action_intents SET execution_started_at = clock_timestamp() - interval '30 minutes' WHERE id = ${attempt.intentId}`]);
}

async function statusOf(intentId: string) {
  const [row] = await getTestDb()
    .select({ status: actionIntents.status, dispatch: actionIntents.wispDispatch, errorCode: actionIntents.errorCode })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId));
  return row!;
}

async function reportedOf(intentId: string): Promise<string | null> {
  const [row] = await q<{ wisp_reported: string | null }>(sql`SELECT wisp_reported FROM action_intents WHERE id = ${intentId}`);
  return row!.wisp_reported;
}

describe('D11: one final notification, from the terminal event', () => {
  it('a duplicate release job while the attempt is in progress says so once, in D11\'s words; the completion is still its own notification', async () => {
    const w = await seedWorld();
    armActing(w.orgId);
    await nameDevice(w.deviceId, DEVICE_NAME);
    const attempt = await claimedAttempt(w);

    // Duplicate `intent_approved` deliveries, while the first job holds the attempt.
    await processIntentReleaseJob({ intentId: attempt.intentId, eventType: 'intent_approved' });
    await processIntentReleaseJob({ intentId: attempt.intentId, eventType: 'intent_approved' });
    const progress = await bellsFor(attempt.intentId);
    expect(progress.map((b) => b.title)).toEqual(['Wisp is handling a restart']);
    expect(progress[0]!.message).toContain('Handled by Wisp under your policy, in progress.');
    expect(progress[0]!.dedupe_key).toBe(`agent-intent-outcome:${attempt.intentId}:wisp_in_progress`);

    // The device answers; the stale reaper ends the attempt from that answer (the first job died).
    await staleWith(w, attempt, { status: 'completed', result: { status: 'completed', exitCode: 0, stdout: 'restarted' } });
    await reapStaleExecutingWispIntents();
    expect(await statusOf(attempt.intentId)).toEqual({ status: 'completed', dispatch: 'dispatched', errorCode: null });
    expect(await deliverOutbox(attempt.intentId)).toContain('intent_completed');
    await processIntentReleaseJob({ intentId: attempt.intentId, eventType: 'intent_approved' });

    const bells = await bellsFor(attempt.intentId);
    expect(bells.map((b) => b.title)).toEqual(['Wisp is handling a restart', 'Wisp restarted a service']);
    expect(bells[1]!.message).toContain(`Wisp restarted ${w.serviceName} on ${DEVICE_NAME}. Checking that it stays running.`);
    expect(bells[1]!.dedupe_key).toBe(`agent-intent-outcome:${attempt.intentId}:granted`);
    expect(bells.every((b) => b.user_id === w.grantorId)).toBe(true);
    expect(bells.map((b) => b.message).join('\n')).not.toContain('is restarting');
  });

  for (const c of [
    {
      name: 'completed',
      command: { status: 'completed', result: { status: 'completed', exitCode: 0, stdout: 'restarted' } },
      ended: { status: 'completed', dispatch: 'dispatched' },
      title: 'Wisp restarted a service',
      sentence: (s: string) => `Wisp restarted ${s} on ${DEVICE_NAME}. Checking that it stays running.`,
    },
    {
      name: 'failed',
      command: { status: 'failed', result: { status: 'failed', exitCode: 1, stderr: 'Access is denied.' } },
      ended: { status: 'failed', dispatch: 'dispatched' },
      title: 'Wisp restart failed',
      sentence: (s: string) => `Wisp's restart of ${s} on ${DEVICE_NAME} failed.`,
    },
    {
      name: 'could not confirm',
      command: { status: 'sent', result: null },
      ended: { status: 'failed', dispatch: 'indeterminate' },
      title: 'Wisp could not confirm a restart',
      sentence: () => 'Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it.',
    },
  ] as const) {
    it(`reaper-settled (${c.name}): exactly one final notification, in D11's words`, async () => {
      const w = await seedWorld();
      await nameDevice(w.deviceId, DEVICE_NAME);
      const attempt = await claimedAttempt(w);
      await staleWith(w, attempt, { status: c.command.status, result: c.command.result as Record<string, unknown> | null });

      await reapStaleExecutingWispIntents();
      expect(await statusOf(attempt.intentId)).toMatchObject(c.ended);
      // D12: the reaper reports the outcome itself, without the reconciler.
      expect(await reportedOf(attempt.intentId)).toBe('final');
      await deliverOutbox(attempt.intentId);
      await deliverOutbox(attempt.intentId);

      const bells = await bellsFor(attempt.intentId);
      expect(bells.map((b) => b.title)).toEqual([c.title]);
      expect(bells[0]!.message).toContain(c.sentence(w.serviceName));
    });
  }
});

describe('C8: the device is named only inside the attempt\'s organization', () => {
  it('the device moved to another organization and was renamed there before the notification: the notification says "the device"', async () => {
    const w = await seedWorld();
    await nameDevice(w.deviceId, DEVICE_NAME);
    const attempt = await claimedAttempt(w);
    await staleWith(w, attempt, { status: 'completed', result: { status: 'completed', exitCode: 0, stdout: 'restarted' } });
    await reapStaleExecutingWispIntents();
    expect(await statusOf(attempt.intentId)).toMatchObject({ status: 'completed' });

    // Moved to org B, which names it.
    const orgB = await createOrganization({ partnerId: w.partnerId });
    const siteB = await createSite({ orgId: orgB.id });
    await withTriggersOff([sql`
      UPDATE devices SET org_id = ${orgB.id}, site_id = ${siteB!.id}, display_name = 'Org-B-Payroll-Server', hostname = 'org-b-payroll'
       WHERE id = ${w.deviceId}`]);

    await deliverOutbox(attempt.intentId);
    const bells = await bellsFor(attempt.intentId);
    expect(bells).toHaveLength(1);
    expect(bells[0]!.message).not.toContain('Org-B-Payroll-Server');
    expect(bells[0]!.message).not.toContain('org-b-payroll');
    expect(bells[0]!.message).toContain(`Wisp restarted ${w.serviceName} on the device.`);
  });
});

describe('the device is named only to a recipient who can see its site', () => {
  it('a member limited to another site gets "the device"; a member of the device\'s site and a partner member get its name', async () => {
    const w = await seedWorld();
    await nameDevice(w.deviceId, DEVICE_NAME);
    const otherSite = await createSite({ orgId: w.orgId });
    const elsewhere = await memberLimitedTo(w, [otherSite!.id]);
    const here = await memberLimitedTo(w, [w.siteId]);

    const runId = await seedRun(w);
    await notifyUsers(runId, [w.grantorId, elsewhere, here]);
    const intentId = await seedIntent({ ...w, runId }, w.serviceName);
    await authorize(intentId);
    const commandId = await claim(intentId);
    await staleWith(w, { intentId, commandId }, { status: 'completed', result: { status: 'completed', exitCode: 0, stdout: 'restarted' } });
    await reapStaleExecutingWispIntents();
    await deliverOutbox(intentId);

    const byUser = new Map((await bellsFor(intentId)).map((b) => [b.user_id, b.message]));
    expect([...byUser.keys()].sort()).toEqual([w.grantorId, elsewhere, here].sort());
    expect(byUser.get(elsewhere)).toContain(`Wisp restarted ${w.serviceName} on the device.`);
    expect(byUser.get(elsewhere)).not.toContain(DEVICE_NAME);
    expect(byUser.get(here)).toContain(`on ${DEVICE_NAME}.`);
    expect(byUser.get(w.grantorId)).toContain(`on ${DEVICE_NAME}.`);
  });
});

describe('B8/B19: an authorisation whose lease passed unclaimed is withdrawn, not expired', () => {
  it('the expiry sweep runs first: cancelled with lease_expired; the delayed release job then sends nothing', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    await seedApprover(w);
    await notifyGrantor(w, w.runId);
    await nameDevice(w.deviceId, DEVICE_NAME);
    const { frames } = await installFakeAgent(w);
    const intentId = await proposeAndDecide(w);
    expect(await statusOf(intentId)).toMatchObject({ status: 'approved' });

    await withTriggersOff([sql`UPDATE action_intents SET release_by = clock_timestamp() - interval '1 second' WHERE id = ${intentId}`]);
    await runIntentExpiryReaperPass();

    expect(await statusOf(intentId)).toEqual({ status: 'cancelled', dispatch: null, errorCode: 'wisp_withdrawn:lease_expired' });
    expect(await reportedOf(intentId)).toBe('final');
    const events = await q<{ event_type: string }>(sql`SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId}`);
    expect(events.map((e) => e.event_type)).toContain('intent_cancelled');
    expect(events.map((e) => e.event_type)).not.toContain('intent_expired');

    // The release job, delayed past the sweep.
    await processIntentReleaseJob({ intentId, eventType: 'intent_approved' });
    expect(frames).toEqual([]);
    expect(await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, w.deviceId))).toEqual([]);

    await processIntentReleaseJob({ intentId, eventType: 'intent_cancelled' });
    const bells = await bellsFor(intentId);
    expect(bells.map((b) => b.message)).toEqual([
      expect.stringContaining(`Wisp did not restart ${w.serviceName} on ${DEVICE_NAME}: it could not be sent in time.`),
    ]);
  }, 30_000);

  it('the generic sweep still expires an overdue authorisation that is not a policy-decided Wisp attempt', async () => {
    const w = await seedWorld();
    // A person approved this Wisp card; it was never released.
    expect(await asPerson(w, () => runSql(sql`
      UPDATE action_intents SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                                decided_by_user_id = ${w.userId}, decided_at = now(),
                                release_by = clock_timestamp() + interval '120 seconds'
       WHERE id = ${w.intentId}`))).toBe(1);
    await withTriggersOff([sql`UPDATE action_intents SET release_by = clock_timestamp() - interval '1 second' WHERE id = ${w.intentId}`]);
    await runIntentExpiryReaperPass();
    expect((await statusOf(w.intentId)).status).toBe('expired');
  });
});

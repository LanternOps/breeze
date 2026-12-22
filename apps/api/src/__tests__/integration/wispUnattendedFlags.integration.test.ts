/**
 * #12956 W03b Task 6 (B29; plan D4, D5, D6) — switching unattended acting off
 * and on again does not let anything that was in flight act.
 *
 * For each switch (the grant lowered to Ask; the AI emergency stop), with
 * acting armed:
 *  - a card whose creation event is still to be delivered,
 *  - an attempt the decision authorised (`approved`, not yet claimed),
 *  - an attempt claimed with its command `sent` whose delivery never ran
 *    (the process stopped after the claim committed),
 * then the switch goes off, both windows (the 120 s decision window and the
 * 120 s release lease) and the 15 s send deadline are waited out by moving
 * the stored times back (the aging approach of
 * `wispCardFirst.integration.test.ts`; times are the database's), and the
 * switch is turned back on. Re-armed, every event is delivered again through
 * the REAL consumer: nothing acts. No new authorisation, no new command, no
 * frame written, and the claimed command is not handed to a heartbeat.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispUnattendedFlags.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, deviceCommands } from '../../db/schema';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { dispatchClaimedCommandOnce } from '../../services/agentCommandRelay';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { __setWispDeliveryTestHooks, deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import {
  armActing,
  asSystem,
  installFakeAgent,
  proposeAndDecide,
  seedApprover,
  seedBaseWorld,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

beforeEach(async () => {
  await setKill(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDeliveryTestHooks({});
});

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function commandsFor(deviceId: string) {
  return getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
}

/** Moves every stored time of the attempt back by `seconds` (database clock): both windows and the deadline pass. */
async function age(intentId: string, seconds: number): Promise<void> {
  await withTriggersOff([sql`
    UPDATE action_intents
       SET created_at = created_at - make_interval(secs => ${seconds}::double precision),
           decided_at = decided_at - make_interval(secs => ${seconds}::double precision),
           release_by = release_by - make_interval(secs => ${seconds}::double precision),
           execution_started_at = execution_started_at - make_interval(secs => ${seconds}::double precision)
     WHERE id = ${intentId}`]);
}

type Switch = {
  name: string;
  off: (w: UnattendedBaseWorld) => Promise<void>;
  on: (w: UnattendedBaseWorld) => Promise<void>;
};

const SWITCHES: Switch[] = [
  {
    name: 'the grant lowered to Ask',
    // System scope, as the fixtures set it (the grant's guard admits only the grantor or the system).
    off: async (w) => { await asSystem(() => db.execute(sql`UPDATE wisp_grants SET assessment_autonomy = 'ask' WHERE id = ${w.grantId}`)); },
    on: async (w) => { await asSystem(() => db.execute(sql`UPDATE wisp_grants SET assessment_autonomy = 'act_within_policy' WHERE id = ${w.grantId}`)); },
  },
  {
    name: 'the AI emergency stop',
    off: async () => { await getTestDb().execute(sql`UPDATE ai_kill_state SET killed = true, epoch = epoch + 1 WHERE id = 'global'`); },
    on: async () => { await getTestDb().execute(sql`UPDATE ai_kill_state SET killed = false, epoch = epoch + 1 WHERE id = 'global'`); },
  },
];

describe.each(SWITCHES)('B29: switched off ($name), windows and deadline waited out, re-armed: nothing in flight acts', (sw) => {
  it('a pending creation event, an authorised attempt and a claimed command: none acts', async () => {
    // One world (org, device, run) per attempt, so no attempt's own history refuses another's.
    const [wc, wa, wx] = [await seedBaseWorld(), await seedBaseWorld(), await seedBaseWorld()];
    armActing(wc.orgId);
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', [wc.orgId, wa.orgId, wx.orgId].join(','));
    for (const world of [wc, wa, wx]) await seedApprover(world);
    const agents = [await installFakeAgent(wc), await installFakeAgent(wa), await installFakeAgent(wx)];

    // A card whose creation event has not been delivered yet.
    const card = await proposeAndDecide(wc, { decide: false });
    // An authorised attempt, not yet claimed.
    const authorised = await proposeAndDecide(wa);
    expect((await readIntent(authorised)).status).toBe('approved');
    // An attempt claimed, its command `sent`, the process stopped before the send.
    const claimed = await proposeAndDecide(wx);
    expect((await readIntent(claimed)).status).toBe('approved');
    __setWispDeliveryTestHooks({ afterCommit: () => { throw new Error('stopped after the claim'); } });
    await expect(deliverWispUnattended(claimed)).rejects.toThrow('stopped after the claim');
    __setWispDeliveryTestHooks({});
    const [sentCommand] = await commandsFor(wx.deviceId);
    expect(sentCommand!.status).toBe('sent');
    expect((await readIntent(claimed)).status).toBe('executing');

    // Off; both windows and the deadline pass; on again.
    for (const world of [wc, wa, wx]) await sw.off(world);
    for (const id of [card, authorised, claimed]) await age(id, 600);
    for (const world of [wc, wa, wx]) await sw.on(world);

    // Re-armed: every event delivered again.
    await processIntentReleaseJob({ intentId: card, eventType: 'intent_created' });
    await processIntentReleaseJob({ intentId: authorised, eventType: 'intent_created' });
    await processIntentReleaseJob({ intentId: authorised, eventType: 'intent_approved' });
    await processIntentReleaseJob({ intentId: claimed, eventType: 'intent_approved' });

    // The card was not authorised.
    const cardRow = await readIntent(card);
    expect(cardRow.status).toBe('pending_approval');
    expect(cardRow.decidedVia).toBeNull();
    // The authorised attempt was withdrawn, nothing sent for it.
    const authorisedRow = await readIntent(authorised);
    expect(authorisedRow.status).toBe('cancelled');
    expect(authorisedRow.errorCode).toMatch(/^wisp_withdrawn:/);
    expect(authorisedRow.wispCommandId).toBeNull();
    // The claimed attempt is untouched by the redelivery; its command was never written.
    expect((await readIntent(claimed)).status).toBe('executing');
    expect(await commandsFor(wc.deviceId)).toEqual([]);
    expect(await commandsFor(wa.deviceId)).toEqual([]);
    const commands = await commandsFor(wx.deviceId);
    expect(commands.map((c) => ({ id: c.id, status: c.status }))).toEqual([{ id: sentCommand!.id, status: 'sent' }]);
    for (const agent of agents) expect(agent.frames).toEqual([]);

    // The claimed command's send, had it been attempted now, is past its deadline: refused before any write.
    const [deadline] = (await getTestDb().execute(sql`
      SELECT floor(extract(epoch FROM execution_started_at + interval '15 seconds') * 1000)::bigint::text AS ms
        FROM action_intents WHERE id = ${claimed}`)) as unknown as Array<{ ms: string }>;
    await expect(dispatchClaimedCommandOnce(
      { agentId: agents[2]!.agentId, instanceId: INSTANCE_ID, connectionToken: 'stale', deadlineAt: Number(deadline!.ms) },
      { id: sentCommand!.id, type: 'restart_service', payload: { name: wx.serviceName, timeoutSeconds: 30 } },
    )).resolves.toEqual({ kind: 'not_sent', reason: 'deadline_passed' });
  }, 30_000);
});

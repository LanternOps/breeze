/**
 * #12956 W03b Task 6 (B28; plan D5, D13) — a mixed fleet: what the delivery
 * branch must keep true while older and newer processes run side by side.
 *
 *  - An `intent_approved` event in the shape every publisher has written
 *    (`{ intentId, eventType }`, also with a field this build does not read)
 *    is routed and delivered the same.
 *  - The generic decision (`attemptPolicyDecision`) and the generic release
 *    (`releaseApprovedIntent`) gain no Wisp exemption: given a Wisp row the
 *    unattended decision authorised, the decision does nothing and the
 *    release refuses it before anything is sent.
 *  - A setting changed in a running process is seen at the next call.
 *
 * Not re-tested here: an older relay consumer receiving a `relay-send-once`
 * job refuses it without sending. That is fixed by the recorded baseline of
 * today's command delivery (commit bc7781021a,
 * `services/commandDeliveryBaseline.test.ts`), which this task leaves
 * unchanged.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispUnattendedCompat.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, deviceCommands } from '../../db/schema';
import { attemptPolicyDecision } from '../../services/actionIntents/policyDecide';
import { processIntentReleaseJob, releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { __setWispDeliveryTestHooks } from '../../services/wisp/unattendedDelivery';
import {
  armActing,
  asSystem,
  installFakeAgent,
  proposeAndDecide,
  seedApprover,
  seedBaseWorld,
  setKill,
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

async function armedWorld() {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  await seedApprover(w);
  return w;
}

describe('B28: event shapes', () => {
  it.each([
    ['{ intentId, eventType }', (intentId: string) => ({ intentId, eventType: 'intent_approved' })],
    ['with a field this build does not read', (intentId: string) => ({ intentId, eventType: 'intent_approved', orgId: 'ignored', v: 2 })],
  ])('an intent_approved event %s routes the authorised Wisp row to the unattended delivery', async (_label, shape) => {
    const w = await armedWorld();
    const { frames } = await installFakeAgent(w);
    const intentId = await proposeAndDecide(w);
    __setWispDeliveryTestHooks({ resultWaitMs: 300 });
    await processIntentReleaseJob(shape(intentId) as { intentId: string; eventType: string });
    expect(frames).toHaveLength(1);
    const row = await readIntent(intentId);
    expect(row.wispCommandId).not.toBeNull();
  }, 30_000);
});

describe('B28: the generic paths gain no Wisp exemption', () => {
  it('the generic decision does nothing to an authorised Wisp row', async () => {
    const w = await armedWorld();
    const intentId = await proposeAndDecide(w);
    const before = await readIntent(intentId);
    await attemptPolicyDecision(intentId);
    const after = await readIntent(intentId);
    expect(after).toEqual(before);
  });

  it('the generic release refuses an authorised Wisp row: nothing is sent', async () => {
    const w = await armedWorld();
    const { frames } = await installFakeAgent(w);
    const intentId = await proposeAndDecide(w);
    await releaseApprovedIntent(intentId);
    const row = await readIntent(intentId);
    expect(row.status).not.toBe('completed');
    expect(row.status).not.toBe('approved');
    expect(row.wispCommandId).toBeNull();
    expect(await commandsFor(w.deviceId)).toEqual([]);
    expect(frames).toEqual([]);
  });
});

describe('B28: settings are read at call time', () => {
  it('acting switched off between the decision and the delivery → withdrawn availability:off; switched on again → the next one is sent', async () => {
    const w = await armedWorld();
    const { frames } = await installFakeAgent(w);
    const first = await proposeAndDecide(w);
    vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'false');
    await processIntentReleaseJob({ intentId: first, eventType: 'intent_approved' });
    const withdrawn = await readIntent(first);
    expect({ status: withdrawn.status, errorCode: withdrawn.errorCode }).toEqual({
      status: 'cancelled', errorCode: 'wisp_withdrawn:availability:off',
    });
    expect(frames).toEqual([]);

    vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'true');
    const w2 = await armedWorld();
    const second = await installFakeAgent(w2);
    const next = await proposeAndDecide(w2);
    __setWispDeliveryTestHooks({ resultWaitMs: 300 });
    await processIntentReleaseJob({ intentId: next, eventType: 'intent_approved' });
    expect(second.frames).toHaveLength(1);
  }, 30_000);
});

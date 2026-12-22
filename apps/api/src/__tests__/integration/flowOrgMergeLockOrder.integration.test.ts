/**
 * #12444: a flow write takes its row and then the partner-export locks (the
 * flows export triggers). Org merge holds the export locks for its whole walk,
 * so it takes the losing org's flow rows before them.
 */
import './setup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { automations, flowAutomationConversions, flows, scripts } from '../../db/schema';
import { automationSourceDigest } from '../../services/flows/conversion/convertAutomation';
import { createConversion } from '../../services/flows/conversion/service';
import { executeOrgMerge } from '../../services/orgMerge';
import { createOrganization, createPartner, createUser } from './db-utils';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';
import { seedEnabledFlow } from './helpers/flowSeed';
import { waitForLockWaiter } from './helpers/lockWaiters';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
beforeAll(() => { process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterAll(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

describe('org merge and flow writers (real Postgres, #12444)', () => {
  runDb('a merge and a concurrent status change of a losing flow never deadlock', async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const actor = await createUser({ partnerId: partner.id, email: `merge-lock-${randomUUID()}@example.com` });
    const { flowId } = await seedEnabledFlow({
      partnerId: partner.id, orgId: loser.id, delegatorUserId: actor.id, pins: [],
      definition: { version: 1, name: 'Merged flow', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes: 1 } }] },
    });

    // The runner's pause: the row first, then (through the trigger) the export locks.
    let rowHeld!: () => void;
    const held = new Promise<void>((resolve) => { rowHeld = resolve; });
    const pause = withSystemDbAccessContext(async () => {
      await db.select({ id: flows.id }).from(flows).where(eq(flows.id, flowId)).for('update');
      rowHeld();
      await waitForLockWaiter('the merge');
      await db.update(flows).set({ status: 'paused', pausedReason: 'drift' }).where(eq(flows.id, flowId));
    });
    await held;
    const merge = executeOrgMerge({
      loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id,
      performedBy: actor.id, performedByEmail: actor.email,
    });
    const [paused, merged] = await Promise.allSettled([pause, merge]);
    expect(paused, String((paused as PromiseRejectedResult).reason?.cause ?? (paused as PromiseRejectedResult).reason)).toMatchObject({ status: 'fulfilled' });
    expect(merged.status, String((merged as PromiseRejectedResult).reason?.cause ?? (merged as PromiseRejectedResult).reason)).toBe('fulfilled');
    const [flow] = await withSystemDbAccessContext(() => db.select().from(flows).where(eq(flows.id, flowId)));
    expect(flow!.orgId).toBe(survivor.id);
  }, 90_000);

  // A conversion locks its Job, then writes the draft, whose export trigger
  // takes the export locks. The merge moves the losing org's Jobs too.
  runDb('a merge and a conversion that holds a losing Job never deadlock', async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const actor = await createUser({ partnerId: partner.id, email: `merge-job-${randomUUID()}@example.com` });
    const member = await createUser({ partnerId: partner.id, orgId: loser.id, email: `merge-conv-${randomUUID()}@example.com`, withMembership: true });
    const [script] = await withSystemDbAccessContext(() => db.insert(scripts).values({
      orgId: loser.id, partnerId: partner.id, name: 'merge-conv', language: 'bash', content: 'echo ok', osTypes: ['linux'], runAs: 'system', timeoutSeconds: 60,
    }).returning({ id: scripts.id }));
    const [job] = await withSystemDbAccessContext(() => db.insert(automations).values({
      orgId: loser.id, name: 'Converted meanwhile', trigger: { type: 'manual' }, conditions: [], onFailure: 'stop',
      actions: [{ type: 'run_script', scriptId: script!.id, whenOffline: 'queue' }],
    } as typeof automations.$inferInsert).returning());

    let jobHeld!: () => void;
    const held = new Promise<void>((resolve) => { jobHeld = resolve; });
    const convert = withDbAccessContext(orgContext(loser.id, partner.id, member.id), async () => {
      // createConversion's own first lock, taken early so the merge meets it.
      await db.select({ id: automations.id }).from(automations).where(eq(automations.id, job!.id)).for('no key update');
      jobHeld();
      await waitForLockWaiter('the merge');
      return createConversion(interactiveOrgAuth(loser.id, partner.id, member), job!.id, { expectedSourceDigest: automationSourceDigest(job!) });
    });
    await held;
    const merge = executeOrgMerge({
      loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id,
      performedBy: actor.id, performedByEmail: actor.email,
    });
    const [converted, merged] = await Promise.allSettled([convert, merge]);
    const reason = (r: PromiseSettledResult<unknown>) => String((r as PromiseRejectedResult).reason?.cause ?? (r as PromiseRejectedResult).reason);
    expect(converted.status, reason(converted)).toBe('fulfilled');
    expect(merged.status, reason(merged)).toBe('fulfilled');
    expect((converted as PromiseFulfilledResult<unknown>).value).toMatchObject({ ok: true });
    // The conversion committed first, so the merge moved the Job, the draft and the ledger row.
    const [ledger] = await withSystemDbAccessContext(() =>
      db.select().from(flowAutomationConversions).where(eq(flowAutomationConversions.automationId, job!.id)));
    expect(ledger!.orgId).toBe(survivor.id);
    const [flow] = await withSystemDbAccessContext(() => db.select().from(flows).where(eq(flows.id, ledger!.flowId)));
    expect(flow!.orgId).toBe(survivor.id);
  }, 90_000);
});

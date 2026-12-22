/**
 * #12956 W03b Task 9 (B26; plan D12, D15; spec §4.7) — the report and audit of
 * an unattended Wisp restart, on a live database.
 *
 * Every attempt is created by the REAL `createActionIntent` and decided by the
 * REAL `intent_created` consumer (`proposeAndDecide`, the unattended
 * decision). Later states are the ones session A's code leaves: the binding
 * statement (`claim`) and the terminal transition with its disposition
 * (`endAttempt`), both system-scope writes the lifecycle guard accepts, and
 * one restart delivered end to end through the real `intent_approved`
 * consumer with a fake agent socket (`installFakeAgent`), answered through the
 * real agent WebSocket handler.
 *
 * What must hold: each phase is claimed (`wisp_reported`) in ONE transaction
 * with its audit row (deterministic id) and, for the final phase, the one
 * after-action post; a stop between them leaves neither; two reporters write
 * one of each; a replay writes nothing; a grant that no longer reaches the org
 * (or is paused or revoked) gets the audit only, with the reason; an attempt
 * nobody reported is reported by the fix-watch `recover` tick; a
 * person-approved attempt is never reported.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispActionReports.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, wispGrantRevisions, wispGrants } from '../../db/schema';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { recoverStrandedFixWatches } from '../../jobs/fixWatchWorker';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { getOrCreateThread } from '../../services/wisp/threads';
import { wispUnattendedAuditId } from '../../services/wisp/unattendedAudit';
import {
  __setWispActionReportTestHooks,
  reconcileWispActionReports,
  reportWispUnattendedAttempt,
  wispReportAuditId,
} from '../../services/wisp/actionReports';
import { __setWispDeliveryTestHooks } from '../../services/wisp/unattendedDelivery';
import { runWithAuditRequestTracking } from '../../services/auditRequestTracking';
import { createOrganization } from './db-utils';
import {
  GRANTOR_PERMISSIONS,
  armActing,
  asSystem,
  claim,
  endAttempt,
  installFakeAgent,
  proposeAndDecide,
  runSql,
  seedApprover,
  seedBaseWorld,
  setKill,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

type World = UnattendedBaseWorld & { threadId: string; approver: { roleId: string; email: string } };

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

beforeEach(async () => {
  await setKill(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispActionReportTestHooks({});
  __setWispDeliveryTestHooks({});
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

async function world(): Promise<World> {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  const approver = await seedApprover(w);
  const thread = await getOrCreateThread(w.grantId);
  return { ...w, threadId: thread.id, approver };
}

/** A real proposal, decided by the real decision: an authorised attempt. */
async function authorized(w: World): Promise<string> {
  const intentId = await proposeAndDecide(w);
  const row = await readIntent(intentId);
  expect({ status: row.status, via: row.decidedVia, reason: row.wispUnattendedReason }).toEqual({
    status: 'approved', via: 'policy', reason: 'authorized',
  });
  return intentId;
}

/** An authorised attempt claimed and ended as the release's terminal tail ends it. */
async function ended(w: World, dispatch: 'dispatched' | 'indeterminate' | 'not_dispatched', to: 'completed' | 'failed'): Promise<string> {
  const intentId = await authorized(w);
  await claim(intentId);
  await endAttempt(intentId, dispatch, to);
  return intentId;
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

type PostRow = {
  id: string; thread_id: string; partner_id: string; grant_id: string; org_id: string | null; kind: string;
  title: string; body: string | null; link: string | null; sections: Array<{ heading: string; lines: string[] }> | null;
  concern_id: string | null; notification_id: string | null; dedupe_key: string;
};
const posts = (intentId: string) => q<PostRow>(sql`
  SELECT id, thread_id, partner_id, grant_id, org_id, kind, title, body, link, sections, concern_id, notification_id, dedupe_key
    FROM wisp_thread_posts WHERE kind = 'action_report' AND dedupe_key LIKE ${`%${intentId}%`}`);

type AuditRow = {
  id: string; org_id: string; action: string; resource_type: string; resource_id: string; actor_type: string;
  actor_id: string; initiated_by: string | null; result: string; details: Record<string, unknown>;
};
const reportAudits = (intentId: string) => q<AuditRow>(sql`
  SELECT id, org_id, action, resource_type, resource_id, actor_type::text, actor_id, initiated_by::text, result::text, details
    FROM audit_logs WHERE resource_id = ${intentId} AND action LIKE 'action_intent.wisp_%' ORDER BY action`);

/** Every person-facing string a post carries. */
function postText(p: PostRow): string[] {
  return [p.title, p.body ?? '', ...(p.sections ?? []).flatMap((s) => [s.heading, ...s.lines])];
}

function expectWordsOnly(texts: string[]): void {
  for (const text of texts) {
    expect(text, text).not.toMatch(UUID_RE);
    for (const code of ['manage_services', 'wisp_withdrawn:', 'wisp_not_delivered', 'person:', 'sample:']) {
      expect(text, text).not.toContain(code);
    }
  }
}

/** A person decides their own request through the real approvals route. */
async function personDecides(w: World, intentId: string, decision: 'approve' | 'deny'): Promise<{ status: number; body: unknown }> {
  const [request] = await q<{ id: string }>(sql`
    SELECT id FROM approval_requests WHERE intent_id = ${intentId} AND user_id = ${w.approverId}`);
  expect(request, 'the approver has a request for the card').toBeDefined();
  const payload: Omit<TokenPayload, 'type'> = {
    sub: w.approverId, email: w.approver.email, roleId: w.approver.roleId, orgId: w.orgId,
    partnerId: w.partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  const res = await app.request(`/approvals/${request!.id}/${decision}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await createAccessToken(payload)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(decision === 'deny' ? { reason: 'not now' } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('B26: each phase is claimed with its audit row and, at the end, one post', () => {
  it('attempt phase (executing, command bound): audit only, no post; then the final phase posts once', async () => {
    const w = await world();
    const intentId = await authorized(w);
    // Authorised but not yet claimed: nothing is owed.
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'nothing_owed' });
    await claim(intentId);

    const attempt = await reportWispUnattendedAttempt(intentId);
    expect(attempt).toMatchObject({ outcome: 'reported', phase: 'attempt', postId: null });
    expect((await readIntent(intentId)).wispReported).toBe('attempt');
    expect(await posts(intentId)).toEqual([]);
    const [attemptAudit, ...moreAttempt] = await reportAudits(intentId);
    expect(moreAttempt).toEqual([]);
    expect(attemptAudit!.id).toBe(wispUnattendedAuditId(intentId, 'attempt', 'sent'));
    expect(attemptAudit!.id).toBe(wispReportAuditId(intentId, 'attempt'));

    await endAttempt(intentId, 'dispatched', 'completed');
    const final = await reportWispUnattendedAttempt(intentId);
    expect(final).toMatchObject({ outcome: 'reported', phase: 'final', suppressed: null });
    expect((await readIntent(intentId)).wispReported).toBe('final');
    const [post, ...morePosts] = await posts(intentId);
    expect(morePosts).toEqual([]);
    expect(post!.title).toBe('Wisp restarted a service');
    expect(post!.body).toBe(`Wisp restarted ${w.serviceName} on ${await deviceName(w)}. Checking that it stays running.`);
    expect(await reportAudits(intentId)).toHaveLength(2);
  });

  it('a terminal attempt nobody reported goes straight to the final phase (NULL → final)', async () => {
    const w = await world();
    const intentId = await ended(w, 'indeterminate', 'failed');
    const result = await reportWispUnattendedAttempt(intentId);
    expect(result).toMatchObject({ outcome: 'reported', phase: 'final' });
    const [post] = await posts(intentId);
    expect(post!.body).toBe(
      'Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it.',
    );
    expect(post!.title).toBe('Wisp could not confirm a restart');
    const audits = await reportAudits(intentId);
    expect(audits.map((a) => a.id)).toEqual([wispUnattendedAuditId(intentId, 'final', 'reported')]);
  });

  it('the post and the audit carry §4.7 provenance; the post in words only, the audit with the ids; never a person as approver', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    const result = await reportWispUnattendedAttempt(intentId);
    expect(result.outcome).toBe('reported');
    const intent = await readIntent(intentId);

    const [post] = await posts(intentId);
    expect(post).toMatchObject({
      thread_id: w.threadId, partner_id: w.partnerId, grant_id: w.grantId, org_id: w.orgId,
      kind: 'action_report', notification_id: null, dedupe_key: `wisp.action_report:${intentId}:final`,
    });
    expect(post!.link).toBe(`/ai/wisp/thread/${w.threadId}`);
    const lines = (post!.sections ?? []).flatMap((s) => s.lines);
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringContaining('Triage'),
      expect.stringContaining('Act within policy'),
      expect.stringContaining(w.serviceName),
      expect.stringMatching(/initiated by your policy, not by a person/i),
    ]));
    expectWordsOnly(postText(post!));

    const [audit] = await reportAudits(intentId);
    expect(audit).toMatchObject({
      id: wispUnattendedAuditId(intentId, 'final', 'reported'),
      org_id: w.orgId,
      action: 'action_intent.wisp_outcome',
      resource_type: 'action_intent',
      resource_id: intentId,
      actor_type: 'ai_agent',
      initiated_by: 'policy',
      result: 'success',
    });
    expect(audit!.details).toMatchObject({
      phase: 'final',
      decidedVia: 'policy',
      initiatedBy: 'policy',
      outcome: 'completed',
      agentId: w.agentId,
      grantorUserId: w.grantorId,
      grantId: w.grantId,
      grantRevisionId: w.revisionId,
      runId: w.runId,
      level: 'act_within_policy',
      qualification: { kind: 'wisp_promotion', promotionId: intent.wispDecisionPromotionId },
      subject: { deviceId: w.deviceId, serviceName: w.serviceName },
      promotionId: intent.wispDecisionPromotionId,
      reservationId: intent.policyReservationId,
      policySnapshotDigest: intent.policySnapshotDigest,
      commandId: intent.wispCommandId,
      posted: true,
      suppressed: null,
    });
    expect(intent.policySnapshotDigest).toBeTruthy();
    expect(intent.policyReservationId).toBeTruthy();
    // Never a person's approval.
    expect(intent.decidedByUserId).toBeNull();
    expect(audit!.details).not.toHaveProperty('approverUserId');
    expect(audit!.details).not.toHaveProperty('decidedByUserId');
    expect(audit!.actor_id).not.toBe(w.grantorId);
  });

  it('end to end through the real delivery: the device completes, the report says Wisp restarted it', async () => {
    const w = await world();
    const { frames } = await installFakeAgent(w);
    const intentId = await authorized(w);
    const done = processIntentReleaseJob({ intentId, eventType: 'intent_approved' });
    const frame = await waitFor(() => frames[0], 'the restart frame');
    // While the restart is in flight, the delivery has already reported the
    // attempt phase (D12): a further call owes nothing.
    expect((await readIntent(intentId)).wispReported).toBe('attempt');
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'nothing_owed' });
    await agentResult(w, (JSON.parse(frame) as { id: string }).id, { status: 'completed', exitCode: 0 });
    await done;
    // The outcome too, once the attempt ended.
    expect((await readIntent(intentId)).wispReported).toBe('final');
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'nothing_owed' });
    const [post] = await posts(intentId);
    expect(post!.body).toContain(`Wisp restarted ${w.serviceName}`);
  }, 30_000);
});

describe('B21: the post never says Wisp acted when nothing was sent', () => {
  it('an attempt not sent: no line of the post says the agent acted or restarted', async () => {
    const w = await world();
    const intentId = await ended(w, 'not_dispatched', 'failed');
    expect((await reportWispUnattendedAttempt(intentId)).outcome).toBe('reported');
    const [post] = await posts(intentId);
    expect(post, 'the final phase posts').toBeDefined();
    for (const line of postText(post!)) {
      expect(line, line).not.toMatch(/\bacted\b/i);
      expect(line, line).not.toMatch(/\brestarted\b/i);
    }
  });
});

describe('a tracked request is marked audited only for an audit row this call committed', () => {
  it('a fresh report marks the request audited', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    const marked = await runWithAuditRequestTracking(async () => {
      expect((await reportWispUnattendedAttempt(intentId)).outcome).toBe('reported');
    });
    expect(marked).toBe(true);
  });

  it('the audit id already taken (the insert conflicts, nothing inserted): the request is not marked', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await asSystem(() => db.execute(sql`
      INSERT INTO audit_logs (id, org_id, actor_type, actor_id, action, resource_type, resource_id, result)
      VALUES (${wispUnattendedAuditId(intentId, 'final', 'reported')}, ${w.orgId}, 'system', ${randomUUID()},
              'action_intent.wisp_outcome', 'action_intent', ${intentId}, 'success')`));
    const marked = await runWithAuditRequestTracking(async () => {
      await reportWispUnattendedAttempt(intentId);
    });
    expect(marked, 'no row of this call was committed, so the fallback audit must still run').toBe(false);
  });

  it('a report whose transaction rolls back does not mark the request', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    __setWispActionReportTestHooks({ afterAudit: () => { throw new Error('stopped after the audit insert'); } });
    const marked = await runWithAuditRequestTracking(async () => {
      await expect(reportWispUnattendedAttempt(intentId)).rejects.toThrow();
    });
    __setWispActionReportTestHooks({});
    expect(marked).toBe(false);
  });
});

describe('B26: all or nothing, once', () => {
  it('a stop between the post and the audit leaves neither (and no claim); a retry writes both', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'failed');
    __setWispActionReportTestHooks({ afterPost: () => { throw new Error('stopped after the post'); } });
    await expect(reportWispUnattendedAttempt(intentId)).rejects.toThrow('stopped after the post');
    expect(await posts(intentId)).toEqual([]);
    expect(await reportAudits(intentId)).toEqual([]);
    expect((await readIntent(intentId)).wispReported).toBeNull();

    __setWispActionReportTestHooks({});
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({ outcome: 'reported', phase: 'final' });
    expect(await posts(intentId)).toHaveLength(1);
    expect(await reportAudits(intentId)).toHaveLength(1);
  });

  it('two reporters at once: one post, one audit row, with the deterministic id', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    const results = await Promise.all([reportWispUnattendedAttempt(intentId), reportWispUnattendedAttempt(intentId)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['nothing_owed', 'reported']);
    expect(await posts(intentId)).toHaveLength(1);
    const audits = await reportAudits(intentId);
    expect(audits.map((a) => a.id)).toEqual([wispUnattendedAuditId(intentId, 'final', 'reported')]);
  });

  it('a replay writes nothing new', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({ outcome: 'reported' });
    expect((await readIntent(intentId)).wispReported).toBe('final');
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'nothing_owed' });
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'nothing_owed' });
    expect(await posts(intentId)).toHaveLength(1);
    expect(await reportAudits(intentId)).toHaveLength(1);
  });
});

describe('B26: the post only while the grant is active and reaches the org and site; otherwise the audit says why', () => {
  /** A new current revision of the world's grant whose ceiling no longer covers the world's org. */
  async function narrowGrantAwayFromOrg(w: World, o: { siteIds?: string[] } = {}): Promise<void> {
    const orgIds = o.siteIds ? [w.orgId] : [(await createOrganization({ partnerId: w.partnerId })).id];
    await asSystem(async () => {
      const [r] = await db.insert(wispGrantRevisions).values({
        grantId: w.grantId, partnerId: w.partnerId, revision: 2,
        ceilingSnapshot: {
          version: 1,
          permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
          orgIds,
          siteIds: o.siteIds ?? null,
          toolAllowlist: null,
          deniedTools: [],
          partnerWide: false,
          assessmentAutonomy: 'act_within_policy',
        } as never,
        factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
      }).returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, w.grantId));
    });
  }

  it('the grant no longer reaches the org: audit only, with the reason', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await narrowGrantAwayFromOrg(w);
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({
      outcome: 'reported', phase: 'final', postId: null, suppressed: 'org_out_of_reach',
    });
    expect(await posts(intentId)).toEqual([]);
    const [audit] = await reportAudits(intentId);
    expect(audit!.details).toMatchObject({ posted: false, suppressed: 'org_out_of_reach', outcome: 'completed' });
    expect((await readIntent(intentId)).wispReported).toBe('final');
  });

  it('a grant narrowed to sites (even the device\'s own) posts nothing: the thread cannot show org-level rows', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await narrowGrantAwayFromOrg(w, { siteIds: [w.siteId] });
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({
      outcome: 'reported', phase: 'final', postId: null, suppressed: 'org_out_of_reach',
    });
    expect(await posts(intentId)).toEqual([]);
  });

  it.each(['paused', 'revoked'] as const)('the grant is %s: audit only, with the reason', async (status) => {
    const w = await world();
    const intentId = await ended(w, 'not_dispatched', 'failed');
    await asSystem(() => runSql(status === 'paused'
      ? sql`UPDATE wisp_grants SET status = 'paused', paused_reason = 'user_paused' WHERE id = ${w.grantId}`
      : sql`UPDATE wisp_grants SET status = 'revoked', revoked_at = now(), paused_reason = NULL WHERE id = ${w.grantId}`));
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({
      outcome: 'reported', phase: 'final', postId: null, suppressed: 'grant_inactive',
    });
    expect(await posts(intentId)).toEqual([]);
    const [audit] = await reportAudits(intentId);
    expect(audit!.details).toMatchObject({ posted: false, suppressed: 'grant_inactive' });
  });
});

describe('B26: the reconciler on the fix-watch recover tick', () => {
  it('an attempt nobody reported (a crash before the first write) is reported by the recover tick; a second tick writes nothing', async () => {
    // One attempt per world: a second restart on the same device inside a day is refused (B17).
    const w = await world();
    const executing = await authorized(w);
    await claim(executing);
    const w2 = await world();
    const finished = await ended(w2, 'dispatched', 'failed');

    await recoverStrandedFixWatches();

    expect((await readIntent(executing)).wispReported).toBe('attempt');
    expect((await readIntent(finished)).wispReported).toBe('final');
    expect(await posts(executing)).toEqual([]);
    expect(await reportAudits(executing)).toHaveLength(1);
    const [post] = await posts(finished);
    expect(post!.body).toBe(`Wisp's restart of ${w2.serviceName} on ${await deviceName(w2)} failed.`);

    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0 });
    expect(await posts(finished)).toHaveLength(1);
    expect(await reportAudits(finished)).toHaveLength(1);
  });

  it('one failing report does not stop the rest of the batch', async () => {
    const first = await ended(await world(), 'dispatched', 'completed');
    const second = await ended(await world(), 'dispatched', 'completed');
    let thrown = 0;
    __setWispActionReportTestHooks({ afterPost: (id) => { if (id === first) { thrown += 1; throw new Error('one bad row'); } } });
    const pass = await reconcileWispActionReports();
    expect(thrown).toBe(1);
    expect(pass).toMatchObject({ failed: 1, reported: 1 });
    expect((await readIntent(first)).wispReported).toBeNull();
    expect((await readIntent(second)).wispReported).toBe('final');
  });
});

describe('D15: a person-approved attempt gets no report', () => {
  it('approved by a person: not applicable, and the reconciler never picks it', async () => {
    const w = await world();
    const intentId = await proposeAndDecide(w, { level: 'ask' });
    expect((await readIntent(intentId)).status).toBe('pending_approval');
    expect((await personDecides(w, intentId, 'approve')).status).toBe(200);
    const row = await readIntent(intentId);
    expect(row.decidedVia).not.toBe('policy');
    expect(await reportWispUnattendedAttempt(intentId)).toEqual({ outcome: 'not_applicable' });
    await reconcileWispActionReports();
    expect((await readIntent(intentId)).wispReported).toBeNull();
    expect(await posts(intentId)).toEqual([]);
    expect(await reportAudits(intentId)).toEqual([]);
  });
});

// --- helpers -----------------------------------------------------------------

async function deviceName(w: World): Promise<string> {
  const [d] = await q<{ display_name: string | null; hostname: string }>(sql`
    SELECT display_name, hostname FROM devices WHERE id = ${w.deviceId}`);
  return d!.display_name || d!.hostname;
}

async function waitFor<T>(probe: () => T | null | undefined | false, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The agent's result frame through the real agent WebSocket handler (the real result acceptance). */
async function agentResult(w: World, commandId: string, body: Record<string, unknown>): Promise<void> {
  const [row] = await q<{ agent_id: string }>(sql`SELECT agent_id FROM devices WHERE id = ${w.deviceId}`);
  const agentWsId = row!.agent_id;
  const { createAgentWsHandlers } = await import('../../routes/agentWs');
  const fakeWs = { readyState: 1, send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(agentWsId, {
    agentId: agentWsId, siteId: w.siteId, installIncarnation: 1, deviceId: w.deviceId, orgId: w.orgId, partnerId: w.partnerId,
  });
  await handlers.onOpen({}, fakeWs);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, fakeWs);
  await handlers.onClose({}, fakeWs);
}

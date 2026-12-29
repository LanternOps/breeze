/**
 * AI-run helpdesk loop W04 (#4176, sub-issue #12387): the ticket_work run's
 * notes on real Postgres.
 *
 *  - `addAiTicketNote` keys one AI note per (run, purpose) through
 *    `ticket_comments_one_ai_note_per_run_purpose_uq`; a retried write returns
 *    the existing row of the SAME purpose; a legacy NULL-purpose AI note counts
 *    as `triage`; `ticket_comments_ai_note_purpose_chk` refuses a purpose on a
 *    human comment.
 *  - `postTicketWorkFindingsNote` / `postTicketWorkResultNote` re-check
 *    admission, render, and wait for the run's last card.
 *  - A re-check (runId passed) skips the run counts, so a queued sibling run
 *    does not refuse it.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents, ticketComments, tickets } from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import { addAiTicketNote } from '../../services/ticketService';
import { postTicketWorkFindingsNote, postTicketWorkResultNote, postTicketWorkResultNoteForRun } from '../../services/aiAgents/ticketWorkNotes';
import { resolveTicketWorkAdmission } from '../../services/aiAgents/ticketWorkAdmission';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

beforeAll(() => {
  process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
});

const FINDINGS = {
  summary: 'Spooler service stopped twice today.',
  checked: ['service state'],
  findings: [{ claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' }],
};

async function scenario() {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const d1 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const d2 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const tech = (await createUser({ partnerId: partner.id, email: `twn-tech-${randomUUID()}@example.com`, status: 'active' }))!;
  const policy = (triggers: Record<string, unknown>) => ({
    enabled: true, mode: 'shadow', model: null, toolAllowlist: ['manage_tickets'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {}, triggers, recipients: { userIds: [], roleIds: [] },
    instructions: null, cooldownSeconds: 0, createdBy: tech.id,
  });
  // The org row only resolves on top of a partner baseline (as in ticketWorkAdmission's scenario).
  const [agent] = await withSystemDbAccessContext(async () => {
    const baseline = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'helpdesk', name: 'Helpdesk baseline', ...policy({}),
    } as never).returning({ id: aiAgents.id });
    await db.insert(aiAgents).values({
      partnerId: null, orgId: org.id, kind: 'helpdesk', name: 'Helpdesk org', ...policy({ ticketWorkRuns: true }),
    } as never);
    return baseline;
  });
  const [t] = await withSystemDbAccessContext(() => db.insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `TWN-${randomUUID().slice(0, 12)}`,
    subject: 'Work', source: 'manual', status: 'open', deviceId: d1,
    deviceLinkSource: 'technician', deviceLinkConfirmedBy: tech.id, deviceLinkConfirmedAt: new Date(),
  } as typeof tickets.$inferInsert).returning());
  return { partner, org, d1, d2, tech: tech.id, agentId: agent!.id, ticket: t! };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function seedRun(s: Scenario, values: Record<string, unknown> = {}) {
  const [run] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
    agentId: s.agentId, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twn-${randomUUID()}`,
    modeAtStart: 'shadow', policySnapshot: {}, profile: 'ticket_work',
    ticketId: s.ticket.id, deviceId: s.d1, status: 'completed',
    outcome: { ticketWorkFindings: FINDINGS }, ...values,
  } as never).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

async function seedIntent(s: Scenario, runId: string, status: string) {
  const [row] = await withSystemDbAccessContext(() => db.insert(actionIntents).values({
    orgId: s.org.id, partnerId: s.partner.id, requestingAgentRunId: runId,
    originPrincipalKind: 'ai_agent', originPrincipalId: s.agentId, source: 'ai_agent',
    actionName: 'manage_services', arguments: { deviceId: s.d1, action: 'restart' },
    argumentDigest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
    targetSummary: 'device', impactSummary: 'restart a service', riskTier: 3,
    idempotencyKey: randomUUID(), correlationId: randomUUID(), status,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  } as never).returning({ id: actionIntents.id }));
  return row!.id;
}

const setIntentStatus = (id: string, status: string) =>
  getTestDb().execute(sql`UPDATE action_intents SET status = ${status} WHERE id = ${id}`);

const note = (s: Scenario, runId: string, purpose: 'triage' | 'findings' | 'result', content = `note ${purpose}`) =>
  addAiTicketNote({ ticketId: s.ticket.id, runId, orgId: s.org.id, content, purpose, agentId: s.agentId });

const inSystem = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const inOrgTx = <T>(s: Scenario, fn: () => Promise<T>) =>
  withDbAccessContext(
    buildDbAccessContext({ scope: 'organization', orgId: s.org.id, accessibleOrgIds: [s.org.id], partnerId: null, userId: s.tech }),
    fn);

const rowsOfRun = (runId: string) => getTestDb().select().from(ticketComments).where(eq(ticketComments.agentRunId, runId));
const noteOf = async (runId: string, purpose: string) => {
  const rows = await rowsOfRun(runId);
  return rows.find((r) => r.aiNotePurpose === purpose);
};

describe('addAiTicketNote: one AI note per run per purpose', () => {
  runDb('a run holds a triage, a findings and a result note (as the app role in an org context)', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const results = await inOrgTx(s, async () => [
      await note(s, runId, 'triage'),
      await note(s, runId, 'findings'),
      await note(s, runId, 'result'),
    ]);
    expect(results.map((r) => r.created)).toEqual([true, true, true]);
    expect(new Set(results.map((r) => r.comment.id)).size).toBe(3);
    const rows = await rowsOfRun(runId);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.aiNotePurpose).sort()).toEqual(['findings', 'result', 'triage']);
  });

  runDb('a retried findings write returns the existing row', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const first = await inSystem(() => note(s, runId, 'findings'));
    const again = await inSystem(() => note(s, runId, 'findings', 'retry body'));
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ comment: { id: first.comment.id }, created: false });
    expect(await rowsOfRun(runId)).toHaveLength(1);
  });

  runDb('a retried findings write after a triage note returns the FINDINGS row, not the triage row', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const triage = await inSystem(() => note(s, runId, 'triage'));
    const findings = await inSystem(() => note(s, runId, 'findings'));
    const retry = await inSystem(() => note(s, runId, 'findings', 'retry body'));
    expect(retry.created).toBe(false);
    expect(retry.comment.id).toBe(findings.comment.id);
    expect(retry.comment.id).not.toBe(triage.comment.id);
    // And the other way round: a retried TRIAGE write must get the triage row back.
    // (Which of two rows an unfiltered recovery select returns follows index
    // order, so both directions are asserted: one of them is always wrong
    // without the purpose predicate.)
    const retryTriage = await inSystem(() => note(s, runId, 'triage', 'retry body'));
    expect(retryTriage.created).toBe(false);
    expect(retryTriage.comment.id).toBe(triage.comment.id);
    const result = await inSystem(() => note(s, runId, 'result'));
    const retryResult = await inSystem(() => note(s, runId, 'result', 'retry body'));
    expect(retryResult.comment.id).toBe(result.comment.id);
    expect(await rowsOfRun(runId)).toHaveLength(3);
  });

  runDb('a legacy AI note with no purpose still blocks a second triage note', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const [legacy] = await getTestDb().insert(ticketComments).values({
      ticketId: s.ticket.id, userId: null, portalUserId: null, authorName: 'AI Agent', authorType: 'ai_agent',
      commentType: 'internal', content: 'legacy', isPublic: false,
      originPrincipalKind: 'ai_agent', originPrincipalId: s.agentId, agentRunId: runId, aiNotePurpose: null,
    } as never).returning({ id: ticketComments.id });
    const again = await inSystem(() => note(s, runId, 'triage'));
    expect(again).toMatchObject({ comment: { id: legacy!.id }, created: false });
    expect(await rowsOfRun(runId)).toHaveLength(1);
  });

  runDb('a purpose on a human comment is refused by ticket_comments_ai_note_purpose_chk', async () => {
    const s = await scenario();
    let caught: unknown;
    try {
      await getTestDb().insert(ticketComments).values({
        ticketId: s.ticket.id, userId: s.tech, authorType: 'technician', commentType: 'internal',
        content: 'human', isPublic: false, originPrincipalKind: 'user', originPrincipalId: s.tech,
        aiNotePurpose: 'findings',
      } as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const cause = ((caught as { cause?: { code?: string; constraint_name?: string } }).cause
      ?? caught) as { code?: string; constraint_name?: string };
    expect(cause.code).toBe('23514');
    expect(cause.constraint_name).toBe('ticket_comments_ai_note_purpose_chk');
  });
});

describe('postTicketWorkFindingsNote', () => {
  runDb('renders the findings of an admitted ticket', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    expect(await postTicketWorkFindingsNote(runId)).toEqual({ posted: true });
    const row = await noteOf(runId, 'findings');
    expect(row?.content.startsWith('AI diagnosis of')).toBe(true);
    expect(row?.content).toContain('Spooler service stopped twice today.');
    expect(row?.content.endsWith('Nothing on the device was changed by this run.')).toBe(true);
    expect(row?.isPublic).toBe(false);
    expect(await postTicketWorkFindingsNote(runId)).toEqual({ posted: false, reason: 'already_posted' });
  });

  runDb('is replaced by the withheld note when the device link changed after admission', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    // An AI/unconfirmed relink to another device (what a later triage would write).
    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${s.d2}, device_link_source = 'ai',
      device_link_confirmed_by = NULL, device_link_confirmed_at = NULL WHERE id = ${s.ticket.id}`);
    expect(await postTicketWorkFindingsNote(runId)).toEqual({ posted: true });
    const row = await noteOf(runId, 'findings');
    expect(row?.content.startsWith('AI diagnosis results were withheld')).toBe(true);
    expect(row?.content).not.toContain('Spooler');
  });

  runDb('is replaced by the withheld note when a technician relinked to another device (device_changed)', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${s.d2} WHERE id = ${s.ticket.id}`);
    expect(await postTicketWorkFindingsNote(runId)).toEqual({ posted: true });
    expect((await noteOf(runId, 'findings'))?.content.startsWith('AI diagnosis results were withheld')).toBe(true);
  });
});

describe('postTicketWorkResultNote', () => {
  runDb('waits for the last card, then lists every card', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const first = await seedIntent(s, runId, 'completed');
    const second = await seedIntent(s, runId, 'pending_approval');
    expect(await postTicketWorkResultNote(first)).toEqual({ posted: false, reason: 'cards_pending' });
    expect(await noteOf(runId, 'result')).toBeUndefined();

    await setIntentStatus(second, 'rejected');
    expect(await postTicketWorkResultNote(second)).toEqual({ posted: true });
    const row = await noteOf(runId, 'result');
    expect(row?.content).toContain('approved changes');
    expect(row?.content).toContain('[ran]');
    expect(row?.content).toContain('[denied]');
    expect(await postTicketWorkResultNote(first)).toEqual({ posted: false, reason: 'already_posted' });
    expect(await rowsOfRun(runId)).toHaveLength(1);
  });

  runDb('a card that settles while the run is still going writes nothing; the finish hook writes the note once the run ends', async () => {
    const s = await scenario();
    const runId = await seedRun(s, { status: 'running' });
    const first = await seedIntent(s, runId, 'completed');
    expect(await postTicketWorkResultNote(first)).toEqual({ posted: false, reason: 'run_in_progress' });
    expect(await postTicketWorkResultNoteForRun(runId)).toEqual({ posted: false, reason: 'run_in_progress' });
    // The run raises a second card before it ends; it settles too.
    const second = await seedIntent(s, runId, 'completed');
    await getTestDb().execute(sql`UPDATE ai_agent_runs SET status = 'awaiting_approval' WHERE id = ${runId}`);
    expect(await postTicketWorkResultNoteForRun(runId)).toEqual({ posted: true });
    const row = await noteOf(runId, 'result');
    expect(row?.content.match(/\[ran\]/g)).toHaveLength(2);
    expect(await postTicketWorkResultNote(second)).toEqual({ posted: false, reason: 'already_posted' });
  });

  runDb('a run whose cards all ended without running writes no result note', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const only = await seedIntent(s, runId, 'rejected');
    expect(await postTicketWorkResultNote(only)).toEqual({ posted: false, reason: 'nothing_ran' });
  });
});

describe('a re-check skips the run counts', () => {
  runDb('re-checking run A while run B on the same ticket is queued still admits', async () => {
    const s = await scenario();
    const a = await seedRun(s, { status: 'running' });
    await seedRun(s, { status: 'queued' });
    const admission = await resolveTicketWorkAdmission({ orgId: s.org.id, ticketId: s.ticket.id, runId: a });
    expect(admission).toMatchObject({ admit: true, deviceId: s.d1 });
    // Without a runId the queued sibling does refuse.
    expect(await resolveTicketWorkAdmission({ orgId: s.org.id, ticketId: s.ticket.id }))
      .toEqual({ admit: false, reason: 'run_active' });
  });
});

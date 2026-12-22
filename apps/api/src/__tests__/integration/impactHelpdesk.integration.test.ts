/**
 * AI-run helpdesk loop W01 (#4176, #12384) — live-Postgres proof for
 * `loadHelpdeskImpact`: the draft-outcome fold, the approval-card measures,
 * tenant isolation under RLS, the site-restricted omission and the UTC window
 * bounds under a non-UTC session time zone.
 *
 * Every read runs inside `withDbAccessContext` so it executes as `breeze_app`
 * under forced RLS, exactly as the route does. Seeding uses the privileged
 * handle. Rows are backdated INSIDE the window (it ends yesterday UTC); a row
 * created "now" is outside it.
 *
 * Fixtures are left in place (no afterAll): the tenants are unique per case and
 * audit_logs-style append-only tables can block org deletion.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents, ticketDrafts, tickets } from '../../db/schema';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { lastCompleteUtcDay, shiftUtcDay, type UtcDay } from '../../services/aiAgents/impactRollup';
import { HelpdeskImpactOrgAccessDeniedError, loadHelpdeskImpact } from '../../services/aiAgents/impactHelpdesk';
import { createOrganization, createPartner, createUser } from './db-utils';

const THROUGH: UtcDay = lastCompleteUtcDay();
/** Window 7 -> FROM = THROUGH - 6. */
const FROM: UtcDay = shiftUtcDay(THROUGH, -6);
const DAY: UtcDay = shiftUtcDay(THROUGH, -3);
const MINUTE_MS = 60_000;
const at = (day: UtcDay, time = '12:00:00'): Date => new Date(`${day}T${time}Z`);
const plusMinutes = (base: Date, minutes: number): Date => new Date(base.getTime() + minutes * MINUTE_MS);

const admin = () => getTestDb() as any;

interface Tenant {
  partnerId: string;
  orgId: string;
  userId: string;
  agentId: string;
}

async function createTenant(agentName = 'Helpdesk fixture agent'): Promise<Tenant> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `helpdesk-${randomUUID().slice(0, 8)}@example.test`,
  });
  const [agent] = await admin().insert(aiAgents).values({
    orgId: org.id,
    partnerId: null,
    kind: 'triage',
    name: agentName,
    createdBy: user.id,
  }).returning();
  return { partnerId: partner.id, orgId: org.id, userId: user.id, agentId: agent.id };
}

function partnerAuth(t: Tenant, over: Partial<AuthContext> = {}): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([t.orgId]);
  return {
    principal: { kind: 'user_session' },
    user: { id: t.userId, email: 'helpdesk@example.test', name: 'Helpdesk Reader', isPlatformAdmin: false },
    token: null,
    partnerId: t.partnerId,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [t.orgId],
    orgCondition,
    canAccessOrg,
    ...over,
  } as AuthContext;
}

const partnerDbContextFor = (t: Tenant) => ({
  scope: 'partner' as const,
  orgId: null,
  currentUserId: t.userId,
  currentPartnerId: t.partnerId,
  accessibleOrgIds: [t.orgId],
  accessiblePartnerIds: [t.partnerId],
});

const read = (t: Tenant, input: { window: 7 | 30 | 90; orgId?: string } = { window: 7 }, auth = partnerAuth(t)) =>
  withDbAccessContext(partnerDbContextFor(t), () => loadHelpdeskImpact(auth, input));

async function seedTicket(t: Tenant): Promise<string> {
  const [row] = await admin().insert(tickets).values({
    orgId: t.orgId,
    partnerId: t.partnerId,
    ticketNumber: `HDI-${randomUUID().slice(0, 12)}`,
    subject: 'Helpdesk impact fixture ticket',
  }).returning();
  return row.id as string;
}

async function seedRun(t: Tenant, opts: { ticketId?: string | null; triggerKind?: string; queuedAt?: Date } = {}): Promise<string> {
  const queuedAt = opts.queuedAt ?? at(DAY, '09:00:00');
  const [row] = await admin().insert(aiAgentRuns).values({
    orgId: t.orgId,
    agentId: t.agentId,
    profile: 'triage',
    triggerKind: opts.triggerKind ?? 'ticket',
    dedupeKey: `helpdesk-${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: { schemaVersion: 1 } as never,
    status: 'completed',
    ticketId: opts.ticketId ?? null,
    queuedAt,
    startedAt: queuedAt,
  }).returning();
  return row.id as string;
}

type Outcome = 'sent_unedited' | 'sent_edited' | 'discarded' | 'superseded' | null;

/** One draft on its own ticket (at most one active draft per ticket+kind). */
async function seedDraft(t: Tenant, opts: {
  kind?: 'reply' | 'resolution_note';
  replyClass?: string | null;
  outcome?: Outcome;
  editSimilarity?: number | null;
  runId?: string | null;
  createdAt?: Date;
}): Promise<string> {
  const kind = opts.kind ?? 'reply';
  const outcome = opts.outcome ?? null;
  const createdAt = opts.createdAt ?? at(DAY);
  const ticketId = await seedTicket(t);
  const sent = outcome === 'sent_unedited' || outcome === 'sent_edited';
  const state = sent ? 'consumed' : outcome === null ? 'active' : outcome;
  const [row] = await admin().insert(ticketDrafts).values({
    orgId: t.orgId,
    ticketId,
    kind,
    content: 'Helpdesk impact fixture draft',
    state,
    replyClass: opts.replyClass === undefined ? (kind === 'reply' ? 'info_request' : null) : opts.replyClass,
    runId: opts.runId ?? null,
    consumedBy: sent ? t.userId : null,
    consumedAt: sent ? plusMinutes(createdAt, 10) : null,
    outcome,
    outcomeBy: sent ? t.userId : null,
    outcomeAt: outcome === null ? null : plusMinutes(createdAt, 10),
    editSimilarity: outcome === 'sent_edited' ? (opts.editSimilarity ?? 0.8) : null,
    createdAt,
  }).returning();
  return row.id as string;
}

async function seedIntent(t: Tenant, runId: string, opts: {
  status: 'pending_approval' | 'approved' | 'expired';
  createdAt: Date;
  policyDecisionState?: 'unattempted' | 'authorized' | 'human_required';
  decidedVia?: string | null;
  decidedByUserId?: string | null;
  decidedAt?: Date | null;
}): Promise<string> {
  const [row] = await admin().insert(actionIntents).values({
    orgId: t.orgId,
    partnerId: t.partnerId,
    requestedByUserId: null,
    requestingApiKeyId: null,
    requestingAgentRunId: runId,
    source: 'ai_agent',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: t.agentId,
    actionName: 'manage_tickets',
    actionVersion: 1,
    arguments: {},
    argumentDigest: 'c'.repeat(64),
    targetSummary: 'helpdesk fixture target',
    impactSummary: 'helpdesk fixture impact',
    reason: 'helpdesk fixture',
    riskTier: 3,
    idempotencyKey: `helpdesk-idem-${randomUUID()}`,
    correlationId: randomUUID(),
    status: opts.status,
    policyDecisionState: opts.policyDecisionState ?? 'human_required',
    decidedVia: opts.decidedVia ?? null,
    decidedByUserId: opts.decidedByUserId ?? null,
    decidedAt: opts.decidedAt ?? null,
    createdAt: opts.createdAt,
    expiresAt: new Date(opts.createdAt.getTime() + 24 * 60 * MINUTE_MS),
  }).returning({ id: actionIntents.id });
  return row.id as string;
}

// ---------------------------------------------------------------------------
// Session time zone control (copied from aiAgentImpact.integration.test.ts)
// ---------------------------------------------------------------------------

function firstRow<T = Record<string, unknown>>(result: unknown): T {
  const rows = (result as { rows?: T[] }).rows ?? result;
  return (rows as T[])[0]!;
}

async function withAppSessionTimeZone<T>(tz: string, fn: () => Promise<T>): Promise<T> {
  const adminDb = admin();
  const dbName = String(firstRow(await adminDb.execute(sql`SELECT current_database() AS name`)).name);
  expect(dbName).toMatch(/^[A-Za-z0-9_]+$/);
  const appRole = String(
    firstRow(await withSystemDbAccessContext(() => db.execute(sql`SELECT current_user AS role`))).role,
  );

  const recycleAppConnections = async () => {
    await adminDb.execute(sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND usename = ${appRole} AND pid <> pg_backend_pid()
    `);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await withSystemDbAccessContext(() => db.execute(sql`SELECT 1`));
        return;
      } catch {
        // retry on a fresh connection
      }
    }
    await withSystemDbAccessContext(() => db.execute(sql`SELECT 1`));
  };

  await adminDb.execute(sql.raw(`ALTER DATABASE "${dbName}" SET TimeZone TO '${tz}'`));
  await recycleAppConnections();
  try {
    return await fn();
  } finally {
    await adminDb.execute(sql.raw(`ALTER DATABASE "${dbName}" RESET TimeZone`));
    await recycleAppConnections();
  }
}

afterEach(async () => {
  const adminDb = admin();
  const dbName = String(firstRow(await adminDb.execute(sql`SELECT current_database() AS name`)).name);
  if (/^[A-Za-z0-9_]+$/.test(dbName)) {
    await adminDb.execute(sql.raw(`ALTER DATABASE "${dbName}" RESET TimeZone`));
  }
});

const T = 120_000;

describe('helpdesk impact — draft outcomes', () => {
  it('folds outcomes per org / agent / reply class with exact counts, acceptance and median similarity', async () => {
    const t = await createTenant('Triage Helper');
    const ticketId = await seedTicket(t);
    const runId = await seedRun(t, { ticketId });
    for (let i = 0; i < 3; i += 1) await seedDraft(t, { outcome: 'sent_unedited', runId });
    await seedDraft(t, { outcome: 'sent_edited', editSimilarity: 0.8, runId });
    await seedDraft(t, { outcome: 'discarded', runId });
    await seedDraft(t, { outcome: 'superseded', runId });
    await seedDraft(t, { outcome: null, runId });

    const dto = await read(t);

    expect(dto.omitted).toBeNull();
    expect(dto.through).toBe(THROUGH);
    expect(dto.from).toBe(FROM);
    expect(dto.draftOutcomes).toEqual([
      {
        orgId: t.orgId,
        agentId: t.agentId,
        agentName: 'Triage Helper',
        replyClass: 'info_request',
        sentUnedited: 3,
        sentEdited: 1,
        discarded: 1,
        superseded: 1,
        pending: 1,
        acceptanceRate: 0.6,
        medianEditSimilarity: 0.8,
      },
    ]);
    expect(dto.draftOutcomesTruncated).toBe(false);
  }, T);

  it('excludes resolution notes, pre-W01 drafts with no reply class, and drafts outside the window', async () => {
    const t = await createTenant();
    const ticketId = await seedTicket(t);
    const runId = await seedRun(t, { ticketId });
    await seedDraft(t, { outcome: 'sent_unedited', runId }); // the one counted row
    await seedDraft(t, { kind: 'resolution_note', outcome: 'sent_unedited', runId });
    await seedDraft(t, { replyClass: null, outcome: 'sent_unedited', runId });
    // Created "now" (after the window ends) and before it starts.
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: new Date() });
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: at(shiftUtcDay(FROM, -1), '12:00:00') });

    const dto = await read(t);

    expect(dto.draftOutcomes).toHaveLength(1);
    expect(dto.draftOutcomes[0]).toMatchObject({
      replyClass: 'info_request',
      sentUnedited: 1,
      sentEdited: 0,
      discarded: 0,
      superseded: 0,
      pending: 0,
      acceptanceRate: 1,
      medianEditSimilarity: null,
    });
  }, T);

  it('groups a run-less draft under agentId null', async () => {
    const t = await createTenant();
    await seedDraft(t, { outcome: 'discarded', runId: null });
    await seedDraft(t, { outcome: 'sent_unedited', runId: null });

    const dto = await read(t);

    expect(dto.draftOutcomes).toHaveLength(1);
    expect(dto.draftOutcomes[0]).toMatchObject({
      orgId: t.orgId,
      agentId: null,
      agentName: null,
      replyClass: 'info_request',
      sentUnedited: 1,
      discarded: 1,
      acceptanceRate: 0.5,
    });
  }, T);
});

describe('helpdesk impact — approval cards', () => {
  it('counts cards, person decisions, time to decision, expired and pending exactly', async () => {
    const t = await createTenant('Card Agent');
    const ticket1 = await seedTicket(t);
    const ticket2 = await seedTicket(t);
    const run1 = await seedRun(t, { ticketId: ticket1 });
    const run2 = await seedRun(t, { ticketId: ticket2 });
    // A run that is not ticket-triggered must not appear, nor its card.
    const manualRun = await seedRun(t, { ticketId: await seedTicket(t), triggerKind: 'manual' });

    const created = at(DAY, '10:00:00');
    // (a) decided by a person 30 min after creation -> card, person, timed.
    await seedIntent(t, run1, {
      status: 'approved', createdAt: created, decidedVia: 'web',
      decidedByUserId: t.userId, decidedAt: plusMinutes(created, 30),
    });
    // (b) pending -> card, pendingNow.
    await seedIntent(t, run1, { status: 'pending_approval', createdAt: created });
    // (c) expired, never decided -> card, expiredUndecided.
    await seedIntent(t, run2, { status: 'expired', createdAt: created, decidedAt: null });
    // (d) decided by policy -> not a card.
    await seedIntent(t, run1, { status: 'approved', createdAt: created, decidedVia: 'policy', decidedAt: plusMinutes(created, 1) });
    // (e) plan_approval by a person, decided at creation -> card + person, NOT timed.
    await seedIntent(t, run2, {
      status: 'approved', createdAt: created, decidedVia: 'plan_approval',
      decidedByUserId: t.userId, decidedAt: created,
    });
    // (f) policy decision state other than human_required -> not a card.
    await seedIntent(t, run2, { status: 'pending_approval', createdAt: created, policyDecisionState: 'authorized' });
    // A card on the non-ticket run: must not leak into the ticket-run row.
    await seedIntent(t, manualRun, { status: 'pending_approval', createdAt: created });

    const dto = await read(t);

    expect(dto.approvals).toHaveLength(1);
    expect(dto.approvals[0]).toEqual({
      orgId: t.orgId,
      agentId: t.agentId,
      agentName: 'Card Agent',
      profile: 'triage',
      ticketLinkedRuns: 2,
      ticketsWithRuns: 2,
      cards: 4,
      cardsPerRun: 2,
      cardsPerTicket: 2,
      decidedByPerson: 2,
      medianMinutesToDecision: 30,
      p90MinutesToDecision: 30,
      expiredUndecided: 1,
      pendingNow: 1,
    });
    expect(dto.approvalsTruncated).toBe(false);
  }, T);
});

describe('helpdesk impact — tenant isolation and access', () => {
  it('shows a partner caller none of another partner\'s rows and denies an explicit foreign orgId', async () => {
    const a = await createTenant('Agent A');
    const b = await createTenant('Agent B');
    for (const t of [a, b]) {
      const ticketId = await seedTicket(t);
      const runId = await seedRun(t, { ticketId });
      await seedDraft(t, { outcome: 'sent_unedited', runId });
      await seedIntent(t, runId, { status: 'pending_approval', createdAt: at(DAY, '10:00:00') });
    }

    const dto = await read(a);
    expect(dto.draftOutcomes.map((r) => r.orgId)).toEqual([a.orgId]);
    expect(dto.draftOutcomes[0]!.sentUnedited).toBe(1);
    expect(dto.approvals.map((r) => r.orgId)).toEqual([a.orgId]);
    expect(dto.approvals[0]).toMatchObject({ cards: 1, pendingNow: 1, ticketLinkedRuns: 1 });

    await expect(read(a, { window: 7, orgId: b.orgId })).rejects.toBeInstanceOf(HelpdeskImpactOrgAccessDeniedError);

    // Control: B reads its own rows (the fixtures are not simply invisible to everyone).
    const own = await read(b);
    expect(own.draftOutcomes.map((r) => r.orgId)).toEqual([b.orgId]);
  }, T);

  it('omits the whole band for a site-restricted caller', async () => {
    const t = await createTenant();
    const runId = await seedRun(t, { ticketId: await seedTicket(t) });
    await seedDraft(t, { outcome: 'sent_unedited', runId });

    const dto = await read(t, { window: 7 }, partnerAuth(t, { allowedSiteIds: [randomUUID()] }));

    expect(dto.omitted).toBe('site_restricted');
    expect(dto.draftOutcomes).toEqual([]);
    expect(dto.approvals).toEqual([]);

    // Control: the same data is visible without the site restriction.
    expect((await read(t)).draftOutcomes).toHaveLength(1);
  }, T);
});

describe('helpdesk impact — window bounds under a non-UTC session', () => {
  it('pins the window to UTC days when the session time zone is America/New_York', async () => {
    const t = await createTenant();
    const runId = await seedRun(t, { ticketId: await seedTicket(t) });
    // Just inside the window start in UTC (NY: the previous evening, which an
    // unpinned local-midnight lower bound would still keep) ...
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: at(FROM, '00:30:00') });
    // ... and just outside (23:30Z the day before).
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: at(shiftUtcDay(FROM, -1), '23:30:00') });
    // Just inside the end: 23:30Z on the last day; an unpinned upper bound in
    // NY would sit at THROUGH+1 04:00Z/05:00Z and also keep it, so also seed a
    // row at THROUGH+1 00:30Z that must stay out (outside the window in UTC).
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: at(THROUGH, '23:30:00') });
    await seedDraft(t, { outcome: 'sent_unedited', runId, createdAt: at(shiftUtcDay(THROUGH, 1), '00:30:00') });

    const utc = await read(t);
    expect(utc.draftOutcomes).toHaveLength(1);
    expect(utc.draftOutcomes[0]!.sentUnedited).toBe(2);

    const ny = await withAppSessionTimeZone('America/New_York', async () => {
      const shown = firstRow(await withSystemDbAccessContext(() => db.execute(sql`SHOW TimeZone`)));
      expect(shown.TimeZone).toBe('America/New_York');
      return read(t);
    });

    expect(ny.draftOutcomes).toHaveLength(1);
    expect(ny.draftOutcomes[0]!.sentUnedited).toBe(2);
    expect(ny.from).toBe(FROM);
    expect(ny.through).toBe(THROUGH);
  }, 300_000);
});

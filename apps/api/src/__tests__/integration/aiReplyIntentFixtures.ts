/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — fixtures for the AI reply
 * backstop on real Postgres: an org (plus a second org of the same partner)
 * with a helpdesk agent, tickets, ticket runs, `ticket_ai_reply` intents and
 * AI reply rows, and the two assertions every refusal uses.
 *
 * Everything is seeded with the admin connection or system context; the
 * suites decide which context the statement under test runs in. setup.ts
 * truncates between tests, so seed inside each `it`.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents, ticketComments, tickets } from '../../db/schema';
import type { ActionIntentStatus, NewActionIntent } from '../../db/schema/actionIntents';
import { computeReplyContentDigest } from '../../services/ticketReply/replyContent';
import { orgContext, runValues } from './agentRunLineageFixtures';
import { assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { getTestDb } from './setup';

export interface ReplyWorld {
  partner: { id: string };
  org: { id: string };
  otherOrg: { id: string };
  approver: { id: string };
  /** An org-level user of `org` (visible to the app role in that org). */
  tech: { id: string };
  agent: { id: string; name: string };
  otherAgent: { id: string; name: string };
  ticket: { id: string };
  ticketB: { id: string };
  otherOrgTicket: { id: string };
  /** A running helpdesk ticket run on `ticketId` (in that ticket's org, by its org's agent). */
  newRun(ticketId: string): Promise<{ id: string }>;
}

async function insertTicket(orgId: string, partnerId: string, label: string): Promise<{ id: string }> {
  const [row] = await (getTestDb() as any)
    .insert(tickets)
    .values({
      orgId,
      partnerId,
      ticketNumber: `W06-${label}-${randomUUID().slice(0, 8)}`,
      subject: `AI reply fixture ${label}`,
      source: 'manual',
    })
    .returning({ id: tickets.id });
  return row;
}

async function insertHelpdeskAgent(orgId: string, createdBy: string): Promise<{ id: string; name: string }> {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId, partnerId: null, kind: 'helpdesk', name: 'Helpdesk', createdBy })
      .returning({ id: aiAgents.id, name: aiAgents.name }),
  );
  return row!;
}

/** The admission-time policy snapshot of a helpdesk ticket run (shape as wispUnattendedFixtures.runPolicySnapshot). */
function helpdeskRunPolicySnapshot(agentId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    agentId,
    kind: 'helpdesk',
    resolvedAt: new Date().toISOString(),
    effective: {
      enabled: true,
      mode: 'shadow',
      model: null,
      toolAllowlist: [],
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      limits: {},
      triggers: {},
      recipients: { userIds: [], roleIds: [] },
      instructions: null,
      cooldownSeconds: 900,
    },
  };
}

/** `base` reuses an existing partner and org (e.g. createIntegrationTestClient's env) instead of creating them. */
export async function seedReplyWorld(base?: { partnerId: string; orgId: string }): Promise<ReplyWorld> {
  const partner = base ? { id: base.partnerId } : await createPartner();
  const org = base ? { id: base.orgId } : await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  // The carrier's approvers hold tickets:write (TOOL_PERMISSIONS); without
  // one, a real mint is cancelled as no_eligible_approvers.
  const approver = await createUser({ partnerId: partner.id });
  const approverRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(approverRole.id, [{ resource: 'tickets', action: 'write' }]);
  await assignUserToPartner(approver.id, partner.id, approverRole.id, 'all');
  const tech = await createUser({ partnerId: partner.id, orgId: org.id });
  const agent = await insertHelpdeskAgent(org.id, approver.id);
  const otherAgent = await insertHelpdeskAgent(otherOrg.id, approver.id);
  const ticket = await insertTicket(org.id, partner.id, 'A');
  const ticketB = await insertTicket(org.id, partner.id, 'B');
  const otherOrgTicket = await insertTicket(otherOrg.id, partner.id, 'OTHER');
  const orgOfTicket = new Map([
    [ticket.id, { orgId: org.id, agentId: agent.id }],
    [ticketB.id, { orgId: org.id, agentId: agent.id }],
    [otherOrgTicket.id, { orgId: otherOrg.id, agentId: otherAgent.id }],
  ]);
  return {
    partner: { id: partner.id },
    org: { id: org.id },
    otherOrg: { id: otherOrg.id },
    approver: { id: approver.id },
    tech: { id: tech.id },
    agent,
    otherAgent,
    ticket,
    ticketB,
    otherOrgTicket,
    async newRun(ticketId: string) {
      const owner = orgOfTicket.get(ticketId);
      if (!owner) throw new Error(`newRun: ${ticketId} is not a fixture ticket`);
      const [run] = await withSystemDbAccessContext(() =>
        db
          .insert(aiAgentRuns)
          .values({
            ...runValues(owner.agentId, owner.orgId, `w06-reply-${randomUUID()}`),
            policySnapshot: helpdeskRunPolicySnapshot(owner.agentId) as never,
            triggerKind: 'ticket',
            ticketId,
            status: 'running',
          })
          .returning({ id: aiAgentRuns.id }),
      );
      return run!;
    },
  };
}

export interface ReplyIntentOptions {
  ticketId: string;
  runId: string;
  /** The exact content the comment will carry; its digest is pinned unless contentDigest is given. */
  content: string;
  status?: ActionIntentStatus;
  decidedVia?: string | null;
  decidedByUserId?: string | null;
  releaseBy?: Date | null;
  expiresAt?: Date;
  actionName?: string;
  /** Defaults to the world's org (the org of `ticket`/`ticketB`). */
  orgId?: string;
  /** Defaults to the world's helpdesk agent for that org. */
  agentId?: string;
  contentDigest?: string;
  /** `arguments.ticketId`, when it should differ from the scope ticket. */
  argumentsTicketId?: string;
  /** 'none' files the intent with no scope (scope_kind NULL). */
  scope?: 'ticket' | 'none';
  /** 'chat' files it as a person's chat intent (user_session origin, no run) instead of the agent's. */
  origin?: 'ai_agent' | 'chat';
}

const ASSURANCE_BY_VIA: Record<string, number> = { session_tap: 1, webauthn_platform: 3, mobile_hw_key: 4 };

/** A ticket_ai_reply intent, approved by the world's approver unless overridden. */
export async function insertReplyIntent(w: ReplyWorld, o: ReplyIntentOptions): Promise<string> {
  const orgId = o.orgId ?? w.org.id;
  const agentId = o.agentId ?? (orgId === w.otherOrg.id ? w.otherAgent.id : w.agent.id);
  const status = o.status ?? 'approved';
  const decidedVia = o.decidedVia === undefined ? 'webauthn_platform' : o.decidedVia;
  const decidedByUserId = o.decidedByUserId === undefined ? w.approver.id : o.decidedByUserId;
  const now = Date.now();
  const values: NewActionIntent = {
    orgId,
    partnerId: w.partner.id,
    requestingApiKeyId: null,
    ...(o.origin === 'chat'
      ? { requestedByUserId: w.approver.id, requestingAgentRunId: null, source: 'chat', originPrincipalKind: 'user_session', originPrincipalId: w.approver.id }
      : { requestedByUserId: null, requestingAgentRunId: o.runId, source: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: agentId }),
    actionName: o.actionName ?? TICKET_REPLY_INTENT_ACTION,
    actionVersion: 1,
    arguments: {
      ticketId: o.argumentsTicketId ?? o.ticketId,
      replyClass: 'info_request',
      recipientEmail: 'req@example.test',
      contentDigest: o.contentDigest ?? computeReplyContentDigest(o.content),
      disclosureVersion: '1',
      promptVersion: 'test-1',
    },
    argumentDigest: 'b'.repeat(64),
    targetSummary: 'Send an AI reply (info_request) to req@example.test',
    impactSummary: 'Posts one customer-visible comment',
    reason: 'W06 backstop fixture',
    riskTier: 3,
    approvalScope: 'supervised',
    scopeKind: o.scope === 'none' ? null : 'ticket',
    scopeTicketId: o.scope === 'none' ? null : o.ticketId,
    idempotencyKey: `w06-reply-${randomUUID()}`,
    correlationId: randomUUID(),
    status,
    decidedByUserId,
    decidedVia,
    decidedAssuranceLevel: decidedVia ? (ASSURANCE_BY_VIA[decidedVia] ?? 1) : null,
    decidedAt: decidedVia || decidedByUserId ? new Date(now) : null,
    releaseBy: o.releaseBy === undefined ? new Date(now + 10 * 60_000) : o.releaseBy,
    expiresAt: o.expiresAt ?? new Date(now + 24 * 60 * 60_000),
  } as NewActionIntent;
  const [row] = await withSystemDbAccessContext(() =>
    db.insert(actionIntents).values(values).returning({ id: actionIntents.id }),
  );
  return row!.id;
}

/** An AI-origin comment row, as addTicketComment writes one for an ai_agent actor. */
export function aiReplyRow(
  w: ReplyWorld,
  o: { ticketId: string; runId: string | null; intentId: string | null; content: string; isPublic?: boolean; agentId?: string },
): typeof ticketComments.$inferInsert {
  const isPublic = o.isPublic ?? true;
  return {
    ticketId: o.ticketId,
    userId: null,
    portalUserId: null,
    authorName: 'Helpdesk',
    authorType: 'ai_agent',
    commentType: isPublic ? 'comment' : 'internal',
    content: o.content,
    isPublic,
    originPrincipalKind: 'ai_agent',
    originPrincipalId: o.agentId ?? w.agent.id,
    agentRunId: o.runId,
    replyIntentId: o.intentId,
  };
}

type Ctx = <T>(orgId: string, fn: () => Promise<T>) => Promise<T>;
/** The app role (breeze_app under org RLS), scoped to `orgId`. */
export function asAppFor(w: ReplyWorld): Ctx {
  return (orgId, fn) => withDbAccessContext(orgContext(orgId, w.partner.id), fn);
}
/** System context (every org visible). */
export const asSystem: Ctx = (_orgId, fn) => withSystemDbAccessContext(fn);

function causeOf(err: unknown): { code?: string; constraint_name?: string; message?: string } {
  const e = err as { cause?: { code?: string; constraint_name?: string; message?: string } } & { code?: string; constraint_name?: string; message?: string };
  return e?.cause ?? e ?? {};
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected the statement to be refused, but it succeeded');
    },
    (err: unknown) => err,
  );
}

/** A refusal raised by ticket_comments_ai_reply_guard with exactly this reason. */
export async function expectGuard(p: Promise<unknown>, reason: string): Promise<void> {
  const cause = causeOf(await rejection(p));
  expect(cause.code).toBe('23514');
  expect(cause.constraint_name).toBe('ticket_comments_ai_reply_guard');
  expect(cause.message).toBe(`ticket_comments_ai_reply_guard: ${reason}`);
}

/** A refusal raised by a CHECK constraint (not the guard). */
export async function expectCheck(p: Promise<unknown>, constraint: string): Promise<void> {
  const cause = causeOf(await rejection(p));
  expect(cause.code).toBe('23514');
  expect(cause.constraint_name).toBe(constraint);
}

export async function commentRow(id: string) {
  const [row] = await (getTestDb() as any).select().from(ticketComments).where(eq(ticketComments.id, id));
  return row as typeof ticketComments.$inferSelect | undefined;
}

export async function countReplyRows(intentId: string): Promise<number> {
  const rows = await getTestDb().execute(sql`SELECT count(*)::int AS n FROM ticket_comments WHERE reply_intent_id = ${intentId}`);
  return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
}

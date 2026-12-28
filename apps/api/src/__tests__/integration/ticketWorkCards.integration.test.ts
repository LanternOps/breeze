/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): a ticket's diagnosis
 * cards expire when the ticket is resolved or closed, or when a continuation
 * replaces the run (spec §4.7), on real Postgres.
 *
 * `expireTicketWorkCards` only pulls `approval_expires_at` to now() on
 * `pending_approval` cards; the intent expiry reaper then writes the standard
 * expiry rows (intent, approval row, outbox). `approved` and `executing`
 * cards are never touched.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents, approvalRequests, intentOutbox, tickets } from '../../db/schema';
import { expireTicketWorkCards } from '../../services/aiAgents/ticketWorkCards';
import { handleTicketStatusChangedEvent } from '../../services/aiAgents/ticketHelpdeskSubscriber';
import { reapExpiredIntents } from '../../jobs/intentExpiryReaper';
import type { BreezeEvent } from '../../services/eventBus';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

beforeAll(() => {
  process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
});

const HOUR = 60 * 60 * 1000;

async function scenario() {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const d1 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const tech = (await createUser({ partnerId: partner.id, email: `twc-tech-${randomUUID()}@example.com`, status: 'active' }))!;
  const [agent] = await withSystemDbAccessContext(() => db.insert(aiAgents).values({
    partnerId: partner.id, orgId: null, kind: 'helpdesk', name: 'Helpdesk baseline', enabled: true, mode: 'shadow', model: null,
    toolAllowlist: ['manage_tickets'], protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {}, triggers: {}, recipients: { userIds: [], roleIds: [] }, instructions: null, cooldownSeconds: 0, createdBy: tech.id,
  } as never).returning({ id: aiAgents.id }));
  // A resolution note keeps the resolved lane from admitting a triage run.
  const [ticket] = await withSystemDbAccessContext(() => db.insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `TWC-${randomUUID().slice(0, 12)}`,
    subject: 'Printer', source: 'manual', status: 'open', deviceId: d1, resolutionNote: 'Fixed.',
    deviceLinkSource: 'technician', deviceLinkConfirmedBy: tech.id, deviceLinkConfirmedAt: new Date(),
  } as typeof tickets.$inferInsert).returning());
  return { partner, org, d1, tech: tech.id, agentId: agent!.id, ticket: ticket! };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function seedRun(s: Scenario, profile = 'ticket_work') {
  const [run] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
    agentId: s.agentId, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twc-${randomUUID()}`,
    modeAtStart: 'shadow', policySnapshot: {}, profile, ticketId: s.ticket.id, deviceId: profile === 'ticket_work' ? s.d1 : null,
    status: 'awaiting_approval',
  } as never).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

/** A pending card: the intent and its approver's approval row, as a run mints them. */
async function mintPendingCard(s: Scenario, runId: string) {
  return withSystemDbAccessContext(async () => {
    const [intent] = await db.insert(actionIntents).values({
      orgId: s.org.id, partnerId: s.partner.id, requestingAgentRunId: runId,
      originPrincipalKind: 'ai_agent', originPrincipalId: s.agentId, source: 'ai_agent',
      actionName: 'manage_services', arguments: { deviceId: s.d1, action: 'restart' },
      argumentDigest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
      targetSummary: 'device', impactSummary: 'restart a service', riskTier: 3,
      idempotencyKey: randomUUID(), correlationId: randomUUID(), status: 'pending_approval',
      expiresAt: new Date(Date.now() + 4 * HOUR), approvalExpiresAt: new Date(Date.now() + 2 * HOUR),
    } as never).returning({ id: actionIntents.id });
    await db.insert(approvalRequests).values({
      userId: s.tech, intentId: intent!.id, requestingClientLabel: 'Breeze AI', actionLabel: 'Restart the Print Spooler',
      actionToolName: 'manage_services', riskTier: 'high', riskSummary: 'test', status: 'pending',
      expiresAt: new Date(Date.now() + 2 * HOUR),
    } as never);
    return intent!.id;
  });
}

const intentRow = async (id: string) => {
  const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id));
  return row!;
};
const approvalRowStatus = async (intentId: string) => {
  const [row] = await getTestDb().select({ status: approvalRequests.status }).from(approvalRequests).where(eq(approvalRequests.intentId, intentId));
  return row?.status;
};
const outboxEvents = async (intentId: string) =>
  (await getTestDb().select({ eventType: intentOutbox.eventType }).from(intentOutbox).where(eq(intentOutbox.intentId, intentId)))
    .map((r) => r.eventType);
const setTicketStatus = (s: Scenario, status: string) =>
  getTestDb().execute(sql`UPDATE tickets SET status = ${status} WHERE id = ${s.ticket.id}`);
const setIntentStatus = (id: string, status: string) =>
  getTestDb().execute(sql`UPDATE action_intents SET status = ${status} WHERE id = ${id}`);

function statusEvent(s: Scenario, to: string): BreezeEvent {
  return {
    id: `evt-${randomUUID()}`, type: 'ticket.status_changed', orgId: s.org.id, source: 'ticket-outbox-publisher',
    priority: 'normal', payload: { ticketId: s.ticket.id, from: 'open', to }, metadata: { timestamp: new Date().toISOString() },
  } as BreezeEvent;
}

describe('ticket-work cards expire when the ticket resolves (#12388)', () => {
  runDb('ticket resolved → the run\'s pending card is expired by the reaper with the standard rows', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const card = await mintPendingCard(s, runId);
    await setTicketStatus(s, 'resolved');

    await handleTicketStatusChangedEvent(statusEvent(s, 'resolved'));
    expect((await intentRow(card)).approvalExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());

    expect(await withSystemDbAccessContext(() => reapExpiredIntents())).toBeGreaterThanOrEqual(1);
    expect(await intentRow(card)).toMatchObject({ status: 'expired' });
    expect(await approvalRowStatus(card)).toBe('expired');
    expect(await outboxEvents(card)).toContain('intent_expired');
  });

  runDb('ticket closed expires its pending cards too', async () => {
    const s = await scenario();
    const card = await mintPendingCard(s, await seedRun(s));
    await setTicketStatus(s, 'closed');
    await handleTicketStatusChangedEvent(statusEvent(s, 'closed'));
    expect((await intentRow(card)).approvalExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  runDb('a stale resolved event for a ticket reopened since expires nothing', async () => {
    const s = await scenario();
    const card = await mintPendingCard(s, await seedRun(s));
    // Ticket still open: the event claims resolved.
    await handleTicketStatusChangedEvent(statusEvent(s, 'resolved'));
    expect((await intentRow(card)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('an approved or executing card is never touched', async () => {
    const s = await scenario();
    const runId = await seedRun(s);
    const approved = await mintPendingCard(s, runId);
    const executing = await mintPendingCard(s, runId);
    await setIntentStatus(approved, 'approved');
    await setIntentStatus(executing, 'executing');
    await setTicketStatus(s, 'resolved');
    expect(await expireTicketWorkCards({ orgId: s.org.id, ticketId: s.ticket.id, cause: 'ticket_resolved' })).toEqual([]);
    expect((await intentRow(approved)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('a card of a non-ticket_work run on the ticket is not touched', async () => {
    const s = await scenario();
    const triageCard = await mintPendingCard(s, await seedRun(s, 'triage'));
    await setTicketStatus(s, 'resolved');
    expect(await expireTicketWorkCards({ orgId: s.org.id, ticketId: s.ticket.id, cause: 'ticket_resolved' })).toEqual([]);
    expect((await intentRow(triageCard)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('supersede with runIds touches only the prior run', async () => {
    const s = await scenario();
    const prior = await seedRun(s);
    const next = await seedRun(s);
    const old = await mintPendingCard(s, prior);
    const fresh = await mintPendingCard(s, next);
    expect(await expireTicketWorkCards({ orgId: s.org.id, ticketId: s.ticket.id, cause: 'run_superseded', runIds: [prior] })).toEqual([old]);
    expect((await intentRow(fresh)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await intentRow(old)).status).toBe('pending_approval');
  });

  runDb('another org\'s ticket id expires nothing', async () => {
    const s = await scenario();
    const other = await scenario();
    const card = await mintPendingCard(s, await seedRun(s));
    await setTicketStatus(s, 'resolved');
    expect(await expireTicketWorkCards({ orgId: other.org.id, ticketId: s.ticket.id, cause: 'ticket_resolved' })).toEqual([]);
    expect((await intentRow(card)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });
});

/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): ticket-work
 * continuation on real Postgres.
 *
 *  - The verified requester's emailed reply (its `sender_contact_id` is the
 *    ticket's requester contact) continues the prior settled run: a new run
 *    with chain 1 and the seed, and the prior run's pending card is pulled to
 *    expire. A Cc participant's reply, an unstamped (unauthenticated or
 *    unknown) sender, and a reply on a ticket whose requester was auto-created
 *    by email continue nothing.
 *  - The same reply delivered twice admits one run.
 *  - A technician's retry continues too, and while a technician approves a
 *    prior card, only `pending_approval` cards of the prior run expire.
 *
 * The event handler is called directly with the event the outbox would
 * publish; `insertEmailAuthoredComment` writes the comment as inbound email
 * does (its own unit suite pins the stamp at intake).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { buildDbAccessContext } from '../../middleware/auth';
import { listTicketWorkRuns, loadTicketWorkRunForTicket } from '../../services/aiAgents/ticketWorkReads';
import { actionIntents, aiAgentRuns, aiAgents, contacts, tickets } from '../../db/schema';
import { registerAgentRunEnqueuer } from '../../services/aiAgents/runService';
import { handleTicketCommentedEvent } from '../../services/aiAgents/ticketHelpdeskSubscriber';
import { launchTicketWorkRun } from '../../services/aiAgents/ticketWorkLauncher';
import { insertEmailAuthoredComment } from '../../services/inboundEmail/emailComments';
import type { BreezeEvent } from '../../services/eventBus';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

usePlatformAiKeyPlaceholder();
beforeEach(() => {
  registerAgentRunEnqueuer(async (runId) => ({ enqueued: true, jobId: `agent-run-${runId}` }));
});
beforeAll(() => {
  process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
});

const HOUR = 60 * 60 * 1000;
const FINDINGS = {
  summary: 'The print spooler stops after each job.',
  checked: ['service state'],
  findings: [{ claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' }],
};

async function scenario(opts: { requesterVerification?: string } = {}) {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const d1 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const tech = (await createUser({ partnerId: partner.id, email: `twk-tech-${randomUUID()}@example.com`, status: 'active' }))!;
  const policy = (triggers: Record<string, unknown>) => ({
    enabled: true, mode: 'shadow', model: null, toolAllowlist: ['manage_tickets'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {}, triggers, recipients: { userIds: [], roleIds: [] },
    instructions: null, cooldownSeconds: 0, createdBy: tech.id,
  });
  const { agentId, requester, cc } = await withSystemDbAccessContext(async () => {
    const [baseline] = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'helpdesk', name: 'Helpdesk baseline', ...policy({}),
    } as never).returning({ id: aiAgents.id });
    await db.insert(aiAgents).values({
      partnerId: null, orgId: org.id, kind: 'helpdesk', name: 'Helpdesk org', ...policy({ ticketWorkRuns: true }),
    } as never);
    const [req] = await db.insert(contacts).values({ orgId: org.id, email: `twk-req-${randomUUID()}@example.com`, createdVia: 'staff' }).returning();
    const [c] = await db.insert(contacts).values({ orgId: org.id, email: `twk-cc-${randomUUID()}@example.com`, createdVia: 'staff' }).returning();
    return { agentId: baseline!.id, requester: req!, cc: c! };
  });
  const [ticket] = await withSystemDbAccessContext(() => db.insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `TWK-${randomUUID().slice(0, 12)}`,
    subject: 'Printer stops', source: 'email', status: 'open', deviceId: d1,
    deviceLinkSource: 'technician', deviceLinkConfirmedBy: tech.id, deviceLinkConfirmedAt: new Date(),
    requesterContactId: requester.id, submitterEmail: requester.email,
    requesterVerification: opts.requesterVerification ?? 'matched_contact',
  } as typeof tickets.$inferInsert).returning());
  return { partner, org, site, d1, tech: tech.id, agentId, requester, cc, ticket: ticket! };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

/** The prior run, settled as `finishRun` leaves a run that proposed a card, queued an hour ago. */
async function seedPriorRun(s: Scenario, chain = 0, queuedAt = new Date(Date.now() - HOUR)) {
  const [run] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
    agentId: s.agentId, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twk-${randomUUID()}`,
    modeAtStart: 'shadow', policySnapshot: {}, profile: 'ticket_work', ticketId: s.ticket.id, deviceId: s.d1,
    status: 'awaiting_approval', queuedAt, outcome: { ticketWorkFindings: FINDINGS },
    triggerRef: { ticketId: s.ticket.id, deviceId: s.d1, ground: 'technician_attestation', goal: 'Find why the spooler stops', source: 'technician',
      ...(chain > 0 ? { continuation: { fromRunId: randomUUID(), chain, seed: 'earlier seed' } } : {}) },
  } as never).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

async function mintCard(s: Scenario, runId: string, status = 'pending_approval') {
  const [row] = await withSystemDbAccessContext(() => db.insert(actionIntents).values({
    orgId: s.org.id, partnerId: s.partner.id, requestingAgentRunId: runId,
    originPrincipalKind: 'ai_agent', originPrincipalId: s.agentId, source: 'ai_agent',
    actionName: 'manage_services', arguments: { deviceId: s.d1, action: 'restart' },
    argumentDigest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
    targetSummary: 'device', impactSummary: 'restart a service', riskTier: 3,
    idempotencyKey: randomUUID(), correlationId: randomUUID(), status,
    expiresAt: new Date(Date.now() + 4 * HOUR), approvalExpiresAt: new Date(Date.now() + 2 * HOUR),
  } as never).returning({ id: actionIntents.id }));
  return row!.id;
}

async function emailReply(s: Scenario, senderContactId: string | null) {
  const { commentId } = await withSystemDbAccessContext(() => insertEmailAuthoredComment({
    ticketId: s.ticket.id, authorRole: 'participant', senderContactId, authorName: 'Customer', content: 'Still broken after lunch.', emitEvent: false,
  }));
  return commentId;
}

const deliver = (s: Scenario, commentId: string) => handleTicketCommentedEvent({
  id: `evt-${randomUUID()}`, type: 'ticket.commented', orgId: s.org.id, source: 'ticket-outbox-publisher',
  priority: 'normal', payload: { ticketId: s.ticket.id, commentId }, metadata: { timestamp: new Date().toISOString() },
} as BreezeEvent);

const ticketWorkRuns = (ticketId: string) => getTestDb().select().from(aiAgentRuns)
  .where(and(eq(aiAgentRuns.ticketId, ticketId), eq(aiAgentRuns.profile, 'ticket_work')))
  .orderBy(asc(aiAgentRuns.queuedAt));
const intentRow = async (id: string) => {
  const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id));
  return row!;
};

describe('requester reply continuation (#12388)', () => {
  runDb('the verified requester\'s reply → one continuation with chain 1, the seed, and the prior card pulled to expire', async () => {
    const s = await scenario();
    const r0 = await seedPriorRun(s);
    const card = await mintCard(s, r0);

    await deliver(s, await emailReply(s, s.requester.id));

    const runs = await ticketWorkRuns(s.ticket.id);
    expect(runs).toHaveLength(2);
    const ref = runs[1]!.triggerRef as Record<string, unknown> & { continuation: { fromRunId: string; chain: number; seed: string } };
    expect(ref).toMatchObject({ source: 'requester_reply', goal: 'Find why the spooler stops', continuation: { fromRunId: r0, chain: 1 } });
    expect(ref.continuation.seed).toContain('Observed: Spooler is stopped');
    expect(ref.continuation.seed).toContain('[cancelled]');
    expect(ref.continuation.seed).not.toContain('Still broken after lunch');
    expect(runs[1]).toMatchObject({ modeAtStart: 'shadow', deviceId: s.d1 });
    const after = await intentRow(card);
    expect(after.status).toBe('pending_approval');
    expect(after.approvalExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  runDb('a Cc participant\'s reply continues nothing', async () => {
    const s = await scenario();
    const r0 = await seedPriorRun(s);
    const card = await mintCard(s, r0);
    await deliver(s, await emailReply(s, s.cc.id));
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(1);
    expect((await intentRow(card)).approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('an unstamped sender (unauthenticated, or not a known contact) continues nothing', async () => {
    const s = await scenario();
    await seedPriorRun(s);
    await deliver(s, await emailReply(s, null));
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(1);
  });

  runDb('a requester auto-created by email (created_contact) continues nothing even when the identities match', async () => {
    const s = await scenario({ requesterVerification: 'created_contact' });
    await seedPriorRun(s);
    await deliver(s, await emailReply(s, s.requester.id));
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(1);
  });

  runDb('a requester reply with no prior ticket_work run starts nothing', async () => {
    const s = await scenario();
    await deliver(s, await emailReply(s, s.requester.id));
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(0);
  });

  runDb('the same reply delivered twice admits one run', async () => {
    const s = await scenario();
    await seedPriorRun(s);
    const commentId = await emailReply(s, s.requester.id);
    await deliver(s, commentId);
    await deliver(s, commentId);
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(2);
  });

  runDb('the same reply delivered twice IN PARALLEL admits one run', async () => {
    const s = await scenario();
    await seedPriorRun(s);
    const commentId = await emailReply(s, s.requester.id);
    await Promise.all([deliver(s, commentId), deliver(s, commentId)]);
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(2);
  });

  runDb('a reply written before the prior run was queued continues nothing (reply_predates_run)', async () => {
    const s = await scenario();
    const commentId = await emailReply(s, s.requester.id);
    await seedPriorRun(s, 0, new Date(Date.now() + 60_000));
    await deliver(s, commentId);
    expect(await ticketWorkRuns(s.ticket.id)).toHaveLength(1);
  });
});

type Caller = Parameters<typeof listTicketWorkRuns>[0]['caller'];
const UNRESTRICTED: Caller = { allowedSiteIds: undefined, allowedDeviceIds: undefined };

describe('ticket-scoped run reads (#12388)', () => {
  const asOrg = (s: Scenario) => buildDbAccessContext({
    scope: 'organization', orgId: s.org.id, accessibleOrgIds: [s.org.id], partnerId: null, userId: s.tech,
  });

  runDb('a run is read only through its own ticket, its own org and the ticket_work profile', async () => {
    const s = await scenario();
    const other = await scenario();
    const r0 = await seedPriorRun(s);
    const otherRun = await seedPriorRun(other);
    const read = (orgId: string, ticketId: string, runId: string) => withDbAccessContext(asOrg(s), () =>
      loadTicketWorkRunForTicket({ orgId, ticketId, runId, userId: s.tech, orgCondition: undefined, caller: UNRESTRICTED }));

    expect(await read(s.org.id, s.ticket.id, r0)).toMatchObject({ id: r0, profile: 'ticket_work', status: 'awaiting_approval' });
    // Another org's run through this ticket's URL.
    expect(await read(s.org.id, s.ticket.id, otherRun)).toBeNull();
    // This run through another ticket.
    expect(await read(s.org.id, other.ticket.id, r0)).toBeNull();
    // A triage run on the same ticket.
    const [triage] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
      agentId: s.agentId, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twk-tri-${randomUUID()}`,
      modeAtStart: 'shadow', policySnapshot: {}, profile: 'triage', ticketId: s.ticket.id, status: 'completed',
    } as never).returning({ id: aiAgentRuns.id }));
    expect(await read(s.org.id, s.ticket.id, triage!.id)).toBeNull();

    const list = await withDbAccessContext(asOrg(s), () => listTicketWorkRuns({ orgId: s.org.id, ticketId: s.ticket.id, caller: UNRESTRICTED }));
    expect(list.map((r) => r.id)).toEqual([r0]);
    expect(JSON.stringify(list)).not.toContain('goal');
  });

  // Strix r4813639379: the route's ticket gate checks the ticket's CURRENT
  // device. A run is read on its OWN device's site, so relinking (or clearing)
  // the ticket's device never shows a site-restricted caller a run on a device
  // outside its sites, and never hides one inside them.
  runDb('a run is read on its own device\'s site and device, whatever the ticket links now', async () => {
    const s = await scenario();
    const r0 = await seedPriorRun(s); // on d1, in s.site
    const site2 = (await createSite({ orgId: s.org.id }))!;
    const d2 = (await createDevice({ orgId: s.org.id, siteId: site2.id })).id;
    const ids = (caller: Caller) => withDbAccessContext(asOrg(s), async () =>
      (await listTicketWorkRuns({ orgId: s.org.id, ticketId: s.ticket.id, caller })).map((r) => r.id));
    const card = (caller: Caller) => withDbAccessContext(asOrg(s), () =>
      loadTicketWorkRunForTicket({ orgId: s.org.id, ticketId: s.ticket.id, runId: r0, userId: s.tech, orgCondition: undefined, caller }));
    const site2Only: Caller = { allowedSiteIds: [site2.id], allowedDeviceIds: undefined };
    const site1Only: Caller = { allowedSiteIds: [s.site.id], allowedDeviceIds: undefined };

    for (const relinkTo of [d2, null]) {
      await withSystemDbAccessContext(() => db.update(tickets).set({ deviceId: relinkTo }).where(eq(tickets.id, s.ticket.id)));
      expect(await ids(site2Only)).toEqual([]);
      expect(await card(site2Only)).toBeNull();
      expect(await ids(site1Only)).toEqual([r0]);
      expect(await card(site1Only)).toMatchObject({ id: r0 });
      expect(await ids({ allowedSiteIds: undefined, allowedDeviceIds: [d2] })).toEqual([]);
      expect(await card({ allowedSiteIds: undefined, allowedDeviceIds: [d2] })).toBeNull();
      expect(await ids({ allowedSiteIds: undefined, allowedDeviceIds: [s.d1] })).toEqual([r0]);
      expect(await ids(UNRESTRICTED)).toEqual([r0]);
    }

    // A device-less run fails closed for a site-restricted caller.
    const [deviceless] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
      agentId: s.agentId, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twk-nodev-${randomUUID()}`,
      modeAtStart: 'shadow', policySnapshot: {}, profile: 'ticket_work', ticketId: s.ticket.id, status: 'completed',
      triggerRef: { ticketId: s.ticket.id, source: 'technician' },
    } as never).returning({ id: aiAgentRuns.id }));
    expect(await ids(site1Only)).toEqual([r0]);
    expect((await ids(UNRESTRICTED)).sort()).toEqual([r0, deviceless!.id].sort());
  });
});

describe('technician retry continuation (#12388)', () => {
  runDb('Try again continues the prior run; only its pending cards expire, an approved one and the new run\'s are untouched', async () => {
    const s = await scenario();
    const r0 = await seedPriorRun(s);
    const pending = await mintCard(s, r0);
    const approved = await mintCard(s, r0, 'approved');

    const result = await launchTicketWorkRun({ orgId: s.org.id, ticketId: s.ticket.id, trigger: { kind: 'technician', userId: s.tech } });
    expect(result).toMatchObject({ launched: true });
    const runs = await ticketWorkRuns(s.ticket.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.triggerRef).toMatchObject({ source: 'technician', continuation: { fromRunId: r0, chain: 1 } });

    expect((await intentRow(pending)).approvalExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const approvedRow = await intentRow(approved);
    expect(approvedRow.status).toBe('approved');
    expect(approvedRow.approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('an executing card of the prior run keeps running through a continuation', async () => {
    const s = await scenario();
    const r0 = await seedPriorRun(s);
    const executing = await mintCard(s, r0, 'executing');
    expect(await launchTicketWorkRun({ orgId: s.org.id, ticketId: s.ticket.id, trigger: { kind: 'technician', userId: s.tech } }))
      .toMatchObject({ launched: true });
    const row = await intentRow(executing);
    expect(row.status).toBe('executing');
    expect(row.approvalExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  runDb('a continuation of a continuation stops at the chain cap', async () => {
    const s = await scenario();
    await seedPriorRun(s, 2);
    expect(await launchTicketWorkRun({ orgId: s.org.id, ticketId: s.ticket.id, trigger: { kind: 'technician', userId: s.tech } }))
      .toEqual({ launched: false, reason: 'ticket_run_ceiling' });
  });
});

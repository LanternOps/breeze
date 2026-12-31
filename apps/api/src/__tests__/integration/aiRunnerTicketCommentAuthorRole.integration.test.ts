import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { contacts, portalUsers, ticketComments, tickets } from '../../db/schema';
import { buildAgentRunTaskPrompt, type AgentRunPromptContext } from '../../services/aiAgents/runnerPrompt';
import { loadTicketContext } from '../../services/aiAgents/ticketContext';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

// #14028: the AI runner reads each comment's author role from the shared
// projection (`commentAuthorRoleSql`), so its labels match the console, the
// portal and Breeze Assist — including a second email contact who is a
// participant, not the requester.
async function seedOrg() {
  const admin = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [requesterUser] = await admin.insert(portalUsers).values({
    orgId: org.id, name: 'Requester', email: `${randomUUID()}@example.test`, browserAccess: 'granted',
  }).returning();
  const [requesterContact, otherContact] = await admin.insert(contacts).values([
    { orgId: org.id, name: 'Requester' }, { orgId: org.id, name: 'Copied contact' },
  ]).returning();
  return { admin, partnerId: partner.id, orgId: org.id, requesterUser: requesterUser!, requesterContact: requesterContact!, otherContact: otherContact! };
}

function promptFor(ticket: NonNullable<Awaited<ReturnType<typeof loadTicketContext>>>): string {
  const ctx = {
    agent: { name: 'Helpdesk Bot', kind: 'helpdesk' },
    run: { id: 'run-14028', mode: 'shadow', triggerKind: 'ticket' },
    device: null, alert: null,
    ticket: { ...ticket, comments: ticket.comments },
    anomaly: null, instructions: null, correlationGroup: null, sweep: null, narrative: null, design: null,
  } as unknown as AgentRunPromptContext;
  return buildAgentRunTaskPrompt(ctx);
}

describe('AI runner ticket context — comment author role (#14028)', () => {
  it('labels a technician, a requester via Assist, a requester via email and a copied contact by the shared projection', async () => {
    const { admin, partnerId, orgId, requesterUser, requesterContact, otherContact } = await seedOrg();
    const ticketId = randomUUID();
    await admin.insert(tickets).values({
      id: ticketId, orgId, partnerId, ticketNumber: ticketId, subject: 'Printer queue stuck',
      submittedBy: requesterUser.id, requesterContactId: requesterContact.id, source: 'email',
    });
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 12, minute));
    await admin.insert(ticketComments).values([
      { ticketId, content: 'TECH_NOTE', authorType: 'internal', createdAt: at(1) },
      { ticketId, content: 'ASSIST_REPLY', authorType: 'assist', createdAt: at(2) },
      { ticketId, content: 'EMAIL_REQUESTER', authorType: 'email', senderContactId: requesterContact.id, createdAt: at(3) },
      { ticketId, content: 'EMAIL_COPIED', authorType: 'email', senderContactId: otherContact.id, createdAt: at(4) },
    ]);

    const ticket = await withSystemDbAccessContext(() => loadTicketContext(ticketId, orgId));
    expect(ticket).not.toBeNull();
    expect(ticket!.comments.map((c) => [c.content, c.authorRole])).toEqual([
      ['TECH_NOTE', 'technician'],
      ['ASSIST_REPLY', 'requester'],
      ['EMAIL_REQUESTER', 'requester'],
      ['EMAIL_COPIED', 'participant'],
    ]);

    const prompt = promptFor(ticket!);
    expect(prompt).toMatch(/\] Technician: TECH_NOTE$/m);
    expect(prompt).toMatch(/\] Requester: ASSIST_REPLY$/m);
    expect(prompt).toMatch(/\] Requester: EMAIL_REQUESTER$/m);
    expect(prompt).toMatch(/\] Participant: EMAIL_COPIED$/m);
    // Non-identifying labels only: no contact or portal-user names.
    expect(prompt).not.toContain('Copied contact');
  });

  it('labels a technician-started request (opening message as the technician, Assist reply as the requester) and honours a stored role', async () => {
    const { admin, partnerId, orgId } = await seedOrg();
    const ticketId = randomUUID();
    await admin.insert(tickets).values({
      id: ticketId, orgId, partnerId, ticketNumber: ticketId, subject: 'Printer queue stuck', source: 'assist',
    });
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 13, minute));
    await admin.insert(ticketComments).values([
      { ticketId, content: 'OPENING', authorType: 'internal', channel: 'console', authorRole: 'technician', createdAt: at(1) },
      { ticketId, content: 'ASSIST_REPLY', authorType: 'assist', channel: 'assist', authorRole: 'requester', createdAt: at(2) },
      // A stored role wins over what author_type would derive (the
      // projection's coalesce): Assist channel, stored as a participant.
      { ticketId, content: 'STORED_PARTICIPANT', authorType: 'assist', channel: 'assist', authorRole: 'participant', createdAt: at(3) },
    ]);

    const ticket = await withSystemDbAccessContext(() => loadTicketContext(ticketId, orgId));
    expect(ticket!.comments.map((c) => [c.content, c.authorRole])).toEqual([
      ['OPENING', 'technician'],
      ['ASSIST_REPLY', 'requester'],
      ['STORED_PARTICIPANT', 'participant'],
    ]);
    const prompt = promptFor(ticket!);
    expect(prompt).toMatch(/\] Technician: OPENING$/m);
    expect(prompt).toMatch(/\] Requester: ASSIST_REPLY$/m);
    expect(prompt).toMatch(/\] Participant: STORED_PARTICIPANT$/m);
  });
});

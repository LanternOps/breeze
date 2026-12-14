import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { TicketAuthorRole, TicketCommentChannel } from '@breeze/shared';
import { db, withDbAccessContext } from '../../db';
import { contacts, portalUsers, ticketComments, tickets } from '../../db/schema';
import { commentAuthorRoleSql, commentChannelSql } from '../../services/ticketCommentProvenance';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

describe('ticket comment provenance', () => {
  it('rows written before this phase derive like the table', async () => {
    const admin = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const orgId = org.id;
    const [requester, participant] = await admin.insert(portalUsers).values(
      ['Requester', 'Participant'].map(name => ({
        orgId, name, email: `${randomUUID()}@example.test`, browserAccess: 'granted' as const,
      })),
    ).returning();
    const [contact, other] = await admin.insert(contacts).values([
      { orgId, name: 'Requester' }, { orgId, name: 'Participant' },
    ]).returning();
    const ticketId = randomUUID();
    await admin.insert(tickets).values({
      id: ticketId, orgId, partnerId: partner.id, ticketNumber: ticketId, subject: 'Provenance',
      submittedBy: requester!.id, requesterContactId: contact!.id, source: 'portal',
    });

    type Fixture = [string, Partial<typeof ticketComments.$inferInsert>, TicketCommentChannel, TicketAuthorRole];
    const cases: Fixture[] = [
      ['Assist', { authorType: 'assist' }, 'assist', 'requester'],
      ['Portal owner', { authorType: 'portal', portalUserId: requester!.id }, 'portal', 'requester'],
      ['Portal guest', { authorType: 'portal', portalUserId: participant!.id }, 'portal', 'participant'],
      ['Email owner', { authorType: 'email', senderContactId: contact!.id }, 'email', 'requester'],
      ['Email guest', { authorType: 'email', senderContactId: other!.id }, 'email', 'participant'],
      ['Email portal sender', { authorType: 'email', portalUserId: requester!.id }, 'email', 'requester'],
      ['Outlook link', { authorType: 'email' }, 'email', 'participant'],
      ['AI', { authorType: 'ai_agent', isPublic: false }, 'console', 'ai_assistant'],
      ['AI origin', { authorType: 'email', originPrincipalKind: 'ai_agent', isPublic: false,
        originalAuthorKind: 'requester' }, 'console', 'ai_assistant'],
      ['System type', { authorType: 'ai_agent', commentType: 'assignment', isPublic: false }, 'console', 'system'],
      ['System author', { authorType: 'system' }, 'console', 'system'],
      ['System origin', { authorType: 'portal', originPrincipalKind: 'system' }, 'console', 'system'],
      ['Imported requester', { authorType: 'email', originalAuthorKind: 'requester' }, 'email', 'requester'],
      ['Staff', { authorType: 'internal' }, 'console', 'technician'],
      ['Stored', { authorType: 'internal', channel: 'assist', authorRole: 'participant' }, 'assist', 'participant'],
    ];
    await admin.insert(ticketComments).values(cases.map(([content, fields]) => ({ ticketId, content, ...fields })));

    const rows = await withDbAccessContext({
      scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [],
      currentPartnerId: partner.id, userId: null,
    }, async () => db.select({
      label: ticketComments.content,
      channel: commentChannelSql(ticketComments),
      role: commentAuthorRoleSql(ticketComments, tickets),
    }).from(ticketComments).innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
      .where(eq(tickets.id, ticketId)));

    expect(rows).toHaveLength(cases.length);
    for (const [label, , channel, role] of cases) {
      expect(rows).toContainEqual({ label, channel, role });
    }
  });
});

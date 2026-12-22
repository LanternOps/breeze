import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { contacts, portalUsers, ticketComments, tickets } from '../../db/schema';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { commentAuthorRoleSql } from '../../services/ticketCommentProvenance';
import { mergeTickets } from '../../services/ticketMerge';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function requester(orgId: string, name: string) {
  const admin = getTestDb();
  const [portal] = await admin.insert(portalUsers).values({
    orgId, name, email: `${randomUUID()}@example.test`, browserAccess: 'granted',
  }).returning();
  const [contact] = await admin.insert(contacts).values({ orgId, name }).returning();
  return { submittedBy: portal!.id, requesterContactId: contact!.id };
}

describe('mergeTickets comment author roles', () => {
  for (const [relationship, expected] of [['different', 'participant'], ['same', 'requester']] as const) {
    runDb(`resolves stored and legacy roles against the survivor (${relationship} requester)`, async () => {
      const admin = getTestDb();
      const partner = await createPartner();
      const user = await createUser({ partnerId: partner.id });
      const org = await createOrganization({ partnerId: partner.id });
      const ctx: DbAccessContext = {
        scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id],
        currentPartnerId: partner.id, userId: user.id,
      };
      const source = await requester(org.id, 'Source');
      const survivor = relationship === 'same' ? source : await requester(org.id, 'Survivor');
      const src = randomUUID();
      const dst = randomUUID();
      const base = { orgId: org.id, partnerId: partner.id, source: 'portal' as const };
      await admin.insert(tickets).values([
        { ...base, ...survivor, id: dst, ticketNumber: dst, internalNumber: uniqueInternalNumber(), subject: 'Survivor' },
        { ...base, ...source, id: src, ticketNumber: src, internalNumber: uniqueInternalNumber(), subject: 'Source' },
      ]);
      await admin.insert(ticketComments).values([
        { ticketId: src, content: 'Stored', authorType: 'portal', portalUserId: source.submittedBy, authorRole: 'requester' },
        { ticketId: src, content: 'Staff', authorType: 'internal', userId: user.id, authorRole: 'technician' },
        { ticketId: src, content: 'Legacy portal', authorType: 'portal', portalUserId: source.submittedBy },
        { ticketId: src, content: 'Legacy email', authorType: 'email', senderContactId: source.requesterContactId },
        { ticketId: dst, content: 'Original', authorType: 'portal', portalUserId: survivor.submittedBy, authorRole: 'requester' },
      ]);

      await withDbAccessContext(ctx, () => mergeTickets(
        { sourceTicketId: src, intoTicketId: dst },
        { kind: 'user', userId: user.id, name: 'Tess Tech' },
      ));

      const rows = await admin.select({
        content: ticketComments.content,
        stored: ticketComments.authorRole,
        role: commentAuthorRoleSql(ticketComments, tickets),
      }).from(ticketComments).innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
        .where(eq(tickets.id, dst));
      expect(rows).toContainEqual({ content: 'Stored', stored: expected, role: expected });
      expect(rows).toContainEqual({ content: 'Staff', stored: 'technician', role: 'technician' });
      expect(rows).toContainEqual({ content: 'Legacy portal', stored: null, role: expected });
      expect(rows).toContainEqual({ content: 'Legacy email', stored: null, role: expected });
      expect(rows).toContainEqual({ content: 'Original', stored: 'requester', role: 'requester' });
    }, 60_000);
  }
});

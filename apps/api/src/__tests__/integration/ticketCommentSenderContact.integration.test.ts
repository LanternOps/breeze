/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): the
 * `ticket_comments.sender_contact_id` stamp on real Postgres
 * (2027-02-11-100500-ticket-comment-sender-contact.sql).
 *
 *  - `insertEmailAuthoredComment` writes the stamp it is given.
 *  - Deleting the contact clears the stamp (ON DELETE SET NULL) and keeps the
 *    comment.
 *  - The FK refuses a stamp that names no contact.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { contacts, ticketComments, tickets } from '../../db/schema';
import { insertEmailAuthoredComment } from '../../services/inboundEmail/emailComments';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function scenario() {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const [contact] = await withSystemDbAccessContext(() =>
    db.insert(contacts).values({ orgId: org.id, email: `tcsc-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
  const [ticket] = await withSystemDbAccessContext(() => db.insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `TCSC-${randomUUID().slice(0, 12)}`,
    subject: 'Printer', source: 'email', status: 'open', requesterContactId: contact!.id,
  } as typeof tickets.$inferInsert).returning());
  return { org, contact: contact!, ticket: ticket! };
}

const commentRow = async (id: string) => {
  const [row] = await getTestDb().select().from(ticketComments).where(eq(ticketComments.id, id));
  return row;
};

describe('ticket_comments.sender_contact_id', () => {
  runDb('an emailed comment keeps the contact stamp it was written with', async () => {
    const s = await scenario();
    const { commentId } = await withSystemDbAccessContext(() => insertEmailAuthoredComment({
      ticketId: s.ticket.id, authorRole: 'participant', senderContactId: s.contact.id, authorName: 'Jane', content: 'Still broken', emitEvent: false,
    }));
    expect(await commentRow(commentId)).toMatchObject({ senderContactId: s.contact.id, authorType: 'email', isPublic: true });
  });

  runDb('an emailed comment with no stamp stores null', async () => {
    const s = await scenario();
    const { commentId } = await withSystemDbAccessContext(() => insertEmailAuthoredComment({
      ticketId: s.ticket.id, authorRole: 'participant', authorName: 'Jane', content: 'Still broken', emitEvent: false,
    }));
    expect((await commentRow(commentId))!.senderContactId).toBeNull();
  });

  runDb('deleting the contact nulls the stamp and keeps the comment', async () => {
    const s = await scenario();
    const { commentId } = await withSystemDbAccessContext(() => insertEmailAuthoredComment({
      ticketId: s.ticket.id, authorRole: 'participant', senderContactId: s.contact.id, authorName: 'Jane', content: 'Still broken', emitEvent: false,
    }));
    await withSystemDbAccessContext(async () => {
      // The ticket's own requester reference would block the delete otherwise.
      await db.update(tickets).set({ requesterContactId: null }).where(eq(tickets.id, s.ticket.id));
      await db.delete(contacts).where(eq(contacts.id, s.contact.id));
    });
    const row = await commentRow(commentId);
    expect(row).toBeDefined();
    expect(row!.senderContactId).toBeNull();
    expect(row!.content).toBe('Still broken');
  });

  runDb('a stamp that names no contact is refused by the FK', async () => {
    const s = await scenario();
    await expect(withSystemDbAccessContext(() => insertEmailAuthoredComment({
      ticketId: s.ticket.id, authorRole: 'participant', senderContactId: randomUUID(), authorName: 'Jane', content: 'x', emitEvent: false,
    }))).rejects.toThrow();
  });
});

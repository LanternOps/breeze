/**
 * The mail of an organization's tickets, for the erasure of that organization
 * (deleteTicketMailCascadeStep in tenantCascade.ts).
 *
 * `ticket_email_inbound` (the message log and review queue) and
 * `ticket_email_intake` (mail that waits to be processed) have no org_id,
 * because mail is stored before its organization is known. A message belongs to
 * an organization by one of these links:
 *
 *  1. `ticket_email_inbound.ticket_id`. ON DELETE SET NULL, so the link is gone
 *     with the ticket.
 *  2. A message id in its own id, In-Reply-To or References that names a ticket:
 *     the ticket id Breeze writes into the Message-ID of its own mail
 *     (outboundThreading.ts), the ids kept on the ticket, the ledger
 *     `ticket_email_links`, or the id of a message filed on the ticket. Gone with
 *     the tickets, the ledger rows and the filed mail.
 *  3. For waiting mail, the mailbox connection it was read from. The pipeline
 *     drops such mail anyway once its connection is gone.
 *
 * Each is therefore used in the SAME transaction as the DELETE that ends it, which
 * makes an interrupted erasure harmless: either the mail is gone, or the link is
 * still there for the next run.
 *
 * Nothing else counts, such as a sender address or a ticket number in a
 * subject. Link 2 holds only for a message that names tickets of this
 * organization alone.
 */
import { sql, type SQL } from 'drizzle-orm';
import { extractRowCount } from '../db/rowCount';

/** Walk steps whose DELETE ends a link between a message and the organization. */
export const TICKET_MAIL_STEPS = ['ticket_email_links', 'ticket_mailbox_connections', 'tickets'] as const;
export type TicketMailStep = (typeof TICKET_MAIL_STEPS)[number];
export const isTicketMailStep = (table: string): table is TicketMailStep =>
  (TICKET_MAIL_STEPS as readonly string[]).includes(table);

/** What deleteTicketMail deletes. Waiting rows first: see its lock order. */
export const TICKET_MAIL_TABLES = ['ticket_email_intake', 'ticket_email_inbound'] as const;
type MailTable = (typeof TICKET_MAIL_TABLES)[number];
type Executor = { execute: (query: SQL) => Promise<unknown> };

/** `<id>` with or without the brackets, as normalizeMessageId stores it. */
const bracketed = (id: SQL): SQL => sql`CASE WHEN ${id} LIKE '<%>' THEN ${id} ELSE '<' || ${id} || '>' END`;

/** Every message id a row carries, separated by spaces. */
const MESSAGE_IDS: Record<MailTable, SQL> = {
  ticket_email_inbound: sql`concat_ws(' ', m.message_id, m.in_reply_to, m."references")`,
  ticket_email_intake: sql`concat_ws(' ', m.email->>'messageId', m.email->>'inReplyTo',
    (SELECT string_agg(r.id, ' ') FROM jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(m.email->'references') = 'array' THEN m.email->'references' ELSE '[]'::jsonb END) AS r(id)))`,
};

/** Link 2: mail on no ticket whose message ids name tickets of this organization and of no other. */
function deleteNamedMail(table: MailTable, orgId: string): SQL {
  const onNoTicket = table === 'ticket_email_inbound' ? sql`AND m.ticket_id IS NULL` : sql``;
  return sql`
    WITH partner AS (
      SELECT partner_id FROM organizations WHERE id = ${orgId}::uuid
    ), ids AS MATERIALIZED (
      SELECT m.id AS mail_id, ${bracketed(sql`k.id`)} AS message_id
        FROM ${sql.identifier(table)} m
       CROSS JOIN LATERAL regexp_split_to_table(${MESSAGE_IDS[table]}, '\\s+') AS k(id)
       WHERE m.partner_id = (SELECT partner_id FROM partner) ${onNoTicket} AND k.id <> ''
    ), named AS (
      SELECT ids.mail_id, t.org_id FROM ids JOIN tickets t
          ON t.id::text = substring(ids.message_id FROM '^<ticket-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[-@]')
       WHERE t.partner_id = (SELECT partner_id FROM partner)
      UNION
      SELECT ids.mail_id, t.org_id FROM ids JOIN tickets t ON ${bracketed(sql`t.email_thread_key`)} = ids.message_id
       WHERE t.partner_id = (SELECT partner_id FROM partner)
      UNION
      SELECT ids.mail_id, t.org_id FROM ids JOIN tickets t ON ${bracketed(sql`t.email_message_id`)} = ids.message_id
       WHERE t.partner_id = (SELECT partner_id FROM partner)
      UNION
      SELECT ids.mail_id, l.org_id FROM ids JOIN ticket_email_links l ON l.message_id = ids.message_id
       WHERE l.partner_id = (SELECT partner_id FROM partner)
      UNION
      SELECT ids.mail_id, t.org_id FROM ids JOIN ticket_email_inbound f ON ${bracketed(sql`f.message_id`)} = ids.message_id
        JOIN tickets t ON t.id = f.ticket_id
       WHERE f.partner_id = (SELECT partner_id FROM partner)
    )
    DELETE FROM ${sql.identifier(table)} m
     WHERE m.id IN (SELECT mail_id FROM named GROUP BY mail_id HAVING bool_and(org_id = ${orgId}::uuid)) ${onNoTicket}`;
}

/**
 * Delete the mail whose link the walk step on `step` is about to end. Runs in that
 * step's transaction, before its DELETE. Returns the rows deleted per table.
 *
 * Lock order: waiting row, unfiled message, tickets, organization, filed message.
 * That is the order of the writers it meets: the mail worker (waiting row, ticket,
 * then rows that refer to the organization) and the conversion of a review queue
 * row (message, then a new ticket in the organization). The second pass breaks it
 * for rows that came in between; the caller tries again if that ends in a deadlock.
 */
export async function deleteTicketMail(tx: Executor, step: TicketMailStep, orgId: string): Promise<Record<MailTable, number>> {
  const deleted: Record<MailTable, number> = { ticket_email_inbound: 0, ticket_email_intake: 0 };
  if (step === 'ticket_mailbox_connections') {
    deleted.ticket_email_intake += extractRowCount(await tx.execute(sql`
      DELETE FROM ticket_email_intake
       WHERE mailbox_generation->>'connectionId' IN (SELECT id::text FROM ticket_mailbox_connections WHERE org_id = ${orgId}::uuid)`));
    return deleted;
  }
  const deleteUnfiled = async () => {
    for (const table of TICKET_MAIL_TABLES) {
      deleted[table] += extractRowCount(await tx.execute(deleteNamedMail(table, orgId)));
    }
  };
  await deleteUnfiled();
  if (step === 'tickets') {
    // A message that is being filed right now holds a key lock on its ticket, and a
    // new ticket holds one on the organization. Waiting for both, and keeping new
    // ones out until the commit, leaves none that the last DELETE cannot see. The
    // tickets are locked twice: the second time for those made before the
    // organization was locked.
    const lockTickets = sql`SELECT count(*) FROM (SELECT 1 FROM tickets WHERE org_id = ${orgId}::uuid ORDER BY id FOR UPDATE) AS locked`;
    await tx.execute(lockTickets);
    await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${orgId}::uuid FOR UPDATE`);
    await tx.execute(lockTickets);
    // Unfiled mail takes neither lock and may have come in during the wait.
    await deleteUnfiled();
    deleted.ticket_email_inbound += extractRowCount(await tx.execute(sql`
      DELETE FROM ticket_email_inbound WHERE ticket_id IN (SELECT id FROM tickets WHERE org_id = ${orgId}::uuid)`));
  }
  return deleted;
}

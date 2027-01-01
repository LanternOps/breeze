/**
 * #14084: which author role a requester's emailed reply carries, on real
 * Postgres, through the real pipeline (`processInboundEmail`), the real review
 * queue conversion (`convertEmailInbound`) and the one author projection every
 * thread reads (`commentAuthorRoleSql`).
 *
 * A ticket opened by email does not always name a login or a contact: the
 * domain may not onboard contacts, several contacts may share the address, the
 * sender may be unknown, or staff may have converted the message from the
 * review queue. Its submitter address is then the only record of who asked.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';

// Whether an acknowledgement is sent depends on mail config, not on authorship.
vi.mock('../../services/inboundEmail/autoresponder', () => ({ maybeSendAutoresponse: vi.fn() }));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  contacts, customerEmailDomains, partnerInboundDomains, partners, ticketComments, ticketEmailInbound, tickets,
} from '../../db/schema';
import { portalUsers } from '../../db/schema/portal';
import { processInboundEmail } from '../../services/inboundEmail/inboundEmailService';
import type { NormalizedInboundEmail } from '../../services/inboundEmail/types';
import { commentAuthorRoleSql } from '../../services/ticketCommentProvenance';
import { convertEmailInbound } from '../../services/ticketConfigService';
import { moveTicketOrg } from '../../services/ticketService';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const admin = () => getTestDb() as any;
const runDb = it.runIf(!!process.env.DATABASE_URL);
const suffix = () => randomUUID().slice(0, 8);

let fx: { partnerId: string; orgId: string; staffId: string; to: string; domain: string };

function mail(from: string, overrides: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail {
  return {
    provider: 'mailgun',
    providerMessageId: `<msg-${randomUUID()}@customer.test>`,
    messageId: `<mid-${randomUUID()}@customer.test>`,
    to: fx.to,
    from,
    fromName: 'Pat Morgan',
    subject: 'Printer offline',
    text: 'The printer is offline.',
    senderAuth: {
      spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, source: 'provider-stamp',
      authenticatedDomain: from.split('@')[1]!.toLowerCase(),
    },
    attachments: [],
    raw: {},
    ...overrides,
  } as NormalizedInboundEmail;
}

const ingest = (n: NormalizedInboundEmail) => withSystemDbAccessContext(() => processInboundEmail(n));

const mapDomain = (autoCreateContact: boolean, orgId = fx.orgId) => admin().insert(customerEmailDomains).values({
  partnerId: fx.partnerId, orgId, domain: fx.domain, autoCreateContact, isActive: true,
});

const addContact = async (email: string, orgId = fx.orgId, name = 'Pat Morgan') => {
  const [row] = await admin().insert(contacts).values({ orgId, email, name, createdVia: 'staff' }).returning();
  return row as typeof contacts.$inferSelect;
};

async function onlyTicket() {
  const rows = await admin().select().from(tickets).where(eq(tickets.partnerId, fx.partnerId));
  expect(rows).toHaveLength(1);
  return rows[0] as typeof tickets.$inferSelect;
}

/** Staff convert the one message waiting in the review queue, under the RLS context of the route. */
async function convertQueued(orgId = fx.orgId) {
  const queued = await admin().select({ id: ticketEmailInbound.id }).from(ticketEmailInbound)
    .where(and(eq(ticketEmailInbound.partnerId, fx.partnerId), eq(ticketEmailInbound.parseStatus, 'quarantined')));
  expect(queued).toHaveLength(1);
  await withDbAccessContext(
    { scope: 'partner', orgId: null, accessibleOrgIds: [orgId], accessiblePartnerIds: [fx.partnerId], userId: fx.staffId },
    () => convertEmailInbound(fx.partnerId, queued[0].id, orgId, { kind: 'user', userId: fx.staffId, name: 'Sam Rivera' }),
  );
  return onlyTicket();
}

/** A reply that names the ticket by its subject token and by the original message. */
const replyTo = (t: typeof tickets.$inferSelect, first: NormalizedInboundEmail, from: string, overrides: Partial<NormalizedInboundEmail> = {}) =>
  mail(from, { subject: `Re: [${t.internalNumber}] Printer offline`, text: 'Still offline.', inReplyTo: first.messageId, references: [first.messageId!], ...overrides });

/** Stored and projected role of every emailed comment, oldest first. */
async function emailRoles(ticketId: string) {
  return admin().select({ stored: ticketComments.authorRole, shown: commentAuthorRoleSql(ticketComments, tickets) })
    .from(ticketComments).innerJoin(tickets, eq(tickets.id, ticketComments.ticketId))
    .where(and(eq(ticketComments.ticketId, ticketId), eq(ticketComments.authorType, 'email')))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id)) as Promise<Array<{ stored: string; shown: string }>>;
}

/** How the pipeline disposed of one message. */
async function disposition(n: NormalizedInboundEmail) {
  const [row] = await admin().select({ status: ticketEmailInbound.parseStatus }).from(ticketEmailInbound)
    .where(eq(ticketEmailInbound.providerMessageId, n.providerMessageId));
  return row?.status;
}

const REQUESTER = { stored: 'requester', shown: 'requester' };
const PARTICIPANT = { stored: 'participant', shown: 'participant' };

beforeEach(async () => {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const staff = (await createUser({ partnerId: partner.id }))!;
  const inbound = `msp-${suffix()}.tickets.test`;
  await admin().insert(partnerInboundDomains).values({ partnerId: partner.id, domain: inbound, provider: 'mailgun', verificationStatus: 'verified' });
  fx = { partnerId: partner.id, orgId: org.id, staffId: staff.id, to: `support@${inbound}`, domain: `cust-${suffix()}.test` };
});

describe('ticket created from inbound email', () => {
  runDb('the domain onboards contacts: the reply is the requester\'s', async () => {
    await mapDomain(true);
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await onlyTicket();
    expect(t.requesterContactId).not.toBeNull();
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('the domain does not onboard contacts: the reply is still the requester\'s', async () => {
    await mapDomain(false);
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await onlyTicket();
    expect(t).toMatchObject({ requesterContactId: null, submittedBy: null, submitterEmail: `pat@${fx.domain}` });
    await ingest(replyTo(t, first, `Pat@${fx.domain.toUpperCase()}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('several contacts share the address: the reply is the requester\'s', async () => {
    await mapDomain(true);
    await addContact(`pat@${fx.domain}`);
    await addContact(`pat@${fx.domain}`, fx.orgId, 'Front desk');
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await onlyTicket();
    expect(t.requesterContactId).toBeNull();
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('an unknown sender filed in the triage organization: the reply is the requester\'s', async () => {
    await admin().update(partners).set({
      settings: { ticketing: { inbound: { enabled: true, unknownSenderMode: 'triage', defaultTriageOrgId: fx.orgId } } },
    }).where(eq(partners.id, fx.partnerId));
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await onlyTicket();
    expect(t.requesterContactId).toBeNull();
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });
});

describe('ticket converted from the review queue', () => {
  runDb('every later reply is the requester\'s, with no contact bound and no verified requester', async () => {
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    // Added while the message waits: mail of a contact known on arrival is filed without review (#15065).
    const pat = await addContact(`pat@${fx.domain}`);
    const t = await convertQueued();
    // Converting is a staff filing decision about a message nobody vouched for:
    // it neither opens the ticket to the contact's portal nor verifies them.
    expect(t).toMatchObject({ requesterContactId: null, requesterVerification: 'none' });
    await mapDomain(true);
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    await ingest(replyTo(t, first, `pat@${fx.domain}`, { text: 'Any news?' }));
    expect(await emailRoles(t.id)).toEqual([REQUESTER, REQUESTER]);
    const stamps = await admin().select({ contact: ticketComments.senderContactId }).from(ticketComments)
      .where(and(eq(ticketComments.ticketId, t.id), eq(ticketComments.authorType, 'email')));
    expect(stamps).toEqual([{ contact: pat.id }, { contact: pat.id }]);
  });

  runDb('a message held because its sender was not verified: a verified reply is the requester\'s', async () => {
    await mapDomain(false);
    const first = mail(`pat@${fx.domain}`, { senderAuth: { verified: false } as NormalizedInboundEmail['senderAuth'] });
    await ingest(first);
    const t = await convertQueued();
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });
});

/** A ticket that names nobody: converted from the review queue, then repliable by domain. */
async function convertedTicket() {
  const first = mail(`pat@${fx.domain}`);
  await ingest(first);
  const t = await convertQueued();
  await mapDomain(false);
  return { t, first };
}

describe('who is not the requester', () => {
  runDb('a copied colleague stays a participant', async () => {
    const colleague = `lee@${fx.domain}`;
    await mapDomain(false);
    const first = mail(`pat@${fx.domain}`, { raw: { from: `Pat Morgan <pat@${fx.domain}>`, Cc: `Lee <${colleague}>` } });
    await ingest(first);
    const t = await onlyTicket();
    await ingest(replyTo(t, first, colleague, { fromName: 'Pat Morgan' }));
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([PARTICIPANT, REQUESTER]);
  });

  runDb.each([
    ['a plus tag', (d: string) => `pat+x@${d}`],
    ['a different local part', (d: string) => `pаt@${d}`], // Cyrillic a
    ['a look-alike domain', (d: string) => `pat@${d}.example`],
  ])('%s is another address, even when the thread admits it', async (_name, address) => {
    const other = address(fx.domain);
    await mapDomain(false);
    const first = mail(`pat@${fx.domain}`, { raw: { from: `pat@${fx.domain}`, Cc: other } });
    await ingest(first);
    const t = await onlyTicket();
    await ingest(replyTo(t, first, other));
    expect(await emailRoles(t.id)).toEqual([PARTICIPANT]);
  });

  runDb.each(['exchange-internal', 'mailbox-domain-stamp', undefined] as const)(
    'a %s verdict admits the reply but names nobody', async (source) => {
      const { t, first } = await convertedTicket();
      await ingest(replyTo(t, first, `pat@${fx.domain}`, {
        senderAuth: { ...first.senderAuth!, source } as NormalizedInboundEmail['senderAuth'],
      }));
      expect(await emailRoles(t.id)).toEqual([PARTICIPANT]);
    });

  runDb('an unverified reply is held, not attributed', async () => {
    const { t, first } = await convertedTicket();
    const held = replyTo(t, first, `pat@${fx.domain}`, { senderAuth: { verified: false } as NormalizedInboundEmail['senderAuth'] });
    await ingest(held);
    expect(await disposition(held)).toBe('quarantined');
    expect(await emailRoles(t.id)).toEqual([]);
    // The control: the same reply, verified, is attributed.
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('partner staff whose address opened the ticket stays a technician', async () => {
    const { t, first } = await convertedTicket();
    await createUser({ partnerId: fx.partnerId, email: `pat@${fx.domain}`, withMembership: true });
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([{ stored: 'technician', shown: 'technician' }]);
  });

  runDb('a ticket that names another contact is decided by that contact, not by the address', async () => {
    const { t, first } = await convertedTicket();
    const other = await addContact(`lee@${fx.domain}`, fx.orgId, 'Lee');
    await admin().update(tickets).set({ requesterContactId: other.id }).where(eq(tickets.id, t.id));
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([PARTICIPANT]);
  });
});

describe('organization scope', () => {
  const moveTo = (ticketId: string, orgId: string) => withSystemDbAccessContext(() =>
    moveTicketOrg(ticketId, orgId, { kind: 'user', userId: fx.staffId, name: 'Sam Rivera' }));

  runDb.each(['domain', 'paused domain', 'contact', 'login'] as const)(
    'after a move, an address known only in the old organization by its %s is a participant', async (known) => {
      const target = (await createOrganization({ partnerId: fx.partnerId }))!;
      const address = `pat@${fx.domain}`;
      const first = mail(address);
      await ingest(first);
      const t = await convertQueued();
      if (known === 'domain') await mapDomain(false);
      if (known === 'contact') await addContact(address);
      if (known === 'login') await admin().insert(portalUsers).values({ browserAccess: 'granted', orgId: fx.orgId, email: address, name: 'Pat', status: 'active' });
      await admin().update(tickets).set({ emailThreadKey: first.messageId }).where(eq(tickets.id, t.id));
      await ingest(replyTo(t, first, address));
      if (known === 'paused domain') await admin().insert(customerEmailDomains).values({ partnerId: fx.partnerId, orgId: fx.orgId, domain: fx.domain, isActive: false });
      await moveTo(t.id, target.id);
      await ingest(replyTo(t, first, address, { text: 'After the move.' }));
      expect(await emailRoles(t.id)).toEqual([REQUESTER, PARTICIPANT]);
    });

  runDb('after a move, a contact in the new organization makes the address its requester again', async () => {
    const target = (await createOrganization({ partnerId: fx.partnerId }))!;
    const address = `pat@${fx.domain}`;
    const { t, first } = await convertedTicket();
    await addContact(address, target.id);
    await admin().update(tickets).set({ emailThreadKey: first.messageId }).where(eq(tickets.id, t.id));
    await moveTo(t.id, target.id);
    await ingest(replyTo(t, first, address));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('a converted sender nobody knows is the requester once the thread is established', async () => {
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await convertQueued();
    // The subject token alone still admits nobody unknown: the message waits for review.
    const tokenOnly = replyTo(t, first, `pat@${fx.domain}`, { inReplyTo: undefined, references: [] });
    await ingest(tokenOnly);
    expect(await disposition(tokenOnly)).toBe('quarantined');
    expect(await emailRoles(t.id)).toEqual([]);
    // Our first reply by email stamps the anchor the customer's client answers to.
    await admin().update(tickets).set({ emailThreadKey: `<ticket-${t.id}@tickets.test>` }).where(eq(tickets.id, t.id));
    await ingest(replyTo(t, first, `pat@${fx.domain}`, { inReplyTo: `<ticket-${t.id}@tickets.test>` }));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb('an address known in the ticket\'s organization and in another one is its requester', async () => {
    const other = (await createOrganization({ partnerId: fx.partnerId }))!;
    const { t, first } = await convertedTicket();
    await addContact(`Pat@${fx.domain}`, other.id);
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });

  runDb.each(['contact', 'login'] as const)('another partner\'s %s for the address says nothing about this ticket', async (known) => {
    const otherPartner = (await createPartner())!;
    const otherOrg = (await createOrganization({ partnerId: otherPartner.id }))!;
    if (known === 'contact') await addContact(`pat@${fx.domain}`, otherOrg.id);
    else await admin().insert(portalUsers).values({ browserAccess: 'granted', orgId: otherOrg.id, email: `pat@${fx.domain}`, name: 'Pat', status: 'active' });
    const first = mail(`pat@${fx.domain}`);
    await ingest(first);
    const t = await convertQueued();
    await admin().update(tickets).set({ emailThreadKey: first.messageId }).where(eq(tickets.id, t.id));
    await ingest(replyTo(t, first, `pat@${fx.domain}`));
    expect(await emailRoles(t.id)).toEqual([REQUESTER]);
  });
});

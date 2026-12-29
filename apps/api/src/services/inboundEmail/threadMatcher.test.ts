import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ticketEmailInbound, users } from '../../db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({ rows: vi.fn(), lock: vi.fn(), where: vi.fn(), links: vi.fn(), inbound: vi.fn(), tech: vi.fn(), tombstones: vi.fn() }));
vi.mock('../../db', () => ({
  db: {
    select: () => ({ from: (table: unknown) => ({ where: (predicate: unknown) => {
      mocks.where(predicate, table);
      // #8972: the tombstones-merged-into-the-match read has its own queue.
      const isTombstoneRead = table !== ticketEmailInbound && table !== users
        && new PgDialect().sqlToQuery(predicate as never).sql.includes('"merged_into_ticket_id" =');
      const rows = table === ticketEmailInbound ? mocks.inbound : table === users ? mocks.tech
        : isTombstoneRead ? mocks.tombstones : mocks.rows;
      const query = { then: (resolve: (value: unknown) => unknown) => rows().then(resolve), limit: rows, for: (mode: string) => { mocks.lock(mode); return query; } };
      return query;
    } }) })
  }
}));
vi.mock('../ticketEmailLinks', () => ({ findTicketIdsByMessageIds: mocks.links }));

import { findClosedTicketInPartner, findTicketInPartner, stripTicketTokens, type MatchedTicket, type SenderResolver } from './threadMatcher';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const ticket: MatchedTicket = {
  id: '33333333-3333-4333-8333-333333333333', partnerId: PARTNER, orgId: ORG,
  status: 'open', emailThreadKey: '<anchor@example.com>', internalNumber: 'T-2026-0001',
  submittedBy: 'requester', requesterContactId: 'contact', submitterEmail: 'requester@example.com'
};
const sender = (id: string, orgId = ORG): SenderResolver => ({
  portalUser: vi.fn(async () => ({ id, orgId, contactId: null, name: null })),
  domainOrg: vi.fn(async () => null)
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.mockResolvedValue([ticket]);
  mocks.links.mockResolvedValue([]);
  mocks.inbound.mockResolvedValue([]);
  mocks.tech.mockResolvedValue([]);
  mocks.tombstones.mockResolvedValue([]);
});

describe.each([
  ['live', findTicketInPartner], ['closed', findClosedTicketInPartner]
] as const)('%s header thread matching', (_name, match) => {
  it.each([
    { inReplyTo: '<anchor@example.com>' },
    { references: ['<anchor@example.com>'] }
  ])('rejects another requester using header %j', async (headers) => {
    expect(await match({ ...headers, from: 'other@example.com' }, PARTNER, sender('other'))).toBeNull();
  });

  it.each([
    { fromAddress: ' COLLEAGUE@EXAMPLE.COM ', raw: {} },
    { fromAddress: 'requester@example.com', raw: { Cc: '"Colleague, Jane" <COLLEAGUE@example.com>, other@example.com' } },
    { fromAddress: 'requester@example.com', raw: { cc: 'colleague@example.com' } },
    { fromAddress: 'requester@example.com', raw: { ccRecipients: [{ emailAddress: { address: 'colleague@example.com' } }] } },
  ])('accepts a prior inbound participant %j', async (prior) => {
    mocks.inbound.mockResolvedValue([prior]);
    expect(await match({ inReplyTo: '<anchor@example.com>', from: 'colleague@example.com' }, PARTNER, sender('other'))).toEqual(ticket);
    const inboundCall = mocks.where.mock.calls.find((c) => c[1] === ticketEmailInbound)!;
    const compiled = new PgDialect().sqlToQuery(inboundCall[0]);
    expect(compiled.sql).toContain('"ticket_email_inbound"."ticket_id" =');
    expect(compiled.sql).toContain('"ticket_email_inbound"."partner_id" =');
    expect(compiled.params).toEqual(expect.arrayContaining([ticket.id, PARTNER, 'matched', 'created']));
  });

  it('accepts the assigned technician replying from a mail client', async () => {
    mocks.rows.mockResolvedValue([{ ...ticket, assignedTo: 'tech-id' }]);
    mocks.tech.mockResolvedValue([{ id: 'tech-id' }]);
    expect(await match({ references: ['<anchor@example.com>'], from: 'tech@example.com' }, PARTNER, sender('other'))).toMatchObject({ id: ticket.id });
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls.at(-1)![0]);
    expect(compiled.params).toEqual(expect.arrayContaining(['tech-id', 'tech@example.com']));
  });

  it('rejects an unknown address even when other participants exist', async () => {
    mocks.inbound.mockResolvedValue([
      { fromAddress: 'known@example.com', raw: { Cc: '"other@example.com" <known@example.com>', ccRecipients: [null, {}, { emailAddress: { address: 42 } }] } },
      { fromAddress: null, raw: null },
    ]);
    expect(await match({ references: ['<anchor@example.com>'], from: 'other@example.com' }, PARTNER, sender('other'))).toBeNull();
  });

  it('does not grant participant access to an enumerable subject token', async () => {
    mocks.inbound.mockResolvedValue([{ fromAddress: 'other@example.com', raw: {} }]);
    expect(await match({ subject: 'Re: T-2026-0001', from: 'other@example.com' }, PARTNER, sender('other'))).toBeNull();
    expect(mocks.inbound).not.toHaveBeenCalled();
  });

  it('matches a bracketed customer-facing ticket_number in the subject, partner-scoped (#8965)', async () => {
    const found = await match({ subject: 'Re: [KQ04YOHZ-N] Printer is down' }, PARTNER);
    expect(found).toEqual(ticket);
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    // #8972: the token is matched on the resolved-through-merges subquery (alias t).
    expect(compiled.sql).toContain('t.ticket_number IN');
    expect(compiled.sql).toContain('"tickets"."partner_id" =');
    expect(compiled.params).toContain('KQ04YOHZ-N');
  });

  it('still matches the staff-style [T-YYYY-NNNN] subject token', async () => {
    expect(await match({ subject: 'Re: [T-2026-0001] Printer' }, PARTNER)).toEqual(ticket);
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    expect(compiled.params).toContain('T-2026-0001');
  });

  // #12865: customer mail now carries the T-number. A reply to the new
  // acknowledgement and a reply to an old one (10-character code) both thread
  // for the requester, with the partner, status and deleted guards unchanged.
  it.each([
    ['the new acknowledgement (T-number)', 'Re: [T-2026-0001] We received your request: Printer', 'T-2026-0001'],
    ['an old acknowledgement (10-character code)', 'Re: [KQ04YOHZ-N] We received your request: Printer', 'KQ04YOHZ-N'],
  ])('#12865: the requester\'s reply to %s threads onto their ticket', async (_label, subject, token) => {
    expect(await match({ subject, from: 'requester@example.com' }, PARTNER, sender('requester'))).toEqual(ticket);
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    expect(compiled.sql).toContain('t.internal_number IN');
    expect(compiled.sql).toContain('t.ticket_number IN');
    expect(compiled.sql).toContain('"tickets"."partner_id" =');
    expect(compiled.sql).toContain('"tickets"."deleted_at" is null');
    expect(compiled.sql).toMatch(/"tickets"\."status" (<>|=) \$/);
    expect(compiled.params).toEqual(expect.arrayContaining([PARTNER, 'closed', token]));
    expect(mocks.lock).toHaveBeenCalledWith('update');
  });

  // T-numbers are a per-partner sequence, so T-2026-0001 can be quoted by a
  // customer of another organization under the same partner. The token match
  // is partner-wide; the sender binding is what keeps it to the requester.
  it('#12865: another organization\'s customer quoting the T-number gets no match', async () => {
    const otherOrg = '44444444-4444-4444-8444-444444444444';
    expect(await match({ subject: 'Re: [T-2026-0001] Printer', from: 'someone@other.example' }, PARTNER,
      sender('other-org-user', otherOrg))).toBeNull();
    const emailOnly: SenderResolver = {
      portalUser: vi.fn(async () => null), domainOrg: vi.fn(async () => ({ orgId: otherOrg, autoCreateContact: false })),
    };
    expect(await match({ subject: 'Re: [T-2026-0001] Printer', from: ticket.submitterEmail }, PARTNER, emailOnly)).toBeNull();
  });

  it('ignores an unbracketed uppercase word that merely looks like a ticket_number', async () => {
    expect(await match({ subject: 'Re: ABCDEFGHIJ printer' }, PARTNER)).toBeNull();
    expect(mocks.where).not.toHaveBeenCalled();
  });

  it('locks the matched ticket before checking requester identity', async () => {
    const resolver = sender('requester');
    vi.mocked(resolver.portalUser).mockImplementation(async () => {
      expect(mocks.lock).toHaveBeenCalledWith('update');
      return { id: 'requester', orgId: ORG, contactId: null, name: null };
    });
    expect(await match({ inReplyTo: '<anchor@example.com>', from: 'requester@example.com' }, PARTNER, resolver)).toEqual(ticket);
    expect(resolver.portalUser).toHaveBeenCalledOnce();
  });

  it('rejects a historical requester whose ticket moved to another org', async () => {
    expect(await match({ inReplyTo: '<anchor@example.com>', from: ticket.submitterEmail }, PARTNER,
      sender('requester', '44444444-4444-4444-8444-444444444444'))).toBeNull();
  });

  it('accepts an email-only requester only with its current org domain binding', async () => {
    const resolver: SenderResolver = {
      portalUser: vi.fn(async () => null), domainOrg: vi.fn(async () => ({ orgId: ORG, autoCreateContact: false }))
    };
    expect(await match({ inReplyTo: '<anchor@example.com>', from: ' REQUESTER@EXAMPLE.COM ' }, PARTNER, resolver)).toEqual(ticket);
    expect(resolver.domainOrg).toHaveBeenCalledOnce();
  });

  it('also binds matches supplied by ticket email links', async () => {
    mocks.links.mockResolvedValue([ticket.id]);
    expect(await match({ references: ['<linked@example.com>'], from: 'other@example.com' }, PARTNER, sender('other'))).toBeNull();
    expect(mocks.links).toHaveBeenCalledWith(PARTNER, ['<linked@example.com>']);
  });

  it('#8972: accepts a sender bound only to a tombstone merged into the match (same org)', async () => {
    mocks.tombstones.mockResolvedValue([{ ...ticket, id: 'tomb', submittedBy: 'src-requester', requesterContactId: null, submitterEmail: 'src@example.com' }]);
    expect(await match({ subject: 'Re: [T-2026-0001]', from: 'src@example.com' }, PARTNER, sender('src-requester'))).toEqual(ticket);
  });

  it('#8972: a tombstone\'s retained inbound history makes its senders thread participants', async () => {
    mocks.tombstones.mockResolvedValue([{ ...ticket, id: 'tomb-1' }]);
    mocks.inbound.mockResolvedValue([{ fromAddress: 'colleague@example.com', raw: {} }]);
    expect(await match({ inReplyTo: '<anchor@example.com>', from: 'colleague@example.com' }, PARTNER, sender('other'))).toEqual(ticket);
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls.find((c) => c[1] === ticketEmailInbound)![0]);
    expect(compiled.params).toEqual(expect.arrayContaining([ticket.id, 'tomb-1']));
  });

  it('#8972: resolves the signal through merged_into_ticket_id before the status filter', async () => {
    await match({ inReplyTo: '<anchor@example.com>' }, PARTNER);
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    expect(compiled.sql).toContain('COALESCE(t.merged_into_ticket_id, t.id)');
  });

  it('keeps authenticated technician matching partner-scoped without locks', async () => {
    expect(await match({ inReplyTo: '<anchor@example.com>' }, PARTNER)).toEqual(ticket);
    expect(mocks.lock).not.toHaveBeenCalled();
    const compiled = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    expect(compiled.sql).toContain('"tickets"."partner_id" =');
    expect(compiled.sql).toContain('"tickets"."deleted_at" is null');
    expect(compiled.params).toContain(PARTNER);
  });
});

describe('stripTicketTokens (#8965)', () => {
  it('strips both the staff and customer ticket tokens', () => {
    expect(stripTicketTokens('Re: [KQ04YOHZ-N] Printer')).toBe('Re: Printer');
    expect(stripTicketTokens('Re: [T-2026-0001] Printer')).toBe('Re: Printer');
    expect(stripTicketTokens('Printer [lowercase1] down')).toBe('Printer [lowercase1] down');
  });
});

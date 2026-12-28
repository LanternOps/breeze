/**
 * #3258 follow-up — the Outlook add-in's confirmed requester is a CONTACT.
 *
 * The load-bearing assertion here is a NEGATIVE one: `resolveConfirmedContact`
 * must not write to `portal_users` at all. A login is minted only where portal
 * access is granted, and the add-in grants none — the orphan logins this path
 * used to create were write-only, unreachable by their own customer, and
 * undeletable once a ticket referenced them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { linkLoginToContactMock, insertSpy, selectState } = vi.hoisted(() => ({
  linkLoginToContactMock: vi.fn(),
  insertSpy: vi.fn(),
  // #11541: rows served to, and where/limit captured from, findPortalUserByEmail.
  selectState: { rows: [] as unknown[], wheres: [] as unknown[], limits: [] as number[] },
}));

vi.mock('../../db', () => ({
  db: {
    insert: (...args: unknown[]) => {
      insertSpy(...args);
      throw new Error('resolveConfirmedContact must not write to portal_users');
    },
    select: () => {
      const chain: any = {
        from: () => chain,
        where: (w: unknown) => { selectState.wheres.push(w); return chain; },
        limit: (n: number) => { selectState.limits.push(n); return Promise.resolve(selectState.rows); },
      };
      return chain;
    },
  },
}));
vi.mock('../contacts/loginLink', () => ({ linkLoginToContact: linkLoginToContactMock }));

import { PgDialect } from 'drizzle-orm/pg-core';
import { resolveConfirmedContact, findPortalUserByEmail } from './addinContacts';

const ORG_ID = '11111111-2222-4333-8444-555555555555';
const actor = { userId: 'tech-1' };

beforeEach(() => {
  vi.clearAllMocks();
  selectState.rows = [];
  selectState.wheres = [];
  selectState.limits = [];
});

describe('resolveConfirmedContact', () => {
  it('resolves the CONTACT for the org and never mints a login', async () => {
    linkLoginToContactMock.mockResolvedValueOnce({ contactId: 'ct-1', outcome: 'created' });

    const result = await resolveConfirmedContact(ORG_ID, { email: 'New.Person@acme.com', name: 'New Person' }, actor);

    expect(result).toEqual({ contactId: 'ct-1', outcome: 'created' });
    expect(insertSpy).not.toHaveBeenCalled();
    expect(linkLoginToContactMock).toHaveBeenCalledWith(
      expect.anything(),
      // The org comes from the CALLER (already reachability-checked by the
      // route), never re-derived from the address — that is what keeps the link
      // inside one tenant.
      { orgId: ORG_ID, email: 'New.Person@acme.com', name: 'New Person', actor, createdVia: 'staff', roles: [], unionRoles: [] },
    );
  });

  it('grants NO role and unions nothing onto an existing contact', async () => {
    // S4: the add-in hands out no portal access, and `tickets:write` must not
    // imply mutating the customer's contact record. Inbound email uses [] for
    // the same reason.
    linkLoginToContactMock.mockResolvedValueOnce({ contactId: 'ct-1', outcome: 'linked' });
    await resolveConfirmedContact(ORG_ID, { email: 'a@b.com' }, actor);
    expect(linkLoginToContactMock.mock.calls[0]![1]).toMatchObject({ roles: [], unionRoles: [] });
  });

  it('passes the technician through as the acting user', async () => {
    // A technician-confirmed action, not an ingest side effect: the person who
    // confirmed it is `contacts.created_by`.
    linkLoginToContactMock.mockResolvedValueOnce({ contactId: 'ct-1', outcome: 'linked' });
    await resolveConfirmedContact(ORG_ID, { email: 'a@b.com' }, { userId: 'tech-9' });
    expect(linkLoginToContactMock.mock.calls[0]![1]).toMatchObject({ actor: { userId: 'tech-9' } });
  });

  it('normalises an absent name to null rather than undefined', async () => {
    linkLoginToContactMock.mockResolvedValueOnce({ contactId: null, outcome: 'ambiguous' });
    const result = await resolveConfirmedContact(ORG_ID, { email: 'support@acme.com' }, actor);
    expect(linkLoginToContactMock.mock.calls[0]![1]).toMatchObject({ name: null });
    // A shared mailbox surfaces as an unlinked outcome, not a thrown error —
    // the ticket is still worth creating.
    expect(result).toEqual({ contactId: null, outcome: 'ambiguous' });
  });
});

describe('findPortalUserByEmail (#11541)', () => {
  it('matches the stored address case-insensitively, scoped to the org', async () => {
    selectState.rows = [{ id: 'pu-1', name: 'Ada' }];
    expect(await findPortalUserByEmail(ORG_ID, '  Ada@Acme.COM ')).toEqual({ id: 'pu-1', name: 'Ada' });
    const q = new PgDialect().sqlToQuery(selectState.wheres[0] as never);
    expect(q.sql).toContain('"portal_users"."org_id" = $1');
    expect(q.sql).toContain('lower("portal_users"."email") = $2');
    expect(q.params).toEqual([ORG_ID, 'ada@acme.com']);
    // Probes for a second row so a case-only duplicate is visible.
    expect(selectState.limits).toEqual([2]);
  });

  it('returns null when two logins in the org differ only by case (fail closed)', async () => {
    selectState.rows = [{ id: 'pu-1', name: 'Ada' }, { id: 'pu-2', name: 'ADA' }];
    expect(await findPortalUserByEmail(ORG_ID, 'ada@acme.com')).toBeNull();
  });

  it('returns null for an unknown sender', async () => {
    expect(await findPortalUserByEmail(ORG_ID, 'nobody@acme.com')).toBeNull();
  });
});

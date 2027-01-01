/**
 * The approval request mail against real Postgres: who counts as able to sign
 * in is a query on portal_users, which a faked database cannot prove.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { portalBranding, portalUserIdentities, portalUsers } from '../../db/schema';
import { collectApprovalRequested } from '../../jobs/ticketApprovalNotify';
import { acquirePendingRequest } from '../../services/ticketApproval/requests';
import { addContact, ctx, readRequest, seedApprovalFixture } from './ticketApprovalFixtures';

const HINT = 'You don&#39;t need a portal account to answer. Call 555 0100 or write to help@example.com';

describe.runIf(!!process.env.DATABASE_URL)('approval request mail', () => {
  it('asks only approvers with a working login of this organization to sign in', async () => {
    const f = await seedApprovalFixture();
    const login = (email: string, over: Partial<typeof portalUsers.$inferInsert> = {}) =>
      ({ orgId: f.orgId, email, name: 'Portal person', status: 'active', browserAccess: 'granted' as const, passwordHash: 'x', ...over });
    await withSystemDbAccessContext(async () => {
      await db.insert(portalBranding).values({ orgId: f.orgId, supportPhone: '555 0100', supportEmail: 'help@example.com' });
      await db.insert(portalUsers).values([
        login('Login@Example.com'),
        login('invited@example.com', { status: 'invited' }),
        login('addin@example.com', { browserAccess: 'none' }),
        login('elsewhere@example.com', { orgId: f.otherOrgId }),
        // Made by inbound email before logins had a setup step: active, but no way to sign in.
        login('nocredential@example.com', { passwordHash: null }),
      ]);
      const sso = await db.insert(portalUsers).values([
        login('sso@example.com', { passwordHash: null, authMethod: 'entra' }),
        login('ssooff@example.com', { passwordHash: null, authMethod: 'entra' }),
      ]).returning({ id: portalUsers.id, email: portalUsers.email });
      await db.insert(portalUserIdentities).values(sso.map(({ id, email }) => ({
        orgId: f.orgId, portalUserId: id, provider: 'google' as const, issuer: 'https://accounts.google.com', subject: id, linkedVia: 'msp' as const,
        ...(email === 'ssooff@example.com' ? { disabledAt: new Date(), disabledReason: 'msp' as const, disabledBlockers: ['msp' as const] } : {}),
      })));
    });
    const approvers = ['login', 'sso', 'ssooff', 'nocredential', 'invited', 'addin', 'elsewhere', 'nobody'].map((n) => `${n}@example.com`);
    for (const email of approvers) await addContact(f, email, [{ role: 'billing' }]);

    const { requestId } = await withDbAccessContext(ctx(f), () => db.transaction((tx) => acquirePendingRequest(tx as never, {
      ticketId: f.ticketId, orgId: f.orgId, trigger: 'budget', enforcement: 'soft', ttlHours: 72, currencyCode: 'USD',
    })));
    const { revision } = await readRequest(requestId);
    const { emails } = await withSystemDbAccessContext(() => collectApprovalRequested({
      type: 'ticket.approval_requested', ticketId: f.ticketId, orgId: f.orgId, partnerId: f.partnerId, actorUserId: null,
      payload: { requestId, trigger: 'budget', revision, created: true },
    } as Parameters<typeof collectApprovalRequested>[0]));

    expect(emails.map((m) => m.to).sort()).toEqual([...approvers].sort());
    expect(emails.filter((m) => m.html.includes(`/approvals#${requestId}`)).map((m) => m.to)).toEqual(approvers.slice(0, 2));
    expect(emails.filter((m) => m.html.includes(HINT)).map((m) => m.to).sort()).toEqual(approvers.slice(2).sort());
  });
});

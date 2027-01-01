/**
 * The approval request mail against real Postgres: who counts as able to sign
 * in is a query on portal_users, which a faked database cannot prove.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const policyRead = vi.hoisted(() => ({ calls: 0, before: null as null | (() => Promise<unknown>) }));
vi.mock('../../services/portalAccessPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/portalAccessPolicy')>();
  return { ...actual, resolvePortalAccessPolicy: async (orgId: string) => {
    policyRead.calls += 1;
    await policyRead.before?.();
    return actual.resolvePortalAccessPolicy(orgId);
  } };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { clientAiTenantMappings, portalAccessPolicies, portalBranding, portalUserIdentities, portalUsers } from '../../db/schema';
import { collectApprovalRequested } from '../../jobs/ticketApprovalNotify';
import { __testOnly } from '../../services/portalAccessPolicy';
import { acquirePendingRequest } from '../../services/ticketApproval/requests';
import { addContact, ctx, readRequest, seedApprovalFixture } from './ticketApprovalFixtures';

const HINT = 'You don&#39;t need a portal account to answer. Call 555 0100 or write to help@example.com';

type Fixture = Awaited<ReturnType<typeof seedApprovalFixture>>;
type Login = Partial<typeof portalUsers.$inferInsert> & { email: string };
type Policy = Partial<typeof portalAccessPolicies.$inferInsert>;

/** Opens a real request for the fixture's ticket and returns its mails. */
async function requestMails(f: Fixture) {
  const { requestId } = await withDbAccessContext(ctx(f), () => db.transaction((tx) => acquirePendingRequest(tx as never, {
    ticketId: f.ticketId, orgId: f.orgId, trigger: 'budget', enforcement: 'soft', ttlHours: 72, currencyCode: 'USD',
  })));
  const { revision } = await readRequest(requestId);
  const { emails } = await withSystemDbAccessContext(() => collectApprovalRequested({
    type: 'ticket.approval_requested', ticketId: f.ticketId, orgId: f.orgId, partnerId: f.partnerId, actorUserId: null,
    payload: { requestId, trigger: 'budget', revision, created: true },
  } as Parameters<typeof collectApprovalRequested>[0]));
  return { requestId, emails };
}

const identityOf = (f: Fixture, portalUserId: string, provider: 'entra' | 'google', tenantId: string) => ({
  orgId: f.orgId, portalUserId, provider, subject: portalUserId, linkedVia: 'msp' as const,
  issuer: provider === 'entra' ? `https://login.microsoftonline.com/${tenantId}/v2.0` : 'https://accounts.google.com',
  entraTenantId: provider === 'entra' ? tenantId : null,
});

beforeEach(() => {
  __testOnly.setCapabilities({ entra: true, google: true, selfRegistration: false });
  policyRead.calls = 0;
  policyRead.before = null;
});
afterEach(() => __testOnly.setCapabilities(null));

describe.runIf(!!process.env.DATABASE_URL)('approval request mail', () => {
  it('asks only approvers with a working login of this organization to sign in', async () => {
    const f = await seedApprovalFixture();
    const tenantId = randomUUID();
    const addLogins = (rows: Login[]) => db.insert(portalUsers).values(rows.map((row) =>
      ({ orgId: f.orgId, name: 'Portal person', status: 'active', browserAccess: 'granted' as const, passwordHash: 'x', ...row })))
      .returning({ id: portalUsers.id, email: portalUsers.email });
    await withSystemDbAccessContext(async () => {
      await db.insert(portalBranding).values({ orgId: f.orgId, supportPhone: '555 0100', supportEmail: 'help@example.com' });
      await addLogins([
        { email: 'Login@Example.com' },
        { email: 'invited@example.com', status: 'invited' },
        { email: 'addin@example.com', browserAccess: 'none' },
        { email: 'elsewhere@example.com', orgId: f.otherOrgId },
        // Made by inbound email before logins had a setup step: active, but no way to sign in.
        { email: 'nocredential@example.com', passwordHash: null },
      ]);
      const sso = await addLogins([
        { email: 'sso@example.com', passwordHash: null, authMethod: 'entra' },
        { email: 'ssooff@example.com', passwordHash: null, authMethod: 'entra' },
      ]);
      await db.insert(clientAiTenantMappings).values({ orgId: f.orgId, entraTenantId: tenantId, provenAt: new Date(), provenVia: 'proof_run',
        provenEvidence: { via: 'proof_run', adminOid: randomUUID(), runId: randomUUID() } });
      await db.insert(portalAccessPolicies).values({ orgId: f.orgId, entraEnabled: true });
      await db.insert(portalUserIdentities).values(sso.map(({ id, email }) => ({
        ...identityOf(f, id, 'entra', tenantId),
        ...(email === 'ssooff@example.com' ? { disabledAt: new Date(), disabledReason: 'msp' as const, disabledBlockers: ['msp' as const] } : {}),
      })));
    });
    const approvers = ['login', 'sso', 'ssooff', 'nocredential', 'invited', 'addin', 'elsewhere', 'nobody'].map((n) => `${n}@example.com`);
    for (const email of approvers) await addContact(f, email, [{ role: 'billing' }]);

    const { requestId, emails } = await requestMails(f);
    // Eight approvers, one read.
    expect(policyRead.calls).toBe(1);
    expect(emails.map((m) => m.to).sort()).toEqual([...approvers].sort());
    expect(emails.filter((m) => m.html.includes(`/approvals#${requestId}`)).map((m) => m.to)).toEqual(approvers.slice(0, 2));
    expect(emails.filter((m) => m.html.includes(HINT)).map((m) => m.to).sort()).toEqual(approvers.slice(2).sort());
  });

  /** One approver `who@example.com`, and how the organization lets people sign in (Microsoft is set up everywhere). */
  async function approverMail(o: { policy: Policy; account?: Partial<Login>; identity?: 'entra' | 'google' }) {
    const f = await seedApprovalFixture();
    const tenantId = randomUUID();
    await withSystemDbAccessContext(async () => {
      await db.insert(portalBranding).values({ orgId: f.orgId, supportPhone: '555 0100', supportEmail: 'help@example.com' });
      await db.insert(clientAiTenantMappings).values({ orgId: f.orgId, entraTenantId: tenantId, provenAt: new Date(), provenVia: 'proof_run',
        provenEvidence: { via: 'proof_run', adminOid: randomUUID(), runId: randomUUID() } });
      await db.insert(portalAccessPolicies).values({ orgId: f.orgId, ...o.policy });
      if (!o.account) return;
      const [user] = await db.insert(portalUsers).values({
        orgId: f.orgId, email: 'who@example.com', name: 'Portal person', status: 'active', browserAccess: 'granted', passwordHash: null, ...o.account,
      }).returning({ id: portalUsers.id });
      if (o.identity) await db.insert(portalUserIdentities).values(identityOf(f, user!.id, o.identity, tenantId));
    });
    await addContact(f, 'who@example.com', [{ role: 'billing' }]);
    const { requestId, emails } = await requestMails(f);
    expect(emails.map((m) => m.to)).toEqual(['who@example.com']);
    const { html } = emails[0]!;
    return { html, button: html.includes(`/approvals#${requestId}`), contact: /call 555 0100 or write to help@example\.com/i.test(html) };
  }
  const password = { passwordHash: 'x' };
  const ssoOnly: Policy = { entraEnabled: true, passwordMode: 'sso_only' };
  const LOGIN = { button: true, contact: false };
  const CONTACT = { button: false, contact: true };
  const BOTH = { button: true, contact: true };

  it.each<[string, Parameters<typeof approverMail>[0], typeof LOGIN]>([
    ['a password, where passwords are allowed', { policy: {}, account: password }, LOGIN],
    ['only a password, where only Microsoft is allowed', { policy: ssoOnly, account: password }, CONTACT],
    ['only a password, where only Microsoft is allowed and new people get in at once', { policy: { ...ssoOnly, ssoNewPersonMode: 'instant' }, account: password }, CONTACT],
    ['a linked Microsoft account, where Microsoft is allowed', { policy: ssoOnly, account: { authMethod: 'entra' }, identity: 'entra' }, LOGIN],
    ['a linked Google account, where Google is switched off', { policy: { entraEnabled: true, googleEnabled: false }, account: { authMethod: 'google' }, identity: 'google' }, CONTACT],
    ['an Office add-in account, where new people get in at once', { policy: { entraEnabled: true, ssoNewPersonMode: 'instant' }, account: { authMethod: 'entra', browserAccess: 'none' }, identity: 'entra' }, LOGIN],
    ['an Office add-in account, where new people wait for approval', { policy: { entraEnabled: true, ssoNewPersonMode: 'approval' }, account: { authMethod: 'entra', browserAccess: 'none' }, identity: 'entra' }, CONTACT],
    ['no account, where new people get in at once', { policy: { entraEnabled: true, ssoNewPersonMode: 'instant' } }, BOTH],
    ['no account, where new people wait for approval', { policy: { entraEnabled: true, ssoNewPersonMode: 'approval' } }, CONTACT],
    ['no account, where no provider is allowed', { policy: { ssoNewPersonMode: 'instant' } }, CONTACT],
  ])('%s', async (_name, setup, expected) => {
    const { html, ...got } = await approverMail(setup);
    expect(got).toEqual(expected);
    if (!got.button) expect(html).not.toMatch(/sign in/i);
    expect(html.includes('Sign in with your work account')).toBe(got.button && got.contact);
  });

  it('a failed read of the sign-in settings sends both ways to answer', async () => {
    // A real SQL error: the transaction of the job must survive it.
    policyRead.before = () => db.execute(sql`select 1 from no_such_table`);
    const { html, ...got } = await approverMail({ policy: {}, account: password });
    expect(got).toEqual(BOTH);
    expect(html).not.toContain('work account');
  });
});

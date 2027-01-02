/**
 * What staff see of an invitation's mail in the lists where invitations are:
 * GET /users and GET /organizations/:id/portal-users.
 */
import './setup';

const transport = vi.hoisted(() => ({ error: null as Error | null, configured: true }));
vi.mock('../../services/email', async (importOriginal) => {
  const send = async () => { if (transport.error) throw transport.error; };
  return {
    ...(await importOriginal<typeof import('../../services/email')>()),
    getEmailService: () => (transport.configured ? { sendInvite: send, sendPortalInvite: send } : null),
  };
});

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import { mailLinks, portalUsers, users } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { registerOrgPortalUsersRoutes } from '../../routes/orgPortalUsers';
import { userRoutes } from '../../routes/users';
import { EmailTransportError } from '../../services/email';
import { createAccessToken } from '../../services/jwt';
import { withInviteMail } from '../../services/mailLinks/inviteMailState';
import { createMailLink } from '../../services/mailLinks/store';
import { sweepMailLinks } from '../../services/mailLinks/sweep';
import { createUser, setupTestEnvironment } from './db-utils';
import { runMailLinkJobs } from './mailLinkJobs';
import { getTestDb } from './setup';

const app = new Hono();
app.route('/users', userRoutes);
const mspApp = new Hono();
mspApp.use('*', authMiddleware);
registerOrgPortalUsersRoutes(mspApp);

async function staff() {
  const env = await setupTestEnvironment({
    scope: 'partner',
    userOptions: { mfaEnabled: true },
    rolePermissions: [
      { resource: 'users', action: 'invite' }, { resource: 'users', action: 'read' },
      { resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' },
    ],
  });
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null,
    partnerId: env.partner.id, scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const org = `/organizations/${env.organization.id}/portal-users`;
  const list = async (target: Hono, path: string, email: string) => {
    const res = await target.request(path, { headers });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: Array<{ email: string; inviteMail: string | null }> }).data.find((row) => row.email === email);
  };
  return {
    env,
    inviteUser: (email: string) => app.request('/users/invite', {
      method: 'POST', headers, body: JSON.stringify({ email, name: 'Invitee', roleId: env.role.id, orgAccess: 'none' }),
    }),
    invitePortal: (email: string) => mspApp.request(`${org}/invite`, { method: 'POST', headers, body: JSON.stringify({ email }) }),
    userMail: async (email: string) => (await list(app, '/users', email))?.inviteMail,
    portalMail: async (email: string) => (await list(mspApp, org, email))?.inviteMail,
  };
}

beforeEach(() => { transport.error = null; transport.configured = true; });

describe('the staff user list', () => {
  it('says whether the invitation mail went out, for open invitations only', async () => {
    const s = await staff();
    expect((await s.inviteUser('sent@example.com')).status).toBe(201);
    transport.error = new Error('mail server away');
    expect((await s.inviteUser('failed@example.com')).status).toBe(201);
    transport.configured = false;
    await s.inviteUser('unconfigured@example.com');

    expect(await s.userMail('sent@example.com')).toBe('sent');
    expect(await s.userMail('failed@example.com')).toBe('not_sent');
    expect(await s.userMail('unconfigured@example.com')).toBe('not_sent');
    expect(await s.userMail(s.env.user.email)).toBeNull();

    await getTestDb().update(users).set({ status: 'active' }).where(eq(users.email, 'failed@example.com'));
    expect(await s.userMail('failed@example.com')).toBeNull();
  });

  it('follows the newest invitation, and still says so when its link has expired', async () => {
    const s = await staff();
    transport.error = new Error('mail server away');
    await s.inviteUser('again@example.com');
    await getTestDb().update(mailLinks).set({ expiresAt: new Date(Date.now() - 60_000) });
    await sweepMailLinks();
    expect(await s.userMail('again@example.com')).toBe('not_sent');

    transport.error = null;
    const [user] = await getTestDb().select().from(users).where(eq(users.email, 'again@example.com'));
    const { issueStaffInviteGrant } = await import('../../services/staffInviteGrant');
    const { settleMail } = await import('../../services/mailLinks');
    const { claim } = await issueStaffInviteGrant(user!.id, { scope: { scope: 'partner', partnerId: s.env.partner.id } });
    expect(await s.userMail('again@example.com')).toBe('pending');
    await settleMail(claim, { kind: 'sent' });
    expect(await s.userMail('again@example.com')).toBe('sent');
  });

  it('says nothing for an invitation of the previous version, whose mail nobody recorded', async () => {
    const s = await staff();
    await s.inviteUser('older@example.com');
    await getTestDb().delete(mailLinks);
    expect(await s.userMail('older@example.com')).toBeNull();
  });
});

describe('the portal user list', () => {
  it('says that a failed mail is tried again, and then that it did not go out', async () => {
    const s = await staff();
    await s.invitePortal('ok@example.com');
    expect(await s.portalMail('ok@example.com')).toBe('sent');

    transport.error = new Error('socket hang up');
    await s.invitePortal('later@example.com');
    expect(await s.portalMail('later@example.com')).toBe('pending');
    await getTestDb().execute(sql`UPDATE mail_links SET mail_until = now() - interval '1 second' WHERE mail_state = 'waiting'`);
    await sweepMailLinks();
    expect(await s.portalMail('later@example.com')).toBe('not_sent');

    transport.error = new EmailTransportError('no such mailbox', { transport: 'smtp', smtpResponseCode: 550 });
    await s.invitePortal('nobody@example.com');
    expect(await s.portalMail('nobody@example.com')).toBe('not_sent');

    // A newer invitation counts, although the older link still works too.
    transport.error = null;
    await s.invitePortal('nobody@example.com');
    expect(await s.portalMail('nobody@example.com')).toBe('sent');

    await getTestDb().update(portalUsers).set({ status: 'active' }).where(eq(portalUsers.email, 'nobody@example.com'));
    expect(await s.portalMail('nobody@example.com')).toBeNull();
  });

  it('says that the mail did not go out when the second try found that the invitation no longer holds', async () => {
    const s = await staff();
    transport.error = new Error('socket hang up');
    await s.invitePortal('moved@example.com');
    await getTestDb().execute(sql`
      UPDATE mail_links SET mail_not_before = now() - interval '1 second' WHERE mail_state = 'waiting'`);
    await getTestDb().update(portalUsers).set({ authEpoch: sql`auth_epoch + 1` }).where(eq(portalUsers.email, 'moved@example.com'));
    transport.error = null;
    await runMailLinkJobs();
    expect(await s.portalMail('moved@example.com')).toBe('not_sent');
  });
});

describe('the state of an invitation mail', () => {
  it.each(['staff_invite', 'portal_invite'] as const)('is read on the connection the request holds (%s)', async (purpose) => {
    const { env } = await staff();
    const context = {
      scope: 'partner' as const, orgId: null, userId: env.user.id,
      accessibleOrgIds: [env.organization.id], accessiblePartnerIds: [env.partner.id],
    };
    const status = 'invited';
    await withDbAccessContext(context, async () => {
      const id = purpose === 'staff_invite'
        ? (await createUser({ partnerId: env.partner.id, status })).id
        : (await getTestDb().insert(portalUsers).values({ orgId: env.organization.id, email: 'held@example.com', authMethod: 'password', browserAccess: 'granted', status }).returning({ id: portalUsers.id }))[0]!.id;
      await createMailLink({
        subject: purpose === 'staff_invite' ? { purpose, userId: id } : { purpose, portalUserId: id },
        claims: {}, token: randomUUID(), delivery: 'mail',
      });
      // Not committed: only the request's own connection sees it.
      expect(await withInviteMail(purpose, [{ id, status }])).toEqual([{ id, status, inviteMail: 'pending' }]);
      expect(await db.select().from(mailLinks)).toEqual([]);
    });
  });
});

/**
 * The staff invitation mail: who sends it, in whose name, and the link. The invite
 * and resend routes send it themselves, so that they can hand the link over when
 * no mail left; `staffInviteMail` sends it again when their process died first.
 */
import { and, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { organizations, organizationUsers, partners, partnerUsers, users } from '../db/schema';
import { partnerEmailCustomFromSettings, type PartnerEmailCustom } from './emailTemplates/renderPartnerEmail';
import type { EmailService, MailLinkHandler } from './mailLinks/deliver';
import { MailTakenOverError } from './mailLinks/errors';
import { attachToken } from './mailLinks/store';
import { STAFF_INVITE_GRANT_TTL_SECONDS, type StaffInviteMailContext } from './staffInviteGrant';

export function buildInviteUrl(inviteToken: string): string {
  const appBaseUrl = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  return `${appBaseUrl}/accept-invite?token=${encodeURIComponent(inviteToken)}`;
}

type InviteScope = StaffInviteMailContext['scope'];

async function resolveInviteOrgName(scope: InviteScope): Promise<string | undefined> {
  if (scope.scope !== 'organization') return undefined;
  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, scope.orgId))
    .limit(1);
  return org?.name || undefined;
}

/**
 * The partner that owns the invite's scope: its name brands the email footer and
 * its saved `staff_invite` override (if any) replaces the default copy (#7468).
 * Best-effort: a lookup failure sends the default Breeze-branded email rather
 * than blocking the invite.
 */
async function resolveInvitePartnerBranding(scope: InviteScope): Promise<{ partnerName?: string; custom: PartnerEmailCustom | null }> {
  try {
    let partnerId: string | null = null;
    if (scope.scope === 'partner') {
      partnerId = scope.partnerId;
    } else {
      // Savepoint so a failed lookup rolls back and the held transaction survives (#11203).
      const [org] = await withDbTransaction(async () => db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, scope.orgId))
        .limit(1));
      partnerId = org?.partnerId ?? null;
    }
    if (!partnerId) return { custom: null };
    // `partners` is forced-RLS and an org-scoped session has no accessible
    // partners, so read it in system context. Safe: the id is derived from the
    // verified auth scope of the invite, never from request input.
    const [partner] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ name: partners.name, settings: partners.settings })
          .from(partners)
          .where(eq(partners.id, partnerId))
          .limit(1),
      ),
    );
    return {
      partnerName: partner?.name || undefined,
      custom: partnerEmailCustomFromSettings(partner?.settings, 'staff_invite'),
    };
  } catch (error) {
    console.error(
      `[staff-invite] Failed to resolve partner branding for the staff invite email (scope=${scope.scope}); sending the default Breeze template:`,
      error,
    );
    return { custom: null };
  }
}

/** Everything the invitation mail needs. Runs in the caller's database context. */
export async function composeStaffInvite(
  { scope, inviterName }: StaffInviteMailContext,
  invitee: { email: string; name: string },
  inviteToken: string,
): Promise<Parameters<EmailService['sendInvite']>[0]> {
  const orgName = await resolveInviteOrgName(scope);
  const { partnerName, custom } = await resolveInvitePartnerBranding(scope);
  return {
    to: invitee.email,
    name: invitee.name,
    inviterName,
    orgName,
    inviteUrl: buildInviteUrl(inviteToken),
    partnerName,
    expiresDays: Math.round(STAFF_INVITE_GRANT_TTL_SECONDS / 86400),
    custom,
  };
}

/** The account while the invitation still stands: not accepted, and still on the team it was invited to. */
async function invitedAccount(userId: string, scope: InviteScope): Promise<{ email: string; name: string } | null> {
  const [user] = await db
    .select({ email: users.email, name: users.name })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'invited')))
    .limit(1);
  if (!user) return null;
  const [membership] = scope.scope === 'partner'
    ? await db.select({ id: partnerUsers.id }).from(partnerUsers)
      .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, scope.partnerId))).limit(1)
    : await db.select({ id: organizationUsers.id }).from(organizationUsers)
      .where(and(eq(organizationUsers.userId, userId), eq(organizationUsers.orgId, scope.orgId))).limit(1);
  return membership ? user : null;
}

/** Sends an invitation again whose first sender never reported back. */
export const staffInviteMail: MailLinkHandler = async (claim, email) => {
  const userId = String(claim.payload.claims?.userId);
  const context = claim.payload.mail as unknown as StaffInviteMailContext;
  const token = nanoid(48);
  const mail = await withSystemDbAccessContext(async () => {
    const invitee = await invitedAccount(userId, context.scope);
    if (!invitee) return null;
    const composed = await composeStaffInvite(context, invitee, token);
    if (!(await attachToken(claim, token, { userId }))) throw new MailTakenOverError();
    return composed;
  });
  return mail ? { kind: 'mail', send: () => email.sendInvite(mail) } : { kind: 'ended' };
};

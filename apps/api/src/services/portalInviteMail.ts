/**
 * The customer-portal invitation mail. The invite routes send it from the request
 * (routes/orgPortalUsers.ts); `portalInviteMail` sends it again when that attempt
 * failed or its process died. Both offer what the org's policy allows at the
 * moment of sending.
 */
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { db, withDbTransaction, withSystemDbAccessContext } from '../db';
import { organizations, partners } from '../db/schema';
import { buildPortalUrl } from '../routes/portal/helpers';
import { shapePortalInvite, validatePortalCapability } from '../routes/portal/capabilityTokens';
import { partnerEmailCustomFromSettings, type PartnerEmailCustom } from './emailTemplates/renderPartnerEmail';
import type { EmailService, MailLinkHandler } from './mailLinks/deliver';
import { MailTakenOverError } from './mailLinks/errors';
import { MAIL_RETRY_MAX_SECONDS } from './mailLinks/policy';
import { attachToken } from './mailLinks/store';
import { resolveInviteSignInMethods, type InviteSignInMethods } from './portalSsoOnly';

/** What the invitation says besides the link, kept so that it can be sent again. */
export interface PortalInviteMailContext {
  orgName: string | null;
  inviterName: string | null;
  message?: string;
  /** From the inviter's VERIFIED auth context (spec §8.1); null is the platform sender. */
  partnerId: string | null;
}

async function brandingOf(orgId: string): Promise<{ partnerName?: string; custom: PartnerEmailCustom | null }> {
  try {
    // Savepoint so a failed branding read rolls back and the held transaction survives (#11203).
    return await withDbTransaction(async () => {
      const [org] = await db.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
      if (!org?.partnerId) return { custom: null };
      const [partner] = await db.select({ name: partners.name, settings: partners.settings }).from(partners).where(eq(partners.id, org.partnerId)).limit(1);
      return { partnerName: partner?.name ?? undefined, custom: partnerEmailCustomFromSettings(partner?.settings, 'portal_invite') };
    });
  } catch {
    return { custom: null };
  }
}

/** Everything the invitation mail needs. Runs in the caller's database context. */
export async function composePortalInvite(
  invite: { orgId: string; email: string },
  context: PortalInviteMailContext,
  methods: InviteSignInMethods,
  token: string,
): Promise<Parameters<EmailService['sendPortalInvite']>[0]> {
  const inviteUrl = buildPortalUrl(`/accept-invite?token=${encodeURIComponent(token)}`);
  const { partnerName, custom } = await brandingOf(invite.orgId);
  return {
    to: invite.email,
    inviteUrl,
    microsoftUrl: methods.microsoft ? `${inviteUrl}&method=microsoft` : undefined,
    googleUrl: methods.google ? `${inviteUrl}&method=google` : undefined,
    passwordAllowed: methods.password,
    orgName: context.orgName ?? undefined,
    inviterName: context.inviterName ?? undefined,
    message: context.message,
    partnerId: context.partnerId,
    partnerName,
    // Internal (#12249): staff invite, or a staff-approved access request.
    trigger: 'internal',
    custom,
  };
}

/** Sends an invitation again whose first mail did not go out, or whose sender never reported back. */
export const portalInviteMail: MailLinkHandler = async (claim, email) => {
  const invite = shapePortalInvite(claim.payload.claims);
  // Still an open invitation of the same account, address, organization and generation?
  // (The sign-in method does not matter here: the mail offers what is allowed now.)
  if (!invite) return { kind: 'ended' };
  const check = await validatePortalCapability('invite', invite, { requirePasswordMethod: false });
  if (!check.ok) {
    // Everything but the organization is in order, and it may become active again.
    // An earlier mail may have arrived, so its link stays as it is until then.
    if (check.reason === 'org_unavailable') return { kind: 'deferred', until: new Date(Date.now() + MAIL_RETRY_MAX_SECONDS * 1000) };
    return { kind: 'ended' };
  }
  const { payload } = invite;
  const methods = await resolveInviteSignInMethods(payload.orgId);
  const token = nanoid(48);
  const mail = await withSystemDbAccessContext(async () => {
    const composed = await composePortalInvite(payload, claim.payload.mail as unknown as PortalInviteMailContext, methods, token);
    if (!(await attachToken(claim, token, { ...payload }))) throw new MailTakenOverError();
    return composed;
  });
  return { kind: 'mail', send: () => email.sendPortalInvite(mail) };
};

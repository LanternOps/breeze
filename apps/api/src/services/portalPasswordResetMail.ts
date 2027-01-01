/**
 * The mail of a portal password reset. The route decides in the request who, if
 * anybody, gets one (routes/portal/auth.ts) and stores the same kind of request
 * for every address; the link is made and mailed here.
 */
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { nanoid } from 'nanoid';
import { db, withSystemDbAccessContext } from '../db';
import { organizations, partners } from '../db/schema';
import { portalResetClaims, validatePortalCapability } from '../routes/portal/capabilityTokens';
import { buildPortalUrl } from '../routes/portal/helpers';
import type { MailLinkHandler } from './mailLinks/deliver';
import { MailTakenOverError } from './mailLinks/errors';
import { MAIL_LINK_LIFETIME_SECONDS } from './mailLinks/policy';
import { attachToken } from './mailLinks/store';

export interface PortalPasswordResetRequest {
  /** 1: `portalUserId` may reset the password at `email`. 0: nobody gets a mail, and the ids are made up. */
  send: 0 | 1;
  email: string;
  portalUserId: string;
  orgId: string;
  authEpoch: number;
  /** The visitor's page was the one of this organization; the link leads back to it. */
  orgPage: string;
}

/** What is stored for an address that gets no mail: a request of the same form. */
export const noPortalPasswordReset = (email: string, orgPage: string): PortalPasswordResetRequest =>
  ({ send: 0, email, portalUserId: randomUUID(), orgId: randomUUID(), authEpoch: 1, orgPage });

export const portalPasswordResetMail: MailLinkHandler = async (claim, email) => {
  const request = claim.payload.mail as unknown as PortalPasswordResetRequest;
  const claims = portalResetClaims(request);
  const token = nanoid(48);
  // The login may have changed since the request, or since the first attempt.
  const send = request.send === 1 && (await validatePortalCapability('reset', { format: 'v2', payload: claims })).ok;
  if (!(await attachToken(claim, token, { ...claims }))) throw new MailTakenOverError();
  if (!send) return { kind: 'silent' };

  // The partner that owns this customer's org is the sender (spec §8.2). It is
  // derived from the login's org, never from the request.
  const [sender] = await withSystemDbAccessContext(() =>
    db
      .select({ orgName: organizations.name, partnerId: organizations.partnerId, partnerName: partners.name })
      .from(organizations)
      .leftJoin(partners, eq(partners.id, organizations.partnerId))
      .where(eq(organizations.id, request.orgId))
      .limit(1));
  const orgQuery = request.orgPage ? `&orgId=${encodeURIComponent(request.orgPage)}` : '';
  return {
    kind: 'mail',
    send: () => email.sendPasswordReset({
      to: request.email,
      resetUrl: buildPortalUrl(`/reset-password?token=${encodeURIComponent(token)}${orgQuery}`),
      purpose: 'portal.password_reset',
      // External (#12249): anyone can ask for a reset of any address.
      trigger: 'external',
      partnerId: sender?.partnerId ?? null,
      partnerName: sender?.partnerName ?? null,
      orgName: sender?.orgName ?? null,
      expiresInMinutes: MAIL_LINK_LIFETIME_SECONDS.portal_password_reset / 60,
    }),
  };
};

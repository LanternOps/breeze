/**
 * The mail of a sign-up: the verification link, or, when the address already has
 * an account, a notice to its owner without any link. Runs where the person who
 * signed up cannot observe which of the two it was, and leaves the same row.
 */
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { users } from '../../db/schema';
import { signupOf } from '../pendingRegistration';
import type { MailLinkHandler } from './deliver';
import { MailTakenOverError } from './errors';
import { attachToken, mailCooldownUntil } from './store';

export const signupMail: MailLinkHandler = async (claim, email) => {
  const signup = signupOf(claim.payload.mail);
  if (!signup) return { kind: 'ended' };

  // >=256 bits of entropy (32 random bytes).
  const token = randomBytes(32).toString('base64url');
  const { existing, until } = await withSystemDbAccessContext(async () => {
    // The address was typed by whoever signed up, so it gets at most one of
    // these mails in five minutes. The newest sign-up is not dropped, its mail
    // waits; one that is replaced meanwhile never sends.
    const cooldown = await mailCooldownUntil(claim, signup.email);
    if (cooldown) return { existing: undefined, until: cooldown };
    const [account] = await db.select({ name: users.name }).from(users).where(eq(users.email, signup.email)).limit(1);
    if (!(await attachToken(claim, token, {}))) throw new MailTakenOverError();
    return { existing: account, until: null };
  });
  if (until) return { kind: 'deferred', until };

  if (existing) {
    // Never the link: it would lead nowhere, and it would let anybody drive a
    // verification against somebody else's mailbox.
    return { kind: 'mail', send: () => email.sendSignupAttemptOnExistingAccount({ to: signup.email, name: existing.name }) };
  }
  const appBaseUrl = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  return {
    kind: 'mail',
    send: () => email.sendVerificationEmail({
      to: signup.email,
      name: signup.name,
      verificationUrl: `${appBaseUrl}/auth/verify-email?token=${encodeURIComponent(token)}`,
      purpose: 'auth.email_verification',
    }),
  };
};

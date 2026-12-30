/**
 * The mail of a password reset asked for on the sign-in page. Runs where the
 * person who asked cannot observe it: whether the address has an account, is
 * blocked, or got a mail a moment ago changes nothing they can see, and leaves a
 * row of the same form.
 */
import { randomUUID } from 'node:crypto';
import { nanoid } from 'nanoid';
import { db, withSystemDbAccessContext } from '../../db';
import { recordFailedLogin } from '../anomalyMetrics';
import { ANONYMOUS_ACTOR_ID } from '../auditEvents';
import { createAuditLog } from '../auditService';
import { advanceUserEpochs } from '../authLifecycle';
import { getPasswordResetEligibility } from '../passwordResetEligibility';
import type { PasswordResetGrant } from '../passwordResetGrant';
import type { MailLinkHandler } from './deliver';
import { MailTakenOverError } from './errors';
import { attachToken, mailCooldownUntil } from './store';

const audit = (userId: string | undefined, result: 'success' | 'denied', details: Record<string, unknown>) =>
  createAuditLog({
    orgId: null,
    actorType: 'system',
    actorId: ANONYMOUS_ACTOR_ID,
    action: 'user.password.reset.requested',
    resourceType: 'user',
    resourceId: userId,
    details,
    result,
  });

export const passwordResetMail: MailLinkHandler = async (claim, email) => {
  const address = String(claim.payload.mail.email);
  const eligibility = await getPasswordResetEligibility(address);
  const user = eligibility.allowed && eligibility.userId && eligibility.email
    ? { id: eligibility.userId, email: eligibility.email }
    : null;

  if (!user && eligibility.reason === 'unknown_user') {
    // Expected. Counted in the log, never audited: the address has no account.
    console.warn('[auth-email] password reset requested for a non-existent account');
  } else if (!user) {
    // Blocked by policy (SSO required, tenant inactive, disabled).
    await audit(eligibility.userId, 'denied', { reason: eligibility.reason, ...(eligibility.detail ? { detail: eligibility.detail } : {}) });
    // #719: a spike of these is worth an alert; the other two are intended states.
    if (eligibility.reason === 'tenant_inactive') recordFailedLogin('reset_tenant_inactive');
  }

  const token = nanoid(48);
  const attached = await withSystemDbAccessContext(async () => {
    // At most one mail per address in five minutes, however many clients ask.
    // Only a mail that left, or is leaving, counts: a request whose process died
    // is taken over by the timer and does not block itself.
    if (await mailCooldownUntil(claim, address)) return false;
    // Nobody's claims, for a link nobody receives.
    let claims: PasswordResetGrant = { userId: randomUUID(), passwordResetEpoch: 1, email: address };
    if (user) {
      // Only the newest generation can be redeemed (routes/auth/password.ts).
      const generation = await db.transaction((tx) => advanceUserEpochs(tx, user.id, { passwordReset: true }));
      claims = { userId: user.id, passwordResetEpoch: generation.passwordResetEpoch, email: address };
    }
    // Rolls the generation back too: the link of whoever took over stays valid.
    if (!(await attachToken(claim, token, { ...claims }))) throw new MailTakenOverError();
    return true;
  });
  if (!attached) {
    console.warn('[auth-email] a password reset mail went to this address within the cooldown; nothing sent');
    return { kind: 'dropped' };
  }
  if (!user) return { kind: 'silent' };

  const appBaseUrl = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  return {
    kind: 'mail',
    send: () => email.sendPasswordReset({
      to: user.email,
      resetUrl: `${appBaseUrl}/reset-password?token=${encodeURIComponent(token)}`,
      purpose: 'auth.password_reset',
    }),
    sent: () => audit(user.id, 'success', {}),
  };
};

/**
 * One attempt to send the mail of a request, whoever starts it: the job queued
 * with the request, or the timer that found the request again.
 *
 * Order of an attempt: take the mail (committed) → the handler decides, and
 * stores the hash of a new token (committed) → send → record the outcome. A
 * process that dies in between leaves its claim behind; after
 * `MAIL_CLAIM_SECONDS` the next attempt takes it over with a new token.
 *
 * A failed attempt throws (without details, see ./errors) so the queue reports
 * it. The job is never retried by the queue: the row says when to try again, and
 * the timer reads the row.
 */
import type { MailLinkPurpose } from '../../db/schema/mailLinks';
import { getEmailService } from '../email';
import { mailLinkError } from './errors';
import { classifyMailFailure, type MailFailure } from './policy';
import { claimMail, settleMail, type MailClaim, type MailOutcome } from './store';

export type EmailService = NonNullable<ReturnType<typeof getEmailService>>;

export type MailPlan =
  /** The token is stored: send this. `sent` runs once the mail service took it. */
  | { kind: 'mail'; send: () => Promise<void>; sent?: () => Promise<void> }
  /** Nobody gets a mail, and the row looks as if somebody did. */
  | { kind: 'silent' }
  | Extract<MailOutcome, { kind: 'deferred' | 'dropped' | 'ended' }>;

export type MailLinkHandler = (claim: MailClaim, email: EmailService) => Promise<MailPlan>;
export type MailLinkHandlers = Partial<Record<MailLinkPurpose, MailLinkHandler>>;

export type DeliveryResult = 'nothing_to_do' | 'sent' | 'silent' | 'deferred' | 'dropped' | 'ended';

/** Record an outcome. When even that fails, the claim runs out and the timer continues. */
async function settleQuietly(claim: MailClaim, outcome: MailOutcome): Promise<void> {
  try {
    await settleMail(claim, outcome);
  } catch (err) {
    console.error('[mail-links] could not record the outcome of a mail:', mailLinkError(outcome.kind, err).message);
  }
}

/** For a mail sent outside this module (from a request): record a failed send. */
export async function settleFailedSend(claim: MailClaim, err: unknown, failure: MailFailure = classifyMailFailure(err)): Promise<void> {
  await settleQuietly(claim, { kind: 'failed', failure });
}

export async function deliverMailLink(id: string, handlers: MailLinkHandlers): Promise<DeliveryResult> {
  const claim = await claimMail(id);
  if (!claim) return 'nothing_to_do';

  const handler = handlers[claim.purpose];
  const email = getEmailService();
  if (!handler || !email) {
    await settleQuietly(claim, { kind: 'failed', failure: { kind: 'permanent' } });
    throw mailLinkError(`${claim.purpose} mail not sent, ${handler ? 'no mail service is configured' : 'no handler'}`);
  }

  let plan: MailPlan;
  try {
    plan = await handler(claim, email);
  } catch (err) {
    await settleQuietly(claim, { kind: 'interrupted' });
    throw mailLinkError(`${claim.purpose} mail not prepared`, err);
  }

  if (plan.kind === 'silent') {
    await settleQuietly(claim, { kind: 'sent' });
    return 'silent';
  }
  if (plan.kind !== 'mail') {
    if (plan.kind === 'ended') console.warn('[mail-links] what was asked for no longer holds, nothing sent', { purpose: claim.purpose, id });
    await settleQuietly(claim, plan);
    return plan.kind;
  }

  try {
    await plan.send();
  } catch (err) {
    await settleFailedSend(claim, err);
    throw mailLinkError(`${claim.purpose} mail not sent`, err);
  }
  await settleQuietly(claim, { kind: 'sent' });
  if (plan.sent) {
    try {
      await plan.sent();
    } catch (err) {
      console.error('[mail-links] the step after a sent mail failed:', mailLinkError(claim.purpose, err).message);
    }
  }
  return 'sent';
}

/**
 * The `portal-self-registration` worker (portal registration W6, plan D5–D7).
 *
 * One request per public submit, stored in `mail_links` (services/mailLinks) before
 * it is queued. The worker, never the submit handler, decides:
 *   - eligible        → make a `self_register` link and email it;
 *   - existing account → email "you already have an account" (no link);
 *   - ineligible      → nothing is sent and nothing is audited against an org.
 * The stored row looks the same in all three cases. Every sent email writes
 * `portal.auth.self_register.email_sent` against the matched org (D12), so MSPs
 * see who tried to register.
 *
 * The job names the row; claims, retries and the limit of two mails per request
 * are in services/mailLinks/deliver.ts, and a request whose job is lost is found
 * again by services/mailLinks/sweep.ts. Nothing is sent once the request is older
 * than the link would live.
 *
 * PII: logs carry the domain and org id only, never the address or the name.
 */
import { randomUUID } from 'node:crypto';
import { Worker, type Job } from 'bullmq';
import { nanoid } from 'nanoid';
import { buildPortalUrl } from '../../routes/portal/helpers';
import { portalSelfRegistrationClaims } from '../../routes/portal/capabilityTokens';
import { ANONYMOUS_ACTOR_ID, requestLikeFromSnapshot, writeAuditEventAsync } from '../auditEvents';
import { attachToken, deliverMailLink, describeError, isMailLinkJob, requestMailLink, type MailLinkHandler, type MailLinkJobData } from '../mailLinks';
import { MailTakenOverError } from '../mailLinks/errors';
import { getBullMQConnection } from '../redis';
import { captureException } from '../sentry';
import { attachWorkerObservability } from '../../jobs/workerObservability';
import { emailDomainOf, resolveSelfRegistrationTarget } from './eligibility';
import { reportSelfRegistrationFailure, sanitizedError } from './errors';
import { PORTAL_SELF_REGISTRATION_QUEUE, type PortalSelfRegistrationRequest, type SelfRegistrationTarget } from './types';

const LOG = '[portal-self-registration]';
const WORKER_CONCURRENCY = 5;

/** The portal page that consumes the link. The token rides in the FRAGMENT (D9): never sent to a server. */
export function buildSelfRegistrationVerifyUrl(rawToken: string): string {
  return `${buildPortalUrl('/request-access/verify')}#token=${encodeURIComponent(rawToken)}`;
}

async function auditEmailSent(
  email: string,
  target: Extract<SelfRegistrationTarget, { kind: 'eligible' | 'existing_account' }>,
  kind: 'verify_link' | 'existing_account',
): Promise<void> {
  await writeAuditEventAsync(requestLikeFromSnapshot({}), {
    orgId: target.orgId,
    actorType: 'system',
    actorId: ANONYMOUS_ACTOR_ID,
    actorEmail: email,
    initiatedBy: 'manual',
    action: 'portal.auth.self_register.email_sent',
    resourceType: 'portal_auth',
    result: 'success',
    details: { kind, domain: target.domain, mode: target.mode },
  });
}

export const portalSelfRegistrationMail: MailLinkHandler = async (claim, emailService) => {
  const { email: address, name, host } = claim.payload.mail as unknown as PortalSelfRegistrationRequest;
  const email = address.trim().toLowerCase();
  const target = await resolveSelfRegistrationTarget({ email, host });

  const token = nanoid(48);
  const claims = portalSelfRegistrationClaims({
    email,
    name,
    domain: emailDomainOf(email) ?? '',
    // Nobody's claims, for a link nobody receives.
    ...(target.kind === 'eligible'
      ? { orgId: target.orgId, policyFingerprint: target.policyFingerprint }
      : { orgId: randomUUID(), policyFingerprint: '0'.repeat(64) }),
  });
  if (!(await attachToken(claim, token, { ...claims }))) throw new MailTakenOverError();

  if (target.kind === 'ineligible') {
    console.debug(`${LOG} ineligible`, { reason: target.reason, domain: emailDomainOf(email) });
    return { kind: 'silent' };
  }
  // External (#12249): an anonymous visitor asked to register.
  const sender = { to: email, orgName: target.orgName, partnerId: target.partnerId, partnerName: target.partnerName, trigger: 'external' as const };
  if (target.kind === 'existing_account') {
    return {
      kind: 'mail',
      send: () => emailService.sendPortalSelfRegistrationExistingAccount({
        ...sender,
        loginUrl: buildPortalUrl('/login'),
        forgotPasswordUrl: buildPortalUrl('/forgot-password'),
      }),
      sent: () => auditEmailSent(email, target, 'existing_account'),
    };
  }
  return {
    kind: 'mail',
    send: () => emailService.sendPortalSelfRegistrationLink({ ...sender, verifyUrl: buildSelfRegistrationVerifyUrl(token) }),
    sent: () => auditEmailSent(email, target, 'verify_link'),
  };
};

const HANDLERS = { portal_self_register: portalSelfRegistrationMail };

/** The error BullMQ, the shared failure listener and Sentry see: class name only, no message, no cause. */
export function sanitizedJobError(err: unknown): Error {
  return sanitizedError('job failed', err);
}

/**
 * A job of the previous version kept the request in the job only. One older than
 * the link lifetime is dropped unsent: its requester has long since been told
 * "we've emailed you".
 */
export const PORTAL_SELF_REGISTRATION_JOB_MAX_AGE_MS = 30 * 60 * 1000;

export async function processPortalSelfRegistrationJob(
  job: Pick<Job<MailLinkJobData | PortalSelfRegistrationRequest>, 'data' | 'timestamp'>,
  now: number = Date.now(),
): Promise<string> {
  const { data } = job;
  if (isMailLinkJob(data)) return deliverMailLink(data.id, HANDLERS);

  if (now - job.timestamp > PORTAL_SELF_REGISTRATION_JOB_MAX_AGE_MS) {
    console.warn(`${LOG} stale job dropped unsent`, { ageMs: now - job.timestamp });
    reportSelfRegistrationFailure('not sent: stale_job');
    return 'dropped';
  }
  let id: string;
  try {
    id = await requestMailLink({ purpose: 'portal_self_register', address: data.email, mail: { ...data }, requestedAt: new Date(job.timestamp) });
  } catch (err) {
    throw sanitizedJobError(err);
  }
  // Stored now, so another attempt is the timer's business, not the queue's.
  return deliverMailLink(id, HANDLERS).catch((err: unknown) => {
    console.error(`${LOG} first attempt failed:`, describeError(err));
    reportSelfRegistrationFailure('first attempt failed', err);
    return 'deferred';
  });
}

let worker: Worker<MailLinkJobData | PortalSelfRegistrationRequest> | null = null;

export async function initializePortalSelfRegistrationWorker(): Promise<void> {
  worker = new Worker<MailLinkJobData | PortalSelfRegistrationRequest>(
    PORTAL_SELF_REGISTRATION_QUEUE,
    async (job: Job<MailLinkJobData | PortalSelfRegistrationRequest>) => processPortalSelfRegistrationJob(job),
    // A stalled job (worker crash mid-send) is failed, never re-run: the timer
    // continues a request whose attempt died, when its claim has run out.
    { connection: getBullMQConnection(), concurrency: WORKER_CONCURRENCY, maxStalledCount: 0 },
  );
  attachWorkerObservability(worker, 'portalSelfRegistrationWorker');
  worker.on('error', (error) => {
    // A connection-level error carries no job data.
    console.error(`${LOG} worker error:`, error);
    captureException(error);
  });
  // Failures are logged and reported by attachWorkerObservability, which only
  // ever sees the sanitized error thrown above.
  console.log(`${LOG} worker initialized`);
}

export async function shutdownPortalSelfRegistrationWorker(): Promise<void> {
  if (worker) {
    const w = worker;
    worker = null;
    await w.close();
  }
}

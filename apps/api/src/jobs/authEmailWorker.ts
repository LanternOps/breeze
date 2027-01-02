/**
 * Auth Email Worker — SR2-22 / SR2-21.
 *
 * `/auth/forgot-password` (and `/auth/register-partner`) store a
 * request, enqueue its id and return a fixed generic body so the REQUEST path
 * does zero existence-dependent work — the wall-clock latency of a lookup /
 * epoch advance / email send is an account-enumeration oracle. This worker
 * performs all of that conditional work OUT OF BAND, where the requester cannot
 * observe it.
 *
 * A `mail-link` job names a row in `mail_links`. The row, not the job, is the
 * request: claims, retries and the limit of two mails are in
 * services/mailLinks/deliver.ts, and a request whose job is lost is found again by
 * services/mailLinks/sweep.ts.
 *
 * DB context: the worker runs OUTSIDE any request, so there is no ambient
 * AsyncLocalStorage DB context and no outer transaction. `users` is FORCE-RLS,
 * so a contextless read/UPDATE would be filtered to 0 rows — which would look
 * like "no such user" and silently break password reset for EVERYONE.
 * Every read and write opens its own system context. We do NOT call
 * `runOutsideDbContext` first (unlike request-path helpers) because there is no
 * context to exit — mirrors every other jobs/*.ts worker.
 */

import { Worker, Job } from 'bullmq';
import { getBullMQConnection } from '../services/redis';
import { adoptPendingRegistration, peekPendingRegistration } from '../services/pendingRegistration';
import { adoptMailLink, deliverMailLink, describeError, type MailLinkHandlers } from '../services/mailLinks';
import { passwordResetMail } from '../services/mailLinks/passwordResetMail';
import { signupMail } from '../services/mailLinks/signupMail';
import { staffInviteMail } from '../services/staffInviteMail';
import { portalInviteMail } from '../services/portalInviteMail';
import { portalPasswordResetMail } from '../services/portalPasswordResetMail';
import { captureException } from '../services/sentry';
import { AUTH_EMAIL_QUEUE, type AuthEmailJob } from '../services/authEmailQueue';
import { attachWorkerObservability } from './workerObservability';

const HANDLERS: MailLinkHandlers = {
  password_reset: passwordResetMail,
  signup: signupMail,
  staff_invite: staffInviteMail,
  portal_invite: portalInviteMail,
  portal_password_reset: portalPasswordResetMail,
};

/**
 * Exported for tests: the Worker below is a thin wrapper. `queuedAt` counts for the
 * jobs of the previous version: nothing is mailed after a link's own lifetime.
 */
export async function handleAuthEmailJob(job: AuthEmailJob, queuedAt: number = Date.now()): Promise<void> {
  switch (job.kind) {
    case 'mail-link':
      await deliverMailLink(job.id, HANDLERS);
      return;
    case 'password-reset': {
      const address = job.email.toLowerCase().trim();
      return deliverAdopted(await adoptMailLink({ purpose: 'password_reset', address, mail: { email: address }, requestedAt: new Date(queuedAt) }));
    }
    case 'registration': {
      const signup = await peekPendingRegistration(job.tokenHash);
      if (!signup) {
        console.warn('[auth-email] sign-up of the previous version: its record is gone (expired or confirmed)');
        return;
      }
      return deliverAdopted(await adoptPendingRegistration(signup, job.tokenHash));
    }
  }
}

/**
 * The last two kinds were queued by the previous version, which kept the request
 * in Redis only. They are stored first; from then on they are requests like any
 * other, so a failure must not make the queue run the job, and store the
 * request, again. When the queue does so all the same, because the process died, the
 * request is found and not stored twice (null).
 */
async function deliverAdopted(id: string | null): Promise<void> {
  if (!id) {
    console.warn('[auth-email] request of the previous version: stored already, or replaced by a newer one');
    return;
  }
  await deliverMailLink(id, HANDLERS).catch((err: unknown) => {
    // The timer tries again, unless the row says that nothing can help.
    console.error('[auth-email] first attempt failed:', describeError(err));
    captureException(err);
  });
}

let authEmailWorker: Worker | null = null;

export function initializeAuthEmailWorker(): void {
  try {
    authEmailWorker = new Worker(
      AUTH_EMAIL_QUEUE,
      async (job: Job<AuthEmailJob>) => handleAuthEmailJob(job.data, job.timestamp),
      {
        connection: getBullMQConnection(),
        concurrency: 5,
      },
    );
  attachWorkerObservability(authEmailWorker, 'authEmailWorker');

    authEmailWorker.on('error', (error) => {
      console.error('[auth-email] Worker error:', error);
      captureException(error);
    });

    authEmailWorker.on('failed', (job, error) => {
      console.error(`[auth-email] Job ${job?.id} failed:`, error);
      captureException(error);
    });

    console.log('[auth-email] Worker initialized');
  } catch (error) {
    console.error('[auth-email] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownAuthEmailWorker(): Promise<void> {
  if (authEmailWorker) {
    await authEmailWorker.close();
    authEmailWorker = null;
  }
}

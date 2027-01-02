import type { Queue } from 'bullmq';
import { createInstrumentedQueue } from './bullmqQueue';
import type { MailLinkJobData } from './mailLinks/queue';

/**
 * SR2-22 / SR2-21: the enumeration-safe seam for authentication email.
 *
 * `/auth/forgot-password` and `/auth/register-partner` must do NO conditional
 * work in the request — no user-existence lookup, no epoch advance, no email
 * send — or their wall-clock latency tells an attacker whether the submitted
 * address has an account. Both endpoints therefore store one request, enqueue one
 * opaque job and return a fixed generic body. All the conditional work happens HERE, in a
 * worker the requester cannot observe.
 *
 * The queue is built through createInstrumentedQueue so the #1105 held-DB-
 * context tripwire fires if a future caller enqueues from inside a held
 * transaction.
 */
export const AUTH_EMAIL_QUEUE = 'auth-email';

export type AuthEmailJob =
  /** A stored request (services/mailLinks). The job carries the row's id only. */
  | MailLinkJobData
  /** Queued by the previous version only, and still handled: see mailLinks/redisLinks.ts. */
  | { kind: 'password-reset'; email: string }
  | { kind: 'registration'; tokenHash: string };

let queue: Queue<AuthEmailJob> | null = null;

export function getAuthEmailQueue(): Queue<AuthEmailJob> {
  if (!queue) {
    queue = createInstrumentedQueue<AuthEmailJob>(AUTH_EMAIL_QUEUE, {
      defaultJobOptions: {
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
      },
    });
  }
  return queue;
}

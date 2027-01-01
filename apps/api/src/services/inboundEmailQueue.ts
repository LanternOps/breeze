import { Queue } from 'bullmq';
import { bullmqJobId, enqueueOrReplaceStale } from './bullmqUtils';
import { getBullMQConnection } from './redis';
import type { NormalizedInboundEmail } from './inboundEmail/types';

export const INBOUND_EMAIL_QUEUE = 'inbound-email';

/** Providers whose mail is PULLED from a connected mailbox (vs pushed by a
 * signed webhook). These jobs MUST carry a generation context and acquire the
 * mailbox-lifecycle lock before writing; webhook providers (mailgun/resend) do
 * not. Kept here so the producer and the consumer agree on the exact set. */
export const POLLED_MAILBOX_PROVIDERS = ['m365', 'gmail', 'imap'] as const;
export type PolledMailboxProvider = (typeof POLLED_MAILBOX_PROVIDERS)[number];

/** Lifecycle-generation context for a polled mailbox job. `tenantId` is
 * Microsoft-only (null for Gmail); the durable generation key is
 * (connectionId, partnerId, consentAttemptId), which both providers carry and
 * which rotates on re-consent. `provider` binds the job to the connection's
 * provider so a job cannot be locked against a connection of another provider. */
export interface MailboxGenerationContext {
  provider: PolledMailboxProvider;
  connectionId: string;
  partnerId: string;
  tenantId: string | null;
  consentAttemptId: string;
}

/** The message is stored (services/inboundEmail/intake.ts); the job is a wake-up that names its row. */
export interface StoredInboundEmailJob {
  intakeId: string;
}

/** A job queued before mail was stored: it holds the only copy of the message. */
export interface InboundEmailJobData {
  email: NormalizedInboundEmail;
  mailboxGeneration?: MailboxGenerationContext;
}

/** The two older shapes (wrapped for mailbox mail, the bare message for the
 * webhook) are still read, for jobs that wait or failed across an upgrade. */
export type InboundEmailQueueJob = StoredInboundEmailJob | InboundEmailJobData | NormalizedInboundEmail;

export function isStoredInboundEmailJob(data: InboundEmailQueueJob): data is StoredInboundEmailJob {
  return 'intakeId' in data;
}

export function unwrapInboundEmailJob(data: InboundEmailJobData | NormalizedInboundEmail): InboundEmailJobData {
  return 'email' in data ? data : { email: data };
}

let queue: Queue<InboundEmailQueueJob> | null = null;

export function getInboundEmailQueue(): Queue<InboundEmailQueueJob> {
  if (!queue) {
    queue = new Queue<InboundEmailQueueJob>(INBOUND_EMAIL_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return queue;
}

/** Longest a caller waits on Redis to queue a stored message. */
export const INBOUND_WAKE_TIMEOUT_MS = 2_000;

/**
 * Queue one stored message for processing. Never throws and never waits long (the
 * shared Redis client retries a lost connection for ever): the message is safe in
 * Postgres, and the regular pass queues it again. One job per message, so queueing
 * it twice is harmless. Returns whether it was queued.
 */
export async function queueStoredInboundEmail(intakeId: string): Promise<boolean> {
  const data: StoredInboundEmailJob = { intakeId };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      enqueueOrReplaceStale(getInboundEmailQueue() as Queue, 'process', bullmqJobId('inbound-email', intakeId), data, {
        // The row is the record of the work, so a finished or failed job keeps nothing.
        removeOnComplete: true,
        removeOnFail: true,
        // Quick retries for a short fault; the regular pass takes over after them.
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
      }, '[InboundEmail]'),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('queueing timed out')), INBOUND_WAKE_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (err) {
    console.warn('[InboundEmail] stored message not queued; the regular pass takes it', {
      intakeId, err: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

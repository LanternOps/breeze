/**
 * Queue the mail of a stored request. The job carries the row's id and nothing
 * else. Losing it costs time only: the timer (./sweep) queues it again.
 *
 * The queue connection waits for ever while Redis is away, so an enqueue is
 * given a few seconds. A visitor's request answers the same either way.
 */
import type { Queue } from 'bullmq';
import type { MailLinkPurpose } from '../../db/schema/mailLinks';
import { getAuthEmailQueue } from '../authEmailQueue';
import { bullmqJobId, enqueueOrReplaceStale } from '../bullmqUtils';
import { getPortalSelfRegistrationQueue } from '../portalSelfRegistration/queue';
import { mailLinkError } from './errors';

export const MAIL_LINK_JOB = 'mail-link';
export const ENQUEUE_TIMEOUT_MS = 3000;

export interface MailLinkJobData {
  kind: 'mail-link';
  id: string;
}

const JOB_OPTIONS = {
  // The row, not the queue, decides about another attempt.
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: { count: 100, age: 86_400 },
} as const;

function queueFor(purpose: MailLinkPurpose): Queue {
  return (purpose === 'portal_self_register' ? getPortalSelfRegistrationQueue() : getAuthEmailQueue()) as Queue;
}

/** False when the job could not be queued in time. */
export async function enqueueMailLink(id: string, purpose: MailLinkPurpose): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'EnqueueTimeoutError' })), ENQUEUE_TIMEOUT_MS);
    });
    const data: MailLinkJobData = { kind: 'mail-link', id };
    await Promise.race([
      enqueueOrReplaceStale(queueFor(purpose), MAIL_LINK_JOB, bullmqJobId(MAIL_LINK_JOB, id), data, JOB_OPTIONS, '[mail-links]'),
      timeout,
    ]);
    return true;
  } catch (err) {
    console.error('[mail-links]', mailLinkError(`${purpose} mail not queued, the timer will`, err).message);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isMailLinkJob(data: unknown): data is MailLinkJobData {
  return !!data && typeof data === 'object' && (data as { kind?: unknown }).kind === 'mail-link'
    && typeof (data as { id?: unknown }).id === 'string';
}

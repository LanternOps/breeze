/**
 * The self-registration queue (portal registration W6, plan D3): the public
 * submit stores the request, enqueues its id (services/mailLinks/queue.ts) and
 * returns its constant 200; the worker decides.
 */
import { Queue } from 'bullmq';
import { requestMailLink } from '../mailLinks/store';
import { getBullMQConnection } from '../redis';
import { reportSelfRegistrationFailure, safeErrorFields } from './errors';
import { PORTAL_SELF_REGISTRATION_QUEUE, type PortalSelfRegistrationRequest } from './types';

let queue: Queue | null = null;

export function getPortalSelfRegistrationQueue(): Queue {
  if (!queue) queue = new Queue(PORTAL_SELF_REGISTRATION_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

/** The id of the stored request, or null (logged without PII) when it could not be stored. */
export async function storePortalSelfRegistration(request: PortalSelfRegistrationRequest): Promise<string | null> {
  try {
    return await requestMailLink({ purpose: 'portal_self_register', address: request.email, mail: { ...request } });
  } catch (err) {
    console.error('[portal-self-registration] request not stored', safeErrorFields(err));
    reportSelfRegistrationFailure('request not stored', err);
    return null;
  }
}

/** Test/shutdown seam: drop the cached queue. */
export async function closePortalSelfRegistrationQueue(): Promise<void> {
  if (queue) {
    const q = queue;
    queue = null;
    await q.close();
  }
}

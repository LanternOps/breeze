import { getOrgScope } from '@/hooks/useOrgScope';
import { ActionError } from '@/lib/runAction';

const refused = (body: unknown): boolean => !!body && typeof body === 'object' && (body as { success?: unknown }).success === false;

/** No usable answer: none came, a gateway answered for the server, or the success could not be read. */
const isUnanswered = (status: number, body: unknown): boolean =>
  status === 0 || (status >= 502 && status <= 504) || (status >= 200 && status < 300 && !refused(body));

/**
 * A changing request that may have been done although it failed here. What is
 * stored has to be read before anything is said about it, or sent again.
 */
export function isAnswerLost(err: unknown): boolean {
  return !(err instanceof ActionError) || err.status >= 500 || isUnanswered(err.status, err.body);
}

/** For a message: whether the server said nothing about the request at all. */
export const gotNoAnswer = (err: unknown): boolean =>
  !(err instanceof ActionError) || isUnanswered(err.status, err.body);

/** `suppressErrorToast` for an action whose caller finds out what a lost answer stands for. */
export const suppressLostAnswerToast = (status: number, _code: string | undefined, body?: unknown): boolean =>
  status >= 500 || isUnanswered(status, body);

/**
 * Ask it when a request is sent: tells afterwards whether the page still shows
 * the organization the request was for. What it came to is not said, and nothing
 * more is read for it, once another one is shown.
 */
export function sameOrganization(): () => boolean {
  const { orgId } = getOrgScope();
  return () => getOrgScope().orgId === orgId;
}

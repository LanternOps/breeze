/**
 * AI-run helpdesk loop W07 (#4176): withdraw an AI reply card whose draft no
 * longer stands (superseded by a newer draft, sent by a technician as
 * themselves, or discarded).
 *
 * Best effort and cleanup only: a stale intent can never publish, because the
 * release gate refuses any intent whose draft is not active and linked to it.
 * Runs outside the caller's context (the CAS opens its own system context)
 * and never throws: a failed cancel leaves a card that holds at release.
 */
import { runOutsideDbContext } from '../../db';
import { transitionIntent } from '../actionIntents/intentService';

export async function cancelOfferedReplyIntent(intentId: string): Promise<boolean> {
  try {
    return await runOutsideDbContext(() => transitionIntent(intentId, 'pending_approval', 'cancelled'));
  } catch (err) {
    console.warn('[ticketReply] could not withdraw the offered AI reply card', { intentId, err });
    return false;
  }
}

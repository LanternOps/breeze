/**
 * AI-run helpdesk loop W07 (#4176): withdraw an AI reply card whose draft no
 * longer stands (superseded by a newer draft, sent by a technician as
 * themselves, discarded, or edited before a re-offer).
 *
 * One system transaction: CAS `pending_approval -> cancelled` and the
 * `intent_cancelled` outbox row, the shape `cancelOpenFlowRunIntents` uses, so
 * the approvals inbox and mobile drop the card. A reply intent is never
 * flow-linked, but the requesting flow run is threaded anyway.
 *
 * Best effort and cleanup only: a stale intent can never publish, because the
 * release gate refuses any intent whose draft is not active and linked to it.
 * Runs outside the caller's context and never throws: a failed cancel leaves
 * a card that holds at release.
 */
import { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { publishIntentTerminalOutbox } from '../aiOperator/taskOutbox';
import { captureException } from '../sentry';

export async function cancelOfferedReplyIntent(intentId: string): Promise<boolean> {
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const [row] = await db
        .update(actionIntents)
        .set({ status: 'cancelled' })
        .where(and(
          eq(actionIntents.id, intentId),
          eq(actionIntents.actionName, TICKET_REPLY_INTENT_ACTION),
          eq(actionIntents.status, 'pending_approval'),
        ))
        .returning({ id: actionIntents.id, orgId: actionIntents.orgId, requestingFlowRunId: actionIntents.requestingFlowRunId });
      if (!row) return false;
      await publishIntentTerminalOutbox(
        db,
        { id: row.id, orgId: row.orgId, taskId: null, requestingFlowRunId: row.requestingFlowRunId },
        'intent_cancelled',
      );
      return true;
    }, 'ticketReply.cancelOffer'));
  } catch (err) {
    console.warn('[ticketReply] could not withdraw the offered AI reply card', { intentId, err });
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

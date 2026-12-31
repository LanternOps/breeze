import { and, eq, ne, or, sql } from 'drizzle-orm';
import type { db } from '../db';
import { automationRuns } from '../db/schema';

/**
 * A signed webhook delivery starts one run of its automation. The run row
 * stores which delivery that was, so a repeat is recognized from Postgres; the
 * Redis key the route also keeps only spares the lookup.
 */
type AutomationRun = typeof automationRuns.$inferSelect;

/** A verified webhook delivery, by the digests its run stores. */
export interface AutomationWebhookDelivery {
  signatureDigest: string;
  /** Of the sender's own event id; null when it sent none. */
  eventDigest: string | null;
}

/** How long a delivery can be repeated: the window in which its signature is accepted. */
export const AUTOMATION_WEBHOOK_WINDOW_MS = 5 * 60 * 1000;

/** Thrown inside the run's transaction, so the run it had inserted goes with it. */
export class WebhookDeliveryRepeatedError extends Error {
  constructor(readonly run: AutomationRun) {
    super('This webhook delivery already started a run');
    this.name = 'WebhookDeliveryRepeatedError';
  }
}

/** The run a delivery already started: the same signature, or the same event id inside the window. */
export async function runOfWebhookDelivery(
  executor: Pick<typeof db, 'select'>,
  automationId: string,
  delivery: AutomationWebhookDelivery,
  exceptRunId?: string,
): Promise<AutomationRun | null> {
  const [row] = await executor
    .select()
    .from(automationRuns)
    .where(and(
      eq(automationRuns.automationId, automationId),
      or(
        eq(automationRuns.webhookSignatureDigest, delivery.signatureDigest),
        delivery.eventDigest === null ? undefined : and(
          eq(automationRuns.webhookEventDigest, delivery.eventDigest),
          sql`${automationRuns.createdAt} > now() - ${AUTOMATION_WEBHOOK_WINDOW_MS} * interval '1 millisecond'`,
        ),
      ),
      exceptRunId ? ne(automationRuns.id, exceptRunId) : undefined,
    ))
    .limit(1);
  return row ?? null;
}

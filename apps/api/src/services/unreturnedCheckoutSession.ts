import { runOutsideDbContext } from '../db';

/**
 * A Checkout session a producer created but will not hand out (no mapping row, no
 * returned URL): expire it at Stripe so no open payment page is left behind. Best
 * effort: invoice sessions also carry their own `expires_at`, and the caller refuses
 * either way. Must run outside any DB context.
 */
export async function expireUnreturnedCheckoutSession(
  stripe: { checkout: { sessions: { expire(id: string): Promise<unknown> } } },
  sessionId: string,
  source: string,
): Promise<void> {
  try {
    await runOutsideDbContext(() => stripe.checkout.sessions.expire(sessionId));
  } catch (err) {
    console.error(`[${source}] could not expire an unreturned Checkout session`,
      { sessionId, err: err instanceof Error ? err.message : String(err) });
  }
}

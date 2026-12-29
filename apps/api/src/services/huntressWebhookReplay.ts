/**
 * Replay guard for Standard Webhooks deliveries to the Huntress receiver
 * (#10335). Svix delivers at least once and re-signs every retry with a fresh
 * timestamp, so the 10-minute signature window alone does not stop a verified
 * delivery from being processed twice. The `webhook-id` is reserved in Redis
 * with SET NX once the signature has verified, the same pattern the Resend
 * receiver uses (routes/webhooks/emailProvider.ts).
 *
 * Only Standard Webhooks deliveries carry a message id. The legacy
 * x-huntress-signature scheme has none and is not reserved.
 */
import { reserveWebhookDelivery, type WebhookReplayRedis } from './webhookReplayReservation';

/**
 * Must outlast the 10-minute signature window; matches the Resend receiver's
 * 24 hours so a late Svix retry of an already-ingested delivery is still caught.
 */
export const HUNTRESS_WEBHOOK_DEDUPE_TTL_SECONDS = 24 * 60 * 60;

export function huntressWebhookReplayKey(integrationId: string, messageId: string): string {
  return `huntress:webhook:${integrationId}:${messageId}`;
}

export function reserveHuntressWebhookMessage(
  redis: WebhookReplayRedis | null,
  integrationId: string,
  messageId: string,
) {
  return reserveWebhookDelivery(redis, huntressWebhookReplayKey(integrationId, messageId), HUNTRESS_WEBHOOK_DEDUPE_TTL_SECONDS);
}

import type { automationRuns } from '../db/schema';

type DeliveryColumns = 'webhookSignatureDigest' | 'webhookEventDigest';

/** A run row as it may leave the API: without the digests of the webhook delivery that started it. */
export function withoutWebhookDelivery<T extends Partial<Pick<typeof automationRuns.$inferSelect, DeliveryColumns>>>(
  run: T,
): Omit<T, DeliveryColumns> {
  const { webhookSignatureDigest: _signature, webhookEventDigest: _event, ...rest } = run;
  return rest;
}

import type { TFunction } from 'i18next';
import { ALL_EVENTS, webhookEventOptions } from './WebhookForm';

const labelKeys = new Map(webhookEventOptions.map(option => [option.value, option.labelKey]));

/** The words the form uses for an event; an event the form does not know keeps its own name. */
export function webhookEventLabel(event: string, t: TFunction): string {
  if (event === ALL_EVENTS) return t('longTail.webhooks.WebhookForm.otherEvents.allEvents');
  const key = labelKeys.get(event);
  return key ? t(/* i18n-dynamic */ key) : event;
}

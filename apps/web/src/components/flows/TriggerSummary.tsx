import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { flowTriggerViews, type FlowDocument, type FlowDocumentV1 } from '@breeze/shared';
import { describeCron } from '../automations/describeCron';
import { getEventTypeOptions } from '../automations/eventTypeOptions';

/**
 * Read-only summary of a flow's triggers, one line each (#5218, #13824). Shared by the detail
 * page and the chat card so the two never describe a trigger differently.
 */
export function TriggerSummaries({ definition }: { definition: FlowDocument }) {
  return (
    <>
      {flowTriggerViews(definition).map((trigger, i) => (
        <span key={i} className="block">
          <TriggerSummary trigger={trigger} />
        </span>
      ))}
    </>
  );
}

export function TriggerSummary({ trigger }: { trigger: FlowDocumentV1['trigger'] }) {
  const { t } = useTranslation('flows');
  const { t: tScripts } = useTranslation('scripts');
  const label = t(/* i18n-dynamic */ `trigger.${trigger.type}`);
  switch (trigger.type) {
    case 'schedule':
      return <>{`${label}: ${describeCron(trigger.cron, tScripts) ?? trigger.cron} (${trigger.timezone})`}</>;
    case 'event': {
      // An event without a label (a newer server) keeps its own name.
      const event = getEventTypeOptions(tScripts).find((option) => option.value === trigger.event)?.label ?? trigger.event;
      const pairs = Object.entries(trigger.filter ?? {}).map(([k, v]) => `${k}=${String(v)}`);
      return <>{pairs.length > 0 ? `${label}: ${event} [${pairs.join(', ')}]` : `${label}: ${event}`}</>;
    }
    case 'webhook':
      return <>{`${label}: ${t(/* i18n-dynamic */ `webhook.authMode.${trigger.auth === 'token' ? 'token' : 'hmac'}`)}`}</>;
    default:
      return <>{label}</>;
  }
}

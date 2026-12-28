import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { readBody, useRead } from '../shared/states/useRead';
import AlertSubjectChip, { isDeviceAlert, type AlertSubjectFields } from './AlertSubjectChip';

export type AlertDeviceInfoProps = AlertSubjectFields & {
  ruleId?: string | null;
  ruleName?: string;
  monitorId?: string | null;
};

type RuleHome = { managedByMonitorId?: string | null; convertedToMonitorId?: string | null; systemManaged?: boolean };

const readRule = async (url: string, signal: AbortSignal) => readBody<RuleHome>(await fetchWithAuth(url, { signal }));

/**
 * Where the rule can be seen and changed. A rule has no page of its own: the
 * monitor that it belongs to, or the part of the Monitors page that lists it.
 * What is not known (no permission, deleted) leaves the Monitors page.
 */
function AlertRuleHome({ ruleId }: { ruleId?: string | null }) {
  const { t } = useTranslation(['alerts', 'monitoring']);
  const { data: rule, loading } = useRead(ruleId ? `/alerts/rules/${encodeURIComponent(ruleId)}` : null, readRule);
  if (loading) return null;
  const monitorId = rule?.convertedToMonitorId ?? rule?.managedByMonitorId;
  const [href, text] = !rule
    ? ['/alerts/monitors', t('monitoring:list.title')]
    : monitorId
      ? [`/alerts/monitors/${encodeURIComponent(monitorId)}`, t('monitoring:managed.open')]
      : rule.systemManaged
        ? ['/alerts/monitors', t('monitoring:builtInRules.title')]
        : ['/alerts/monitors#needs-conversion', t('monitoring:legacy.title')];
  return (
    <a href={href} className="mt-1 flex items-center gap-1 text-xs hover:underline">
      {text}
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
  );
}

/**
 * Device / alert-rule / monitor field rows shared by the alert detail
 * slide-over (`AlertDetails.tsx`) and the full alert detail page
 * (`AlertDetailPage.tsx`). Extracted per #5678 — `AlertDetailPage` had
 * re-implemented this block by hand and drifted out of sync with the
 * `monitor_id` link added for #5287, so it never rendered there.
 *
 * Renders only the field rows, not a wrapping card/heading — the two hosts
 * lay this out differently (grid vs. stacked), so each caller keeps its own
 * wrapper and just places this inside it.
 */
export default function AlertDeviceInfo(props: AlertDeviceInfoProps) {
  const { deviceId, deviceName, ruleId, ruleName, monitorId } = props;
  const { t } = useTranslation('alerts');

  return (
    <>
      <div>
        <p className="text-xs text-muted-foreground">{isDeviceAlert(props) ? t('alertDetails.device') : t('subject.label')}</p>
        {isDeviceAlert(props) ? <a
          href={`/devices/${deviceId}`}
          className="flex items-center gap-1 text-sm font-medium hover:underline"
        >
          {deviceName}
          <ExternalLink className="h-3 w-3" />
        </a> : <AlertSubjectChip {...props} />}
      </div>
      {/* A monitor writes its rule itself, under its own name: the monitor below stands for both. */}
      {ruleName && !monitorId && (
        <div>
          <p className="text-xs text-muted-foreground">{t('alertDetails.alertRule')}</p>
          <p className="text-sm font-medium">{ruleName}</p>
          <AlertRuleHome ruleId={ruleId} />
        </div>
      )}
      {monitorId && (
        // #5287 — raised by a rule compiled from a monitor definition.
        <div data-testid="alert-details-monitor">
          <p className="text-xs text-muted-foreground">{t('monitoring:managed.monitorLabel')}</p>
          <a
            href={`/alerts/monitors/${monitorId}`}
            className="flex items-center gap-1 text-sm font-medium hover:underline"
          >
            {ruleName || t('monitoring:managed.open')}
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}
    </>
  );
}

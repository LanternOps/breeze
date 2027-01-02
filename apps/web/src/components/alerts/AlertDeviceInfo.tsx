import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchAllPages } from '../../lib/fetchAllPages';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { fetchWithAuth } from '../../stores/auth';
import { readBody, useRead } from '../shared/states/useRead';
import AlertSubjectChip, { isDeviceAlert, type AlertSubjectFields } from './AlertSubjectChip';

export type AlertDeviceInfoProps = AlertSubjectFields & {
  ruleId?: string | null;
  ruleName?: string;
  monitorId?: string | null;
};

type RuleHome = { managedByMonitorId?: string | null; systemManaged?: boolean; unconverted?: boolean };

/** Whether the "Legacy alert rules" list of the Monitors page has the rule; it reads the same route. */
async function isUnconverted(ruleId: string, signal: AbortSignal): Promise<boolean> {
  const rules = await fetchAllPages<{ id: string }>(async (page, limit) =>
    readBody(await fetchWithAuth(`/alerts/rules?limit=${limit}&needsConversion=true&page=${page}`, { signal })), { strictShape: true });
  return rules?.some((rule) => rule.id === ruleId) ?? false;
}

/** The rule itself does not say that it was converted or retired: only the list does, by leaving it out. */
async function readRule(ruleId: string, signal: AbortSignal): Promise<RuleHome> {
  const rule = await readBody<RuleHome>(await fetchWithAuth(`/alerts/rules/${encodeURIComponent(ruleId)}`, { signal }));
  if (rule.managedByMonitorId || rule.systemManaged) return rule;
  return { ...rule, unconverted: await isUnconverted(ruleId, signal) };
}

/**
 * Where the rule can be seen and changed. A rule has no page of its own: the
 * monitor that it belongs to, the list of rules that are not converted yet, or
 * the Monitors page.
 */
function AlertRuleHome({ ruleId }: { ruleId?: string | null }) {
  const { t } = useTranslation(['alerts', 'monitoring']);
  const { data: rule, loading } = useRead(ruleId ?? null, readRule);
  if (loading) return null;
  const monitorId = rule?.managedByMonitorId;
  let [href, text] = ['/alerts/monitors', t('monitoring:list.title')];
  if (monitorId) [href, text] = [`/alerts/monitors/${encodeURIComponent(monitorId)}`, t('monitoring:managed.open')];
  else if (rule?.systemManaged) text = t('monitoring:builtInRules.title');
  else if (rule?.unconverted) [href, text] = ['/alerts/monitors#needs-conversion', t('monitoring:legacy.title')];
  return (
    <a href={href} onClick={(event) => claimSamePageHashClick(event)} className="mt-1 flex items-center gap-1 text-xs hover:underline">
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
          className="flex items-center gap-1 text-sm font-medium [overflow-wrap:anywhere] hover:underline"
        >
          {deviceName}
          <ExternalLink className="h-3 w-3 shrink-0" />
        </a> : <AlertSubjectChip {...props} />}
      </div>
      {/* A monitor writes its rule itself, under its own name: the monitor below stands for both. */}
      {ruleName && !monitorId && (
        <div>
          <p className="text-xs text-muted-foreground">{t('alertDetails.alertRule')}</p>
          <p className="text-sm font-medium [overflow-wrap:anywhere]">{ruleName}</p>
          <AlertRuleHome ruleId={ruleId} />
        </div>
      )}
      {monitorId && (
        // #5287 — raised by a rule compiled from a monitor definition.
        <div data-testid="alert-details-monitor">
          <p className="text-xs text-muted-foreground">{t('monitoring:managed.monitorLabel')}</p>
          <a
            href={`/alerts/monitors/${monitorId}`}
            className="flex items-center gap-1 text-sm font-medium [overflow-wrap:anywhere] hover:underline"
          >
            {ruleName || t('monitoring:managed.open')}
            <ExternalLink className="h-3 w-3 shrink-0" />
          </a>
        </div>
      )}
    </>
  );
}

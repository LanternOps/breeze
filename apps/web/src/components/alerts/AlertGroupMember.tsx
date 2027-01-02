import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react';
import { cn } from '@/lib/utils';
import '../../lib/i18n';
import { usePermissions } from '../../lib/permissions';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { CHIP_TONE } from '../shared/chipTones';
import { EntityLink } from '../shared/EntityLink';
import { severityConfig, statusConfig, type AlertStatus } from './alertConfig';
import AlertSubjectChip from './AlertSubjectChip';
import type { AlertItem } from './correlatedRca';
import type { AlertActions } from './useAlertActions';

/** A group has a status of its own ("open"); it is drawn like no alert status. */
export function groupStatusClass(status: string): string {
  return statusConfig[status as AlertStatus]?.color ?? CHIP_TONE.neutral;
}

export function severityClass(severity: AlertItem['severity']): string {
  const { bg, border, color } = severityConfig[severity];
  return cn(bg, border, color);
}

export function DeviceName({ alert }: { alert: AlertItem }) {
  if (!alert.device) return null;
  return <EntityLink kind="device" id={alert.deviceId ?? ''} name={alert.device} tone="muted" />;
}

/** One alert of a correlation group, with the actions its row in the alerts list has. */
export default function AlertGroupMember({ alert, actions }: { alert: AlertItem; actions: AlertActions<AlertItem> }) {
  const { t } = useTranslation('alerts');
  const { can } = usePermissions();
  const canWrite = can('alerts', 'write');
  const open = alert.status === 'active' || alert.status === 'acknowledged';
  const suppressed = alert.status === 'suppressed';

  const items: ActionMenuItem[] = [];
  if (alert.status === 'active' && can('alerts', 'acknowledge')) {
    items.push({ id: 'acknowledge', label: t('alertList.acknowledge'), onSelect: () => void actions.acknowledge(alert) });
  }
  if (canWrite && open) {
    items.push(
      { id: 'resolve', label: t('alertList.resolve'), hint: t('alertList.closeThisAlertMarksTheIssueAs'), onSelect: () => actions.requestResolve(alert) },
      { id: 'suppress', label: t('alertList.suppress'), hint: t('alertList.silenceThisAlertStopsNotificationsWithoutResolving'), onSelect: () => actions.requestSuppress(alert) },
    );
  }
  if (canWrite && suppressed) {
    items.push({ id: 'unsuppress', label: t('alertActions.endSuppression'), hint: t('alertActions.endSuppressionHint'), onSelect: () => void actions.unsuppress(alert) });
  }
  if (canWrite && alert.status !== 'dismissed') {
    items.push({
      id: 'dismiss', label: t('alertList.dismiss'), hint: t('alertList.dismissHint'),
      tone: 'destructive', separatorBefore: items.length > 0, onSelect: () => actions.requestDismiss(alert),
    });
  }
  const running = actions.submittingIds.has(alert.id);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-background px-3 py-2">
      <div className="min-w-0">
        <a href={`/alerts/${alert.id}`} className="inline-flex max-w-full items-center gap-1 text-sm font-medium hover:underline">
          <span className="truncate">{alert.title}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </a>
        <div className="text-xs text-muted-foreground">
          {alert.ownerKind === 'topology_site' || alert.ownerKind === 'backup_workload'
            ? <AlertSubjectChip {...alert} /> : <DeviceName alert={alert} />}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className={cn('rounded-full border px-2 py-0.5 chart-legend-xs font-medium', severityClass(alert.severity))}>
          {t(/* i18n-dynamic */ `correlatedAlertGroups.severity.${alert.severity}`)}
        </span>
        <span className={cn('rounded-full border px-2 py-0.5 chart-legend-xs font-medium', groupStatusClass(alert.status))}>
          {t(/* i18n-dynamic */ `correlatedAlertGroups.status.${alert.status}`)}
        </span>
        {items.length > 0 && (
          <ActionMenu
            label={t('common:list.row.menuLabel', { name: alert.title })}
            items={items.map((item) => ({ ...item, disabled: running }))}
            testId={`group-alert-menu-${alert.id}`}
            triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          />
        )}
      </div>
    </div>
  );
}

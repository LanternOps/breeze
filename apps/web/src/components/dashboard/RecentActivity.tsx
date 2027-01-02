import { FileCode, User, Settings, Monitor, AlertCircle, Activity } from 'lucide-react';
import { getErrorMessage, getErrorTitle } from '@/lib/errorMessages';
import { formatTimeAgo } from '@/lib/formatTime';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { useAuditResourceTypeFormatter } from '@/lib/auditResourceType';
import { useTranslation } from 'react-i18next';
import { AuditCorrectionMark, AuditCorrectsNote, useAuditCorrectionText } from '../audit/AuditCorrectionMark';
import { AuditResultChip } from '../audit/AuditResultChip';
import { AuditOrganization } from '../audit/AuditOrganization';
import { auditResourceLink } from '../audit/auditResourceLink';
import { UserLink } from '../remote/UserLink';
import { EntityLink } from '../shared/EntityLink';
import { CardField, DataCard, ResponsiveTable } from '../shared/ResponsiveTable';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { usePermissions } from '../../lib/permissions';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AuditLogEntry } from './types';

const typeIcons: Record<string, typeof Monitor> = {
  script: FileCode,
  device: Monitor,
  user: User,
  settings: Settings,
  organization: Settings,
  site: Monitor,
  alert: Activity,
  default: Activity,
};

/**
 * Recent audit-log activity. Presentational — data comes from the page's
 * shared query so it tracks the same org scope and refresh cycle as every
 * other widget (the old self-fetching version ignored org changes).
 */
export default function RecentActivity({
  activity,
  onRetry,
}: {
  activity: DashboardQueryState<AuditLogEntry[]>;
  onRetry: () => void;
}) {
  const { t } = useTranslation('common');
  const formatAuditAction = useAuditActionFormatter();
  const formatResourceType = useAuditResourceTypeFormatter();
  const correctionText = useAuditCorrectionText();
  const { can } = usePermissions();
  const opens = useOpensRecords();
  const allOrgs = useOrgScope().scope === 'all';
  const organizations = useOrgStore((s) => s.organizations);

  // Hidden without audit-read access — the genuine-empty copy ("activity
  // will appear here") would be misleading on a 403.
  if (activity.unavailable) return null;

  const header = (
    <div className="mb-4 flex items-start justify-between gap-3">
      <div>
        <h3 data-testid="dashboard-recent-activity-heading" className="text-sm font-semibold">
          {t('dashboard.activity.title')}
        </h3>
        {/* DEFAULT_DASHBOARD_EXCLUDE_ACTIONS */}
        <p className="mt-0.5 text-xs text-muted-foreground">{t('dashboard.activity.leftOut')}</p>
      </div>
      <a href="/audit" className="shrink-0 text-xs font-medium text-primary transition-colors hover:text-primary/80">
        {t('dashboard.activity.viewAuditLog')}
      </a>
    </div>
  );

  // The rows of a former choice of organization are not shown under this one.
  const shown = activity.staleScope ? null : activity.data;

  if (activity.isLoading || (activity.staleScope && (activity.isFetching || !activity.error))) {
    return (
      <div className="mt-2 border-t pt-6">
        {header}
        <div className="space-y-0">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="flex items-center gap-4 border-b border-border/50 py-3 last:border-b-0">
              <div className="skeleton h-3.5 w-20" />
              <div className="skeleton h-3.5 w-24" />
              <div className="skeleton h-3.5 w-32" />
              <div className="skeleton h-3.5 w-16" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (activity.error && !shown) {
    return (
      <div className="mt-2 border-t pt-6">
        {header}
        <div className="flex flex-col items-center justify-center py-8 text-center">
          <div className="mb-3 rounded-full bg-destructive/10 p-3">
            <AlertCircle className="h-5 w-5 text-destructive" />
          </div>
          <p className="mb-1 text-sm font-medium text-foreground">{getErrorTitle(activity.error)}</p>
          <p className="mb-3 text-xs text-muted-foreground">{getErrorMessage(activity.error)}</p>
          <button onClick={onRetry} className="text-xs font-medium text-primary hover:underline">
            {t('actions.retry')}
          </button>
        </div>
      </div>
    );
  }

  const activities = shown ?? [];
  const partsOf = (entry: AuditLogEntry) => {
    const resourceType = entry.resource?.type || entry.resourceType || entry.targetType;
    const targetType = (resourceType || 'default').toLowerCase();
    const Icon = typeIcons[targetType] || typeIcons.default;
    const userName = entry.user?.name || entry.userName || t('shared.scope.system');
    const targetName = entry.resource?.name || entry.target || entry.targetName;
    // A nameless row is labelled by its type, never the raw token (#9856).
    const target = targetName && targetName.trim() ? targetName : formatResourceType(resourceType);
    const link = auditResourceLink({
      action: entry.action,
      resourceType: resourceType ?? '',
      resourceId: entry.resource?.id,
      details: JSON.stringify(entry.details ?? {}),
    }, can);
    const opensTarget = link !== null && (link.kind !== 'org' || opens.org);
    // As in the alerts card: an organization without a known name gets no line.
    const saysWhose = allOrgs && (entry.orgId === null || organizations.some((org) => org.id === entry.orgId && org.name));
    const timestamp = entry.timestamp || entry.createdAt || '';
    return {
      // Only a person has a row in Users; an agent or an API key acts under an id of its own.
      user: <UserLink id={entry.user?.role === 'user' ? entry.user.id : null} name={userName} />,
      userName,
      target,
      targetLink: (
        <>
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {opensTarget ? <EntityLink kind={link.kind} id={link.id} name={target} /> : <span className="min-w-0 truncate max-sm:whitespace-normal">{target}</span>}
        </>
      ),
      organization: saysWhose ? <AuditOrganization orgId={entry.orgId} scope={entry.scope} /> : null,
      time: timestamp ? formatTimeAgo(timestamp) : '-',
      // The stored failure of a correcting entry is about the entry it corrects.
      result: entry.result && entry.result !== 'success' && !entry.corrects ? <AuditResultChip result={entry.result} /> : null,
      correction: entry.correction ? (
        <AuditCorrectionMark
          outcome={entry.correction.outcome}
          sentence={correctionText.sentence(entry.correction)}
          className="max-w-full whitespace-normal px-2 py-0.5"
        />
      ) : null,
    };
  };

  return (
    <div className="mt-2 border-t pt-6">
      {header}
      {activities.length === 0 ? (
        <div className="flex flex-col items-center py-8 text-center">
          <div className="mb-3 rounded-full bg-muted p-3">
            <Activity className="h-5 w-5 text-muted-foreground" />
          </div>
          <p className="text-sm text-muted-foreground">{t('dashboard.activity.empty')}</p>
          <p className="mt-1 text-xs text-muted-foreground/70">{t('dashboard.activity.emptyDescription')}</p>
        </div>
      ) : (
        <ResponsiveTable
          variant="flat"
          table={
            <table className="w-full">
              <thead>
                <tr className="border-b text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="pb-3">{t('labels.user')}</th>
                  <th className="pb-3">{t('dashboard.activity.action')}</th>
                  <th className="pb-3">{t('dashboard.activity.target')}</th>
                  <th className="pb-3">{t('dashboard.activity.time')}</th>
                </tr>
              </thead>
              <tbody>
                {activities.map((entry) => {
                  const parts = partsOf(entry);
                  return (
                    <tr
                      key={entry.id}
                      className="border-b border-border/50 transition-colors last:border-b-0 hover:bg-muted/30"
                    >
                      <td className="max-w-36 truncate py-3 pr-3 text-sm xl:max-w-56" title={parts.userName}>
                        {parts.user}
                      </td>
                      <td className="py-3 text-sm text-muted-foreground">
                        {formatAuditAction(entry.action)}
                        {parts.result && <div className="mt-1 pr-3">{parts.result}</div>}
                        {parts.correction && <div className="mt-1 pr-3">{parts.correction}</div>}
                        {entry.corrects && <AuditCorrectsNote corrects={entry.corrects} className="mt-0.5 pr-3" />}
                      </td>
                      <td className="max-w-44 py-3 pr-3 xl:max-w-80" title={parts.target}>
                        <div className="flex min-w-0 items-center gap-2 text-sm">{parts.targetLink}</div>
                        {parts.organization && (
                          // In line with the name of the target, past its icon.
                          <div className="max-w-44 truncate pl-6 text-xs xl:max-w-72">{parts.organization}</div>
                        )}
                      </td>
                      <td className="py-3 text-sm tabular-nums text-muted-foreground">{parts.time}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          }
          cards={activities.map((entry) => {
            const parts = partsOf(entry);
            return (
              <DataCard key={entry.id} className="space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 font-medium">{formatAuditAction(entry.action)}</div>
                  <div className="shrink-0 text-xs tabular-nums text-muted-foreground">{parts.time}</div>
                </div>
                {parts.result && <div>{parts.result}</div>}
                {parts.correction && <div>{parts.correction}</div>}
                {entry.corrects && <AuditCorrectsNote corrects={entry.corrects} />}
                <CardField label={t('dashboard.activity.target')}>
                  <div className="flex min-w-0 items-center justify-end gap-2">{parts.targetLink}</div>
                  {parts.organization && <div className="text-xs">{parts.organization}</div>}
                </CardField>
                <CardField label={t('labels.user')}>{parts.user}</CardField>
              </DataCard>
            );
          })}
        />
      )}
    </div>
  );
}

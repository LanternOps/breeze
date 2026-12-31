import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { STATUS_PILL, type StatusPillRole } from '../billing/shared/statusPillRoles';
import { CopyButton } from '../devices/networkDevice/CopyButton';
import { MissingValue } from '../shared/states';
import { showToast } from '../shared/Toast';
import {
  actionStatusLabel, actionTypeLabel, actorLabel, evidenceTypeLabel, reversedAt,
  type ActionEntry, type EvidenceEntry, type TimelineEntry,
} from './incidentRecord';

const TH = 'px-4 py-3 text-left font-medium text-muted-foreground';
const TD = 'px-4 py-3 text-muted-foreground';
const ACTION_ROLE: Record<string, StatusPillRole> = { completed: 'success', failed: 'danger' };

/** The actions taken against the incident. */
export function IncidentActionsTable({ entries, timeline }: { entries: readonly ActionEntry[]; timeline: readonly TimelineEntry[] }) {
  const { t } = useTranslation('common');
  if (entries.length === 0) {
    return <p className="py-4 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.actions.empty')}</p>;
  }
  const reversal = (id: string): string => {
    const at = reversedAt(timeline, id);
    return at
      ? t('longTail.incidents.IncidentDetailPage.actions.reversedAt', { date: formatDateTime(at) })
      : t('longTail.incidents.IncidentDetailPage.actions.reversed');
  };

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b bg-muted/50">
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.actions.action')}</th>
            <th className={TH}>{t('common:labels.status')}</th>
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.actions.by')}</th>
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.actions.when')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((action) => (
            <tr key={action.id} className="border-b">
              <td className="px-4 py-3 font-medium text-foreground">{actionTypeLabel(t, action.actionType)}</td>
              <td className="px-4 py-3">
                <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${STATUS_PILL[ACTION_ROLE[action.status] ?? 'neutral']}`}>
                  {actionStatusLabel(t, action.status)}
                </span>
                {action.reversed && (
                  <p className="mt-1 text-xs text-muted-foreground" data-testid="incident-action-reversed">{reversal(action.id)}</p>
                )}
              </td>
              <td className={TD}>{action.executedBy ? actorLabel(t, action.executedBy) : <MissingValue reason="notReported" />}</td>
              <td className={TD}>{formatDateTime(action.executedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What was collected, by reference. */
export function IncidentEvidenceTable({ entries }: { entries: readonly EvidenceEntry[] }) {
  const { t } = useTranslation('common');
  if (entries.length === 0) {
    return <p className="py-4 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.evidence.empty')}</p>;
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b bg-muted/50">
            <th className={TH}>{t('common:labels.type')}</th>
            <th className={TH}>{t('common:labels.description')}</th>
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.evidence.collectedBy')}</th>
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.actions.when')}</th>
            <th className={TH}>{t('longTail.incidents.IncidentDetailPage.evidence.hash')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((ev) => (
            <tr key={ev.id} className="border-b">
              <td className="px-4 py-3 font-medium text-foreground">{evidenceTypeLabel(t, ev.evidenceType)}</td>
              <td className={`${TD} max-w-xs truncate`} title={ev.description ?? undefined}>
                {ev.description || <MissingValue reason="notReported" />}
              </td>
              <td className={TD}>{ev.collectedBy ? actorLabel(t, ev.collectedBy) : <MissingValue reason="notReported" />}</td>
              <td className={TD}>{formatDateTime(ev.collectedAt)}</td>
              <td className={TD}>
                {ev.hash ? (
                  <span className="inline-flex items-center gap-1">
                    <span className="font-mono text-xs" title={ev.hash}>{`${ev.hash.slice(0, 12)}…`}</span>
                    <CopyButton
                      compact
                      value={ev.hash}
                      label={t('longTail.incidents.IncidentDetailPage.evidence.hash')}
                      testId={`incident-evidence-hash-${ev.id}`}
                      onFailed={() => showToast({ type: 'error', message: t('longTail.incidents.IncidentDetailPage.evidence.hashNotCopied') })}
                    />
                  </span>
                ) : (
                  <MissingValue reason="notReported" />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

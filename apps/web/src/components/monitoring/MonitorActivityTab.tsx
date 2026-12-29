import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../shared/EntityLink';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { formatTimeAgo } from '@/lib/formatTime';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import AccessDenied from '../shared/AccessDenied';
import { readBody, useRead } from '../shared/states/useRead';
import { ReadRegion } from '../shared/states/ReadRegion';
import { StateRegion } from '../shared/states/StateRegion';
// Initializes the shared i18next singleton — same reasoning as the sibling
// monitoring components (see MonitorEditor.tsx).
import '../../lib/i18n';

type MonitorLastState = 'ok' | 'breach' | 'unknown';

export interface MonitorActivityRow {
  deviceId: string;
  deviceName: string;
  lastState: MonitorLastState;
  lastEvaluatedAt: string | null;
  currentEpisodeId: string | null;
  openSince: string | null;
  episodesInWindow: number;
  windowStartedAt: string | null;
  escalatedAt: string | null;
  escalationAlertId: string | null;
  responsesPaused: boolean;
  resetAt: string | null;
  resetBy: string | null;
}

export interface MonitorEpisodeView {
  id: string;
  deviceId: string;
  deviceName: string | null;
  orgId: string;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  alertId: string | null;
  responseRunId: string | null;
  responseOutcome: string | null;
}

export interface MonitorActivityTabProps {
  monitorId: string;
  /** Renders "N / threshold" for the episodes-in-window column when set. */
  recurrenceThreshold?: number | null;
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

const STATE_STYLES: Record<MonitorLastState, string> = {
  ok: 'bg-success/15 text-success border-success/30',
  breach: 'bg-destructive/15 text-destructive border-destructive/30',
  unknown: 'bg-muted text-muted-foreground border-border',
};

// Only the reasons/outcomes this UI has copy for are mapped to a translation
// key; anything else (e.g. `device_deleted`, a real end reason with no
// dedicated i18n key per the #5290 spec) falls back to the raw wire value
// rather than throwing or rendering a blank cell.
const END_REASON_KEYS: Record<string, string> = {
  recovered: 'recovered',
  monitor_detached: 'monitorDetached',
};

const OUTCOME_KEYS: Record<string, string> = {
  queued: 'queued',
  completed: 'completed',
  failed: 'failed',
  skipped_paused: 'skippedPaused',
  skipped_no_response: 'skippedNoResponse',
};

function sortEpisodesNewestFirst(episodes: MonitorEpisodeView[]): MonitorEpisodeView[] {
  return [...episodes].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
}

/** A list answer. Another shape is not a read, so it is not shown as "nothing yet". */
async function loadRows<T>(url: string, signal: AbortSignal): Promise<T[]> {
  const body = await readBody<{ data?: unknown }>(await fetchWithAuth(url, { signal }));
  if (!Array.isArray(body?.data)) throw new Error('monitor activity response has no list');
  return body.data as T[];
}

const loadActivity = (url: string, signal: AbortSignal) => loadRows<MonitorActivityRow>(url, signal);
const loadEpisodes = async (url: string, signal: AbortSignal) =>
  sortEpisodesNewestFirst(await loadRows<MonitorEpisodeView>(url, signal));

/** The episodes of the opened device, read each time it is opened. */
function DeviceEpisodes({ monitorId, deviceId }: { monitorId: string; deviceId: string }) {
  const { t } = useTranslation('monitoring');
  const { data: episodes, error, reload } = useRead(`/monitor-definitions/${monitorId}/episodes?deviceId=${deviceId}`, loadEpisodes);
  return (
    <StateRegion label={t('activity.episodes.title')} className="mt-2">
      {error?.kind === 'forbidden' ? (
        <AccessDenied testId={`monitor-activity-episodes-denied-${deviceId}`} />
      ) : error ? (
        <ReadFailed
          message={t('activity.episodes.loadFailed')}
          onRetry={reload}
          testId={`monitor-activity-episodes-error-${deviceId}`}
          retryTestId={`monitor-activity-episodes-retry-${deviceId}`}
        />
      ) : !episodes ? (
        <p className="text-xs text-muted-foreground" data-state-loading="">{t('editor.loading')}</p>
      ) : episodes.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('activity.episodes.empty')}</p>
      ) : (
        <ul className="space-y-1">
          {episodes.map((ep) => (
            <li
              key={ep.id}
              data-testid={`monitor-activity-episode-${ep.id}`}
              className="flex flex-wrap items-center justify-between gap-2 border-b py-1.5 text-xs last:border-b-0"
            >
              <span>{formatTimeAgo(ep.startedAt)}</span>
              <span>
                {ep.endReason
                  ? END_REASON_KEYS[ep.endReason]
                    ? t(/* i18n-dynamic */ `activity.episodes.endReason.${END_REASON_KEYS[ep.endReason]}`)
                    : ep.endReason
                  : '—'}
              </span>
              <span>
                {ep.responseOutcome
                  ? OUTCOME_KEYS[ep.responseOutcome]
                    ? t(/* i18n-dynamic */ `activity.episodes.outcome.${OUTCOME_KEYS[ep.responseOutcome]}`)
                    : ep.responseOutcome
                  : '—'}
              </span>
              {ep.alertId
                ? <EntityLink kind="alert" id={ep.alertId} name={t('activity.episodes.openAlert')} />
                : <span>{t('activity.episodes.noAlert')}</span>}
            </li>
          ))}
        </ul>
      )}
    </StateRegion>
  );
}

export default function MonitorActivityTab({ monitorId, recurrenceThreshold }: MonitorActivityTabProps) {
  const { t } = useTranslation('monitoring');
  const read = useRead(`/monitor-definitions/${monitorId}/devices`, loadActivity, { keepOnFailure: (rows) => rows.length > 0 });
  const [expandedDeviceId, setExpandedDeviceId] = useState<string | null>(null);
  const [resettingDeviceId, setResettingDeviceId] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);

  const handleReset = async (deviceId: string) => {
    setResetting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/monitor-definitions/${monitorId}/devices/${deviceId}/reset`, { method: 'POST' }),
        errorFallback: t('activity.reset.error'),
        successMessage: t('activity.reset.success'),
        onUnauthorized: UNAUTHORIZED,
      });
      setResettingDeviceId(null);
      read.reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('activity.reset.error'));
    } finally {
      setResetting(false);
    }
  };

  const resettingRow = read.data?.find((r) => r.deviceId === resettingDeviceId);

  return (
    <ReadRegion read={read} label={t('activity.title')} errorTitle={t('activity.loadFailed')} layout="rows" testId="monitor-activity">
    {(rows) => rows.length === 0 ? (
      <div className="rounded-lg border bg-card p-8 text-center" data-testid="monitor-activity-empty">
        <p className="text-sm font-medium">{t('activity.empty.title')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('activity.empty.body')}</p>
      </div>
    ) : (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs" data-testid="monitor-activity-tab">
      <h2 className="text-sm font-semibold">{t('activity.title')}</h2>
      <table className="w-full text-sm">
        <thead className="text-left text-xs font-medium uppercase text-muted-foreground">
          <tr>
            <th className="py-1">{t('activity.columns.device')}</th>
            <th className="py-1">{t('activity.columns.state')}</th>
            <th className="py-1">{t('activity.columns.openSince')}</th>
            <th className="py-1">{t('activity.columns.episodesInWindow')}</th>
            <th className="py-1">{t('activity.columns.escalated')}</th>
            <th className="py-1">{t('activity.columns.responses')}</th>
            <th className="py-1" />
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => {
            const escalated = row.escalatedAt != null;
            const expanded = expandedDeviceId === row.deviceId;
            return (
              <Fragment key={row.deviceId}>
                <tr data-testid={`monitor-activity-row-${row.deviceId}`}>
                  <td className="py-2">
                    <button
                      type="button"
                      data-testid={`monitor-activity-expand-${row.deviceId}`}
                      onClick={() => setExpandedDeviceId(expanded ? null : row.deviceId)}
                      className="font-medium text-primary hover:underline"
                    >
                      {row.deviceName}
                    </button>
                  </td>
                  <td className="py-2">
                    <span
                      data-testid={`monitor-activity-state-${row.deviceId}`}
                      className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${STATE_STYLES[row.lastState]}`}
                    >
                      {t(/* i18n-dynamic */ `activity.state.${row.lastState}`)}
                    </span>
                  </td>
                  <td className="py-2" data-testid={`monitor-activity-open-since-${row.deviceId}`}>
                    {row.openSince ? formatTimeAgo(row.openSince) : '—'}
                  </td>
                  <td className="py-2" data-testid={`monitor-activity-episodes-count-${row.deviceId}`}>
                    {recurrenceThreshold ? `${row.episodesInWindow} / ${recurrenceThreshold}` : row.episodesInWindow}
                  </td>
                  <td className="py-2">
                    {escalated && (
                      <span
                        data-testid={`monitor-activity-escalated-${row.deviceId}`}
                        className="inline-flex items-center rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-medium text-warning"
                      >
                        {t('activity.columns.escalated')}
                      </span>
                    )}
                  </td>
                  <td className="py-2">
                    {row.responsesPaused ? (
                      <span data-testid={`monitor-activity-paused-${row.deviceId}`} className="text-xs text-warning">
                        {t('activity.responses.paused')}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">{t('activity.responses.active')}</span>
                    )}
                  </td>
                  <td className="py-2 text-right">
                    {escalated && (
                      <button
                        type="button"
                        data-testid={`monitor-activity-reset-${row.deviceId}`}
                        onClick={() => setResettingDeviceId(row.deviceId)}
                        className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                      >
                        {t('activity.reset.button')}
                      </button>
                    )}
                  </td>
                </tr>
                {expanded && (
                  <tr>
                    <td colSpan={7} className="bg-muted/30 px-4 py-3" data-testid={`monitor-activity-episodes-${row.deviceId}`}>
                      <h3 className="text-xs font-semibold uppercase text-muted-foreground">{t('activity.episodes.title')}</h3>
                      <DeviceEpisodes monitorId={monitorId} deviceId={row.deviceId} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>

      <ConfirmDialog
        open={resettingDeviceId != null}
        onClose={() => setResettingDeviceId(null)}
        onConfirm={() => resettingDeviceId && void handleReset(resettingDeviceId)}
        title={t('activity.reset.button')}
        message={t('activity.reset.confirm', { device: resettingRow?.deviceName ?? '' })}
        confirmLabel={t('activity.reset.button')}
        isLoading={resetting}
        variant="warning"
        confirmTestId="monitor-activity-reset-confirm"
      />
    </div>
    )}
    </ReadRegion>
  );
}

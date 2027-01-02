import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../shared/EntityLink';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Drawer } from '../shared/Drawer';
import ReadFailed from '../shared/ReadFailed';
import AccessDenied from '../shared/AccessDenied';
import { readBody, useRead } from '../shared/states/useRead';
import { ReadRegion } from '../shared/states/ReadRegion';
import { StateRegion } from '../shared/states/StateRegion';
import MonitorDevicesList from './MonitorDevicesList';
// Initializes the shared i18next singleton — same reasoning as the sibling
// monitoring components (see MonitorEditor.tsx).
import '../../lib/i18n';

type MonitorLastState = 'ok' | 'breach' | 'unknown';

export interface MonitorActivityRow {
  deviceId: string;
  deviceName: string;
  /** Whose device it is; an older server does not say it. */
  orgId?: string;
  /** False where the policy that wins on the device switches the monitor off. */
  enabled: boolean;
  sourcePolicyId: string | null;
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
  /** The organization of the monitor; null for one that is for every organization. */
  orgId?: string | null;
  /** Renders "N / threshold" for the episodes-in-window column when set. */
  recurrenceThreshold?: number | null;
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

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
async function loadList<T>(url: string, signal: AbortSignal): Promise<{ data: T[]; hasMore?: unknown }> {
  const body = await readBody<{ data?: unknown; hasMore?: unknown }>(await fetchWithAuth(url, { signal }));
  if (!Array.isArray(body?.data)) throw new Error('monitor activity response has no list');
  return { data: body.data as T[], hasMore: body.hasMore };
}

/** The server looks at this many devices, and lists those of them that the monitor covers. */
export const MAX_COVERED_DEVICES = 1000;

export interface CoveredDevices {
  devices: MonitorActivityRow[];
  /** There are devices that the server did not look at: the monitor may cover more. */
  hasMore: boolean;
}

/** The devices a monitor covers, evaluated or not. An older server does not say `hasMore`; there the length tells. */
export async function loadCoveredDevices(url: string, signal: AbortSignal): Promise<CoveredDevices> {
  const { data, hasMore } = await loadList<MonitorActivityRow>(url, signal);
  return { devices: data, hasMore: typeof hasMore === 'boolean' ? hasMore : data.length >= MAX_COVERED_DEVICES };
}
const loadEpisodes = async (url: string, signal: AbortSignal) =>
  sortEpisodesNewestFirst((await loadList<MonitorEpisodeView>(url, signal)).data);

const EPISODE_COLUMNS = ['startedAt', 'endReason', 'response', 'alert'] as const;
/** The columns of an episode; on a phone its values stand one below the other. */
const EPISODE_GRID = 'gap-x-3 gap-y-1 text-xs sm:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,5fr)_minmax(0,4fr)]';

/** A value under its heading: beside it on a phone, and from `sm` up read out with it. */
function EpisodeValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 sm:block">
      <span className="shrink-0 text-muted-foreground sm:sr-only">{label}</span>{' '}
      <span className="min-w-0 break-words text-right sm:text-left">{children}</span>
    </div>
  );
}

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
        <>
          {/* Each value below has its heading for a screen reader. */}
          <div aria-hidden="true" data-testid="monitor-activity-episodes-columns" className={`hidden border-b pb-1.5 font-medium text-muted-foreground sm:grid ${EPISODE_GRID}`}>
            {EPISODE_COLUMNS.map((column) => (
              <span key={column} className="min-w-0 break-words">{t(/* i18n-dynamic */ `activity.episodes.columns.${column}`)}</span>
            ))}
          </div>
          <ul>
            {episodes.map((ep) => (
              <li
                key={ep.id}
                data-testid={`monitor-activity-episode-${ep.id}`}
                className={`grid items-baseline border-b py-2 last:border-b-0 ${EPISODE_GRID}`}
              >
                <EpisodeValue label={t('activity.episodes.columns.startedAt')}>
                  {formatDateTime(ep.startedAt, { dateStyle: 'medium', timeStyle: 'short' })}
                </EpisodeValue>
                <EpisodeValue label={t('activity.episodes.columns.endReason')}>
                  {ep.endReason
                    ? END_REASON_KEYS[ep.endReason]
                      ? t(/* i18n-dynamic */ `activity.episodes.endReason.${END_REASON_KEYS[ep.endReason]}`)
                      : ep.endReason
                    : '—'}
                </EpisodeValue>
                <EpisodeValue label={t('activity.episodes.columns.response')}>
                  {ep.responseOutcome
                    ? OUTCOME_KEYS[ep.responseOutcome]
                      ? t(/* i18n-dynamic */ `activity.episodes.outcome.${OUTCOME_KEYS[ep.responseOutcome]}`)
                      : ep.responseOutcome
                    : '—'}
                </EpisodeValue>
                <EpisodeValue label={t('activity.episodes.columns.alert')}>
                  {ep.alertId
                    ? <EntityLink kind="alert" id={ep.alertId} name={t('activity.episodes.openAlert')} />
                    : t('activity.episodes.noAlert')}
                </EpisodeValue>
              </li>
            ))}
          </ul>
        </>
      )}
    </StateRegion>
  );
}

export default function MonitorActivityTab({ monitorId, orgId = null, recurrenceThreshold }: MonitorActivityTabProps) {
  const { t } = useTranslation('monitoring');
  const read = useRead(`/monitor-definitions/${monitorId}/devices`, loadCoveredDevices, { keepOnFailure: ({ devices }) => devices.length > 0 });
  const [episodesOf, setEpisodesOf] = useState<MonitorActivityRow | null>(null);
  // The device the question was asked for, whatever the list reads meanwhile.
  const [resetOf, setResetOf] = useState<MonitorActivityRow | null>(null);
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
      setResetOf(null);
      read.reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('activity.reset.error'));
    } finally {
      setResetting(false);
    }
  };

  return (
    <ReadRegion read={read} label={t('activity.title')} errorTitle={t('activity.loadFailed')} layout="rows" testId="monitor-activity">
      {({ devices, hasMore }) => devices.length === 0 ? (
        <div className="rounded-lg border bg-card p-8 text-center" data-testid="monitor-activity-empty">
          <p className="text-sm font-medium">
            {hasMore ? t('devices.noneOfFirst', { formatted: formatNumber(MAX_COVERED_DEVICES) }) : t('devices.empty')}
          </p>
        </div>
      ) : (
        <div className="space-y-4" data-testid="monitor-activity-tab">
          <MonitorDevicesList
            key={monitorId}
            monitorId={monitorId}
            devices={devices}
            hasMore={hasMore}
            orgId={orgId}
            recurrenceThreshold={recurrenceThreshold}
            onShowEpisodes={setEpisodesOf}
            onReset={setResetOf}
          />
          <Drawer
            open={episodesOf !== null}
            onClose={() => setEpisodesOf(null)}
            title={t('activity.episodes.titleOf', { device: episodesOf?.deviceName ?? '' })}
            dataTestId="monitor-activity-episodes"
          >
            <div
              role="region"
              aria-label={episodesOf?.deviceName ?? ''}
              tabIndex={0}
              className="min-h-0 flex-1 overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              {episodesOf && <DeviceEpisodes monitorId={monitorId} deviceId={episodesOf.deviceId} />}
            </div>
          </Drawer>
          <ConfirmDialog
            open={resetOf !== null}
            onClose={() => setResetOf(null)}
            onConfirm={() => resetOf && void handleReset(resetOf.deviceId)}
            title={t('activity.reset.button')}
            message={t('activity.reset.confirm', { device: resetOf?.deviceName ?? '' })}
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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, TrendingUp } from 'lucide-react';
import type { MetricAnomalyEpisodeDto, MetricAnomalyEpisodeListResponse } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useRecordOrgId } from '@/hooks/useRecordOrg';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useMayChangeOrganization } from '../settings/PermissionFieldset';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import { useOrgStore } from '../../stores/orgStore';
import { Trans, useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import AnomalyEpisodeCard, { anomalyKindLabel } from './AnomalyEpisodeCard';
import { formatMetricValue } from './anomalyEpisodeSentence';
import '../../lib/i18n';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { useListFocus } from '../shared/list/useListFocus';
import { useDeviceTimezone } from './deviceTimezone';

type DeviceAnomaliesPanelProps = {
  deviceId: string;
  compact?: boolean;
  focusedAnomalyId?: string;
  /** Fired after a resolve/dismiss/promote/unsnooze lands, so the parent can refresh tab badge counts. */
  onChanged?: () => void;
};

/** What one read of the list answers. */
type EpisodeRead = {
  rows: MetricAnomalyEpisodeDto[];
  /** The episode to ring: `ref` can be an episode id or the id of one of its detections. */
  focusedEpisodeId: string | null;
  /** A9: a `ref` without an episode (a detection that predates episode grouping), shown read-only. */
  legacyRow: LegacyAnomalyRow | null;
};

type Filter = 'open' | 'closed' | 'all';

/** A9: refresh cadence while an open episode is on screen and the tab is visible. */
const EPISODE_POLL_MS = 60_000;

/** The fields the A9 fallback reads from the legacy per-row serializer (routes/devices/anomalies.ts). */
type LegacyAnomalyRow = {
  id: string;
  metricName: string;
  anomalyType: string;
  windowStart: string;
  observedValue: number;
  baselineValue: number | null;
};

export default function DeviceAnomaliesPanel({
  deviceId, compact = false, focusedAnomalyId, onChanged,
}: DeviceAnomaliesPanelProps) {
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const recordOrgId = useRecordOrgId();
  const mlFlags = useMlFeatureFlags(recordOrgId);
  const headerOrgId = useOrgStore((state) => state.currentOrgId);
  // Where detection is switched on: the settings of the device's own organization.
  const settingsOrgId = recordOrgId ?? headerOrgId;
  // Sent to the settings is who can open and change them. Until that is known, neither sentence stands there.
  const settingsOpen = useOpensRecords().org;
  const mayChangeSettings = useMayChangeOrganization();
  const maySwitchOn = settingsOpen && mayChangeSettings;
  const sessionKnown = useJwtClaims().status === 'resolved';
  const accessKnown = usePermissions().permissions !== undefined && sessionKnown;
  const [filter, setFilter] = useState<Filter>('open');
  const [hasClosed, setHasClosed] = useState(false);
  const anomaliesDisabled = mlFlags.isDisabled('ml.anomalies.enabled');

  const effectiveFilter: Filter = focusedAnomalyId ? 'all' : filter;
  const shown = focusedAnomalyId ? 99 : compact ? 3 : 25;
  // One more than is shown is asked for: it tells whether there are older ones.
  const limit = shown + 1;

  const readLegacyRow = useCallback(async (anomalyId: string): Promise<LegacyAnomalyRow | null> => {
    try {
      const response = await fetchWithAuth(`/devices/${deviceId}/anomalies?status=all&limit=100`);
      if (!response.ok) {
        console.warn('[DeviceAnomaliesPanel] legacy anomaly lookup failed', response.status);
        return null;
      }
      const json = (await response.json()) as { data?: LegacyAnomalyRow[] };
      return Array.isArray(json?.data) ? json.data.find((row) => row.id === anomalyId) ?? null : null;
    } catch (err) {
      console.warn('[DeviceAnomaliesPanel] legacy anomaly lookup failed', err);
      return null; // best-effort; the episode list still renders
    }
  }, [deviceId]);

  const params = new URLSearchParams({ status: effectiveFilter, limit: String(limit) });
  if (focusedAnomalyId) params.set('ref', focusedAnomalyId);
  const read = useRead<EpisodeRead>(
    mlFlags.loaded && !anomaliesDisabled ? `/devices/${deviceId}/anomaly-episodes?${params.toString()}` : null,
    async (url, signal) => {
      const json = await readBody<Partial<MetricAnomalyEpisodeListResponse>>(await fetchWithAuth(url, { signal }));
      const resolved = typeof json?.focusedEpisodeId === 'string' ? json.focusedEpisodeId : null;
      return {
        rows: Array.isArray(json?.data) ? json.data : [],
        focusedEpisodeId: resolved,
        legacyRow: focusedAnomalyId && resolved === null ? await readLegacyRow(focusedAnomalyId) : null,
      };
    },
    { keepOnFailure: (data) => data.rows.length > 0 || data.legacyRow !== null },
  );
  const { data, reload } = read;

  // What an action answered, drawn over the list it was pressed in until the list is read again.
  const [changed, setChanged] = useState<{ over: EpisodeRead | null; rows: MetricAnomalyEpisodeDto[] }>({ over: null, rows: [] });
  const dataRef = useRef(data);
  dataRef.current = data;
  const rows = useMemo(() => {
    const changes = changed.over === data ? changed.rows : [];
    return (data?.rows ?? []).flatMap((row) => {
      const updated = changes.find((e) => e.id === row.id);
      // A resolve/dismiss can move the episode out of the filter: Open no longer has it.
      return updated && effectiveFilter === 'open' && !updated.ongoing ? [] : [updated ?? row];
    });
  }, [changed, data, effectiveFilter]);
  const episodes = useMemo(() => rows.slice(0, shown), [rows, shown]);
  const more = rows.length > shown;

  const checkHasClosed = useCallback(async () => {
    try {
      // Same predicate the "Recently closed" pill uses (W02 status=closed:
      // resolved/dismissed within the last 7 days), so the link never leads to
      // an empty list.
      const response = await fetchWithAuth(`/devices/${deviceId}/anomaly-episodes?status=closed&limit=1`);
      if (!response.ok) {
        console.warn('[DeviceAnomaliesPanel] recently-closed check failed', response.status);
        return;
      }
      const json = (await response.json()) as Partial<MetricAnomalyEpisodeListResponse>;
      setHasClosed(Array.isArray(json?.data) && json.data.length > 0);
    } catch (err) {
      // Best-effort; the "show recently closed" link simply stays hidden.
      console.warn('[DeviceAnomaliesPanel] recently-closed check failed', err);
    }
  }, [deviceId]);

  const isEmpty = data !== null && episodes.length === 0;
  useEffect(() => {
    if (compact || effectiveFilter !== 'open' || !isEmpty) return;
    void checkHasClosed();
  }, [checkHasClosed, compact, effectiveFilter, isEmpty]);

  const visible = useMemo(
    () => (compact ? episodes.filter((e) => e.ongoing).slice(0, 3) : episodes),
    [compact, episodes],
  );

  // A9: an ongoing episode changes under the tech's eyes (it extends, clears,
  // or gets closed by a colleague). Refresh every 60 s while one is shown and
  // the tab is visible; a hidden tab skips the tick, and unmount clears it.
  const showsOpenEpisode = visible.some((e) => e.ongoing);
  useEffect(() => {
    if (!showsOpenEpisode) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') reload();
    }, EPISODE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [showsOpenEpisode, reload]);

  function handleChanged(updated: MetricAnomalyEpisodeDto) {
    onChanged?.();
    const over = dataRef.current;
    setChanged((prev) => ({ over, rows: [...(prev.over === over ? prev.rows.filter((e) => e.id !== updated.id) : []), updated] }));
    // Always: a read that is under way can be older than the change. It brings the next older one too.
    reload();
  }

  const title = t('deviceAnomaliesPanel.metricAnomalies');
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, title);

  if (anomaliesDisabled) {
    return (
      <div className={`rounded-lg border bg-card shadow-xs ${compact ? 'p-4' : 'p-6'}`}>
        <div className="flex items-center gap-2">
          <TrendingUp className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">{title}</h3>
        </div>
        <div className="mt-5 rounded-md border border-dashed p-6 text-center">
          <p className="text-sm font-medium">{t('deviceAnomaliesPanel.anomalyDetectionDisabled')}</p>
          {maySwitchOn && settingsOrgId && (
            <p className="mt-1 text-sm text-muted-foreground">
              <Trans
                i18nKey="deviceAnomaliesPanel.anomalyDetectionDisabledHint"
                t={t}
                components={{
                  orgLink: (
                    <a
                      href={`/settings/organizations/${settingsOrgId}#ai`}
                      className="underline hover:text-foreground"
                    />
                  ),
                }}
              />
            </p>
          )}
          {!maySwitchOn && accessKnown && (
            <p className="mt-1 text-sm text-muted-foreground">{t('deviceAnomaliesPanel.anomalyDetectionDisabledOther')}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className={`rounded-lg border bg-card shadow-xs ${compact ? 'p-4' : 'p-6'}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <TrendingUp className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">{title}</h3>
        </div>
        {!compact && mlFlags.loaded && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-md border p-0.5 text-sm">
              {(['open', 'closed', 'all'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={filter === f && !focusedAnomalyId}
                  onClick={() => setFilter(f)}
                  className={`rounded px-2 py-1 ${filter === f && !focusedAnomalyId ? 'bg-muted font-medium' : 'text-muted-foreground'}`}
                >
                  {f === 'open' ? t('deviceAnomaliesPanel.filterOpen') : f === 'closed' ? t('deviceAnomaliesPanel.filterRecentlyClosed') : t('deviceAnomaliesPanel.filterAll')}
                </button>
              ))}
            </div>
            <button type="button" aria-disabled={read.loading} onClick={() => { if (!read.loading) reload(); }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border text-muted-foreground hover:bg-muted hover:text-foreground"
              title={t('deviceAnomaliesPanel.refreshAnomalies')} aria-label={t('deviceAnomaliesPanel.refreshAnomalies')}>
              <RefreshCw className={`h-4 w-4 ${read.loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        )}
      </div>

      <div className="mt-5">
        <ReadRegion
          read={read}
          label={title}
          errorTitle={t('deviceAnomaliesPanel.failedToLoadMetricAnomalies')}
          layout="cards"
          size={compact ? 'sm' : 'md'}
          testId="device-anomalies"
        >
          {({ legacyRow, focusedEpisodeId }) => (
            <div className="space-y-5">
              {legacyRow && (
                // A9: read-only — the web UI offers no per-row actions (spec §8.4).
                <div data-testid="anomaly-legacy-detection" className="rounded-md border border-primary/60 bg-primary/5 p-4 ring-2 ring-primary/20">
                  <p className="text-sm font-medium">
                    {anomalyKindLabel(legacyRow.anomalyType, t)} · <span className="font-mono text-xs">{legacyRow.metricName}</span>
                    {' · '}
                    {formatDateTime(new Date(legacyRow.windowStart), { timeZone: timezone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </p>
                  <p className="mt-1 text-sm tabular-nums">
                    {formatMetricValue(legacyRow.metricName, legacyRow.observedValue)}
                    {legacyRow.baselineValue != null && ` · ${t('deviceAnomaliesPanel.baseline')} ${formatMetricValue(legacyRow.metricName, legacyRow.baselineValue)}`}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">{t('deviceAnomaliesPanel.legacyDetectionNote')}</p>
                </div>
              )}

              {visible.length === 0 ? !legacyRow && (
                <div className="rounded-md border border-dashed p-6 text-center">
                  <p className="text-sm font-medium">
                    {effectiveFilter === 'open' ? t('deviceAnomaliesPanel.noOpenAnomalies')
                      : effectiveFilter === 'closed' ? t('deviceAnomaliesPanel.noRecentlyClosedAnomalies')
                        : t('deviceAnomaliesPanel.noAnomaliesRecorded')}
                  </p>
                  {!compact && effectiveFilter === 'open' && <p className="text-sm text-muted-foreground">{t('deviceAnomaliesPanel.recentMetricRollupsAreWithinBaseline')}</p>}
                  {!compact && effectiveFilter === 'open' && hasClosed && (
                    <button type="button" onClick={() => setFilter('closed')} className="mt-3 text-sm font-medium text-primary hover:underline">
                      {t('deviceAnomaliesPanel.showRecentlyClosed')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  {visible.map((ep) => (
                    <AnomalyEpisodeCard
                      key={ep.id}
                      deviceId={deviceId}
                      episode={ep}
                      compact={compact}
                      focused={focusedEpisodeId !== null && ep.id === focusedEpisodeId}
                      onChanged={handleChanged}
                      onStale={reload}
                    />
                  ))}
                  {more && (
                    <p className="text-sm text-muted-foreground">{t('deviceAnomaliesPanel.newestShown', { count: visible.length })}</p>
                  )}
                </div>
              )}
            </div>
          )}
        </ReadRegion>
      </div>
    </div>
  );
}

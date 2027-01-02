import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch, useRecordOrgId } from '@/hooks/useRecordOrg';
import { fetchSystemTools, systemToolsTimeoutMs } from '@/lib/systemToolsFetch';
import { Dialog } from '../shared/Dialog';
import { formatNumber } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '../../lib/permissions';
import { useDeviceTimezone } from './deviceTimezone';
import { friendlyFetchError } from '@/lib/utils';
import { throwIfNotOk } from '@/lib/httpError';

type Row = { name: string; pid: number; cpu: number; ramMb: number; diskBps?: number; netBps?: number };
type SortKey = 'cpu' | 'ramMb';

type Props = {
  deviceId: string;
  at: string; // ISO timestamp of the clicked chart point
  onClose: () => void;
};

// Why a sample-less drilldown is empty:
// - 'none-recorded': the device has never recorded any process sample
//   (e.g. the sampler hasn't run / isn't shipping yet) — issue #1722.
// - 'none-near-time': samples exist, but none at-or-before the clicked time
//   (the click predates the first sample).
type EmptyKind = null | 'none-recorded' | 'none-near-time';

export default function ProcessDrilldownPanel({ deviceId, at, onClose }: Props) {
  const fetchWithAuth = useRecordFetch();
  const recordOrgId = useRecordOrgId();
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  // The Live listing runs a command on the device (GET /system-tools/...,
  // devices.execute on the API); read-only roles keep the recorded samples.
  const { can } = usePermissions();
  const canViewLive = can('devices', 'execute');
  const [rows, setRows] = useState<Row[]>([]);
  const [sampleTime, setSampleTime] = useState<string | null>(null);
  const [emptyKind, setEmptyKind] = useState<EmptyKind>(null);
  const [sortKey, setSortKey] = useState<SortKey>('cpu');
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, live ? t('processDrilldownPanel.errors.liveProcesses') : t('processDrilldownPanel.errors.processSample'));

  useEffect(() => {
    // `cancelled` guards against a slow/older response clobbering newer state
    // (e.g. toggling Live on→off fast) or setting state after unmount.
    let cancelled = false;

    (async () => {
      setLoading(true);
      setError(undefined);
      setEmptyKind(null);
      try {
        if (live) {
          // On-demand process listing lives under /system-tools; the agent
          // already returns CPU-desc order by default (sortBy/sortDesc aren't
          // accepted query params here).
          const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/processes?limit=16`, { orgIdOverride: recordOrgId }, systemToolsTimeoutMs(60));
          throwIfNotOk(res);
          const json = await res.json();
          // The on-demand endpoint returns { data: [...processes], meta } — the
          // process array lives directly under `data`.
          const procs = (Array.isArray(json.data)
            ? json.data
            : json.processes ?? json.data?.processes ?? []) as Array<Record<string, unknown>>;
          if (cancelled) return;
          setRows(procs.map((p) => ({
            name: String(p.name ?? ''),
            pid: Number(p.pid ?? 0),
            cpu: Number(p.cpuPercent ?? p.cpu ?? 0),
            ramMb: Number(p.memoryMb ?? p.ramMb ?? 0),
          })));
          setSampleTime(null);
          setEmptyKind(null);
        } else {
          const res = await fetchWithAuth(`/devices/${deviceId}/process-samples?at=${encodeURIComponent(at)}`);
          throwIfNotOk(res);
          const json = await res.json();
          if (cancelled) return;
          if (!json.sample) {
            setRows([]);
            setSampleTime(null);
            // The API tells us whether the device has ANY recorded sample so we
            // can disambiguate the empty state (issue #1722).
            setEmptyKind(json.hasAnySample ? 'none-near-time' : 'none-recorded');
            return;
          }
          setRows((json.sample.topProcesses ?? []) as Row[]);
          setSampleTime(json.sample.timestamp);
          setEmptyKind(null);
        }
      } catch (err) {
        if (!cancelled) setError(err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [deviceId, at, live, recordOrgId, stableT]);

  const sorted = useMemo(
    () => [...rows].sort((a, b) => (sortKey === 'cpu' ? b.cpu - a.cpu : b.ramMb - a.ramMb)),
    [rows, sortKey]
  );

  return (
    <Dialog open onClose={onClose} title={t('processDrilldownPanel.title')} maxWidth="lg">
      <div className="p-4" data-testid="process-drilldown-panel">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold">{t('processDrilldownPanel.title')}</h3>
          {canViewLive && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={live}
                onChange={(e) => setLive(e.target.checked)}
                data-testid="process-drilldown-live-toggle"
              />
              {t('processDrilldownPanel.live')}
            </label>
          )}
        </div>

        <p className="mt-1 text-xs text-muted-foreground" data-testid="process-drilldown-sample-time">
          {/* Suppressed on error so the red error banner below isn't contradicted
              by a stale "no sample" subtitle (the catch sets neither sampleTime
              nor emptyKind). */}
          {error
            ? ''
            : live
              ? t('processDrilldownPanel.subtitle.liveNow')
              : sampleTime
                ? t('processDrilldownPanel.subtitle.nearestSample', { time: formatDateTime(sampleTime, { timeZone: timezone }) })
                : emptyKind === 'none-recorded'
                  ? t('processDrilldownPanel.subtitle.noneRecorded')
                  : emptyKind === 'none-near-time'
                    ? t('processDrilldownPanel.subtitle.noneNearTime')
                    : t('processDrilldownPanel.subtitle.noSample')}
        </p>

        <div className="mt-3 flex gap-2 text-sm">
          <button type="button" onClick={() => setSortKey('cpu')} aria-pressed={sortKey === 'cpu'} className={sortKey === 'cpu' ? 'font-semibold' : ''}>CPU</button>
          <button type="button" onClick={() => setSortKey('ramMb')} aria-pressed={sortKey === 'ramMb'} className={sortKey === 'ramMb' ? 'font-semibold' : ''}>RAM</button>
        </div>

        {error && <p className="mt-3 text-sm text-destructive-ink">{error}</p>}
        {loading && <p className="mt-3 text-sm text-muted-foreground">{t('common:states.loading')}</p>}

        <table className="mt-3 w-full text-sm">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th>{t('processDrilldownPanel.table.process')}</th><th>{t('processDrilldownPanel.table.pid')}</th><th>{t('processDrilldownPanel.table.cpu')}</th><th>{t('processDrilldownPanel.table.ram')}</th>
            </tr>
          </thead>
          <tbody>
            {!loading && sorted.length === 0 && !error && (
              <tr data-testid="process-drilldown-empty">
                <td colSpan={4} className="py-4 text-center text-muted-foreground">
                  {live
                    ? t('processDrilldownPanel.empty.live')
                    : emptyKind === 'none-recorded'
                      ? t('processDrilldownPanel.empty.noneRecorded')
                      : t('processDrilldownPanel.empty.noneNearTime')}
                </td>
              </tr>
            )}
            {sorted.map((r, i) => (
              <tr key={r.pid} data-testid={`process-drilldown-row-${i}`}>
                <td>{r.name}</td>
                <td>{r.pid}</td>
                <td>{formatNumber(r.cpu, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                <td>{Math.round(r.ramMb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Dialog>
  );
}

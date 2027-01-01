import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  RefreshCw,
  ScanSearch,
  XCircle
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ENABLE_EDR_INTEGRATIONS, ENABLE_ENDPOINT_AV_FEATURES } from '../../lib/featureFlags';
import { friendlyFetchError } from '../../lib/utils';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { handleActionError, runAction } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import DeviceSecurityStatus from '../security/DeviceSecurityStatus';
import RecoveryKeysPanel from '../security/RecoveryKeysPanel';
import { DeviceThreats } from '../security/threats/DeviceThreats';
import DeviceEdrPanel from './DeviceEdrPanel';
import TpmKeyPanel from './TpmKeyPanel';

type ScanStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';

type ScanRecord = {
  id: string;
  scanType: 'quick' | 'full' | 'custom';
  status: ScanStatus;
  startedAt: string | null;
  finishedAt: string | null;
  threatsFound: number;
  /** #10057 gap 2: set on a Scan now; while `queued` it waits for a free scan slot until then. */
  queueExpiresAt?: string | null;
};

type DeviceSecurityTabProps = {
  deviceId: string;
  orgId: string;
  timezone?: string;
};

const scanStatusBadge: Record<ScanStatus, string> = {
  queued: 'bg-blue-500/15 text-blue-700 border-blue-500/30',
  running: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  completed: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/40',
  failed: 'bg-red-500/15 text-red-700 border-red-500/30',
  cancelled: 'bg-muted text-muted-foreground border-border',
  expired: 'bg-muted text-muted-foreground border-border'
};

function formatDateTime(value: string | null, timezone?: string): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return formatUserDateTime(date, timezone ? { timeZone: timezone } : undefined);
}

export default function DeviceSecurityTab({ deviceId, orgId, timezone }: DeviceSecurityTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('devices');
  const [scans, setScans] = useState<ScanRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [runningFullScan, setRunningFullScan] = useState(false);
  const [cancellingScanId, setCancellingScanId] = useState<string | null>(null);
  // Grants that are not known yet hide nothing; the routes ask for this one.
  const { permissions, can } = usePermissions();
  const mayExecute = permissions === undefined || can('devices', 'execute');
  const [threatActionsSent, setThreatActionsSent] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const threats = useRef<HTMLDivElement>(null);
  const reviewThreats = () => {
    if (!threats.current) return;
    threats.current.focus({ preventScroll: true });
    scrollWithinNearest(threats.current, { block: 'start' });
  };
  const threatList = (
    <DeviceThreats ref={threats} deviceId={deviceId} orgId={orgId} refreshToken={refreshToken} onChanged={() => setThreatActionsSent((n) => n + 1)} />
  );

  const fetchSecurityData = useCallback(async () => {
    if (!ENABLE_ENDPOINT_AV_FEATURES) {
      setScans([]);
      setLoading(false);
      setError(undefined);
      return;
    }

    setLoading(true);
    setError(undefined);

    try {
      const scanRes = await fetchWithAuth(`/security/scans/${deviceId}?limit=10`);

      if (!scanRes.ok) {
        throw new Error(`${scanRes.status} ${scanRes.statusText}`);
      }

      const scanPayload = await scanRes.json();

      setScans(Array.isArray(scanPayload.data) ? scanPayload.data : []);
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchSecurityData();
  }, [fetchSecurityData]);

  const runFullScan = async () => {
    if (!ENABLE_ENDPOINT_AV_FEATURES) return;

    setRunningFullScan(true);
    setError(undefined);

    try {
      const response = await fetchWithAuth(`/security/scan/${deviceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scanType: 'full' })
      });

      // #10057 gap 2: one waiting Scan now per device; show it rather than fail.
      if (response.status === 409) {
        setError(t('deviceSecurityTab.scanAlreadyQueued'));
        await fetchSecurityData();
        return;
      }
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }

      await fetchSecurityData();
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setRunningFullScan(false);
    }
  };

  // #10057 gap 2: withdraw a Scan now that is still waiting for a scan slot.
  const cancelScan = async (scanId: string) => {
    setCancellingScanId(scanId);
    try {
      await runAction({
        request: () => fetchWithAuth(`/security/scans/${scanId}/cancel`, { method: 'POST' }),
        errorFallback: t('deviceSecurityTab.cancelScanFailed'),
        successMessage: t('deviceSecurityTab.scanCancelled'),
        friendly: (code) => (code === 'SCAN_RUNNING' ? t('deviceSecurityTab.scanAlreadyRunning') : undefined),
      });
    } catch (err) {
      handleActionError(err, t('deviceSecurityTab.cancelScanFailed'));
    } finally {
      setCancellingScanId(null);
      await fetchSecurityData();
    }
  };

  if (!ENABLE_ENDPOINT_AV_FEATURES) {
    return (
      <div className="space-y-6">
        <DeviceSecurityStatus deviceId={deviceId} showAvActions={false} onReviewThreats={reviewThreats} />
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <RecoveryKeysPanel deviceId={deviceId} timezone={timezone} />
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <TpmKeyPanel key={deviceId} deviceId={deviceId} timezone={timezone} />
        </div>
        {ENABLE_EDR_INTEGRATIONS && <DeviceEdrPanel deviceId={deviceId} orgId={orgId} timezone={timezone} threatActionsSent={threatActionsSent} />}
        {threatList}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <DeviceSecurityStatus deviceId={deviceId} showAvActions onReviewThreats={reviewThreats} />
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <RecoveryKeysPanel deviceId={deviceId} timezone={timezone} />
      </div>
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <TpmKeyPanel key={deviceId} deviceId={deviceId} timezone={timezone} />
      </div>
      {ENABLE_EDR_INTEGRATIONS && <DeviceEdrPanel deviceId={deviceId} orgId={orgId} timezone={timezone} threatActionsSent={threatActionsSent} />}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">{t('deviceSecurityTab.securityOperations')}</h3>
            <p className="text-sm text-muted-foreground">{t('deviceSecurityTab.securityOperationsDescription')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void fetchSecurityData();
                setRefreshToken((n) => n + 1);
              }}
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t('common:actions.refresh')}
            </button>
            {mayExecute && <button
              type="button"
              onClick={runFullScan}
              disabled={runningFullScan}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {runningFullScan ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}
              {t('deviceSecurityTab.runFullScan')}
            </button>}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6">
        {threatList}

        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="mb-4 flex items-center gap-2">
            <ScanSearch className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold">{t('deviceSecurityTab.recentScans')}</h3>
          </div>

          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('deviceSecurityTab.loadingScans')}
            </div>
          ) : scans.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('deviceSecurityTab.emptyScans')}</p>
          ) : (
            <div className="space-y-3">
              {scans.map((scan) => (
                <div key={scan.id} className="rounded-md border bg-background p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium capitalize">{t('deviceSecurityTab.scanType', { type: t(/* i18n-dynamic */ `deviceSecurityTab.scanTypes.${scan.scanType}`) })}</p>
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${scanStatusBadge[scan.status] ?? scanStatusBadge.failed}`}>
                      {t(/* i18n-dynamic */ `deviceSecurityTab.scanStatus.${scan.status}`)}
                    </span>
                  </div>

                  {scan.status === 'queued' && scan.queueExpiresAt && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-muted-foreground" data-testid={`scan-waiting-${scan.id}`}>
                        {t('deviceSecurityTab.waitingForSlot', { date: formatDateTime(scan.queueExpiresAt, timezone) })}
                      </p>
                      {mayExecute && <button
                        type="button"
                        data-testid={`scan-cancel-${scan.id}`}
                        onClick={() => cancelScan(scan.id)}
                        disabled={cancellingScanId === scan.id}
                        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                      >
                        {cancellingScanId === scan.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                        {t('deviceSecurityTab.cancelScan')}
                      </button>}
                    </div>
                  )}

                  <div className="mt-2 grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                    <p>{t('deviceSecurityTab.started', { date: formatDateTime(scan.startedAt, timezone) })}</p>
                    <p>{t('deviceSecurityTab.finished', { date: formatDateTime(scan.finishedAt, timezone) })}</p>
                    <p className="sm:col-span-2 flex items-center gap-1">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {t('deviceSecurityTab.threatsFound', { count: scan.threatsFound })}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

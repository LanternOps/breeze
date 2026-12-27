import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  XCircle
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ENABLE_EDR_INTEGRATIONS, ENABLE_ENDPOINT_AV_FEATURES } from '../../lib/featureFlags';
import { friendlyFetchError } from '../../lib/utils';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { handleActionError, runAction } from '../../lib/runAction';
import DeviceSecurityStatus from '../security/DeviceSecurityStatus';
import RecoveryKeysPanel from '../security/RecoveryKeysPanel';
import { ThreatActionDialog, threatActionLabel, type ThreatActionRequest } from '../security/ThreatActionDialog';
import { hasThreatRequest, runThreatRequest, threatRequestKey, useThreatRequests } from '../security/threatRequests';
import DeviceEdrPanel from './DeviceEdrPanel';
import TpmKeyPanel from './TpmKeyPanel';

type ThreatSeverity = 'low' | 'medium' | 'high' | 'critical';
type ThreatStatus = 'active' | 'quarantined' | 'removed' | 'restored';
type ScanStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';

type BreezeThreatAction = 'quarantine' | 'remove' | 'restore';

type ThreatRecord = {
  id: string;
  providerId?: string;
  deviceName?: string | null;
  deviceDisplayName?: string | null;
  name: string;
  severity: ThreatSeverity;
  status: ThreatStatus;
  detectedAt: string;
  filePath: string;
};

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

const severityBadge: Record<ThreatSeverity, string> = {
  low: 'bg-blue-500/20 text-blue-700 border-blue-500/30',
  medium: 'bg-yellow-500/20 text-yellow-800 border-yellow-500/40',
  high: 'bg-orange-500/20 text-orange-700 border-orange-500/40',
  critical: 'bg-red-500/20 text-red-700 border-red-500/40'
};

const statusBadge: Record<ThreatStatus, string> = {
  active: 'bg-red-500/15 text-red-700 border-red-500/30',
  quarantined: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  removed: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/40',
  restored: 'bg-muted text-muted-foreground border-border'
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

function compactPath(value: string): string {
  if (!value) return '-';
  if (value.length <= 48) return value;
  return `...${value.slice(-45)}`;
}

export default function DeviceSecurityTab({ deviceId, orgId, timezone }: DeviceSecurityTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('devices');
  const { t: tSecurity } = useTranslation('security');
  const [threats, setThreats] = useState<ThreatRecord[]>([]);
  const [scans, setScans] = useState<ScanRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [runningFullScan, setRunningFullScan] = useState(false);
  const [threatRequest, setThreatRequest] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  const [cancellingScanId, setCancellingScanId] = useState<string | null>(null);

  const fetchSecurityData = useCallback(async () => {
    if (!ENABLE_ENDPOINT_AV_FEATURES) {
      setThreats([]);
      setScans([]);
      setLoading(false);
      setError(undefined);
      return;
    }

    setLoading(true);
    setError(undefined);

    try {
      const [threatRes, scanRes] = await Promise.all([
        fetchWithAuth(`/security/threats/${deviceId}?limit=10`),
        fetchWithAuth(`/security/scans/${deviceId}?limit=10`)
      ]);

      if (!threatRes.ok) {
        throw new Error(`${threatRes.status} ${threatRes.statusText}`);
      }

      if (!scanRes.ok) {
        throw new Error(`${scanRes.status} ${scanRes.statusText}`);
      }

      const threatPayload = await threatRes.json();
      const scanPayload = await scanRes.json();

      setThreats(Array.isArray(threatPayload.data) ? threatPayload.data : []);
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

  const askThreatAction = (threat: ThreatRecord, action: BreezeThreatAction) => {
    if (hasThreatRequest(threatRequestKey(threat.id))) return;
    setThreatRequest({
      action,
      targets: [{
        id: threat.id,
        threatName: threat.name,
        deviceId,
        deviceName: threat.deviceName ?? null,
        deviceDisplayName: threat.deviceDisplayName,
        orgId,
      }],
    });
  };

  // The server only queues the command: the message says so, and the status in
  // the list changes when the device has reported.
  const runThreatAction = async (threatId: string, action: BreezeThreatAction) => {
    const queued = {
      quarantine: tSecurity('securityThreatDetail.quarantineQueued'),
      remove: tSecurity('securityThreatDetail.removeQueued'),
      restore: tSecurity('securityThreatDetail.restoreQueued'),
    };
    setError(undefined);
    try {
      await runThreatRequest(threatRequestKey(threatId), async () => {
        await runAction({
          request: () => fetchWithAuth(`/security/threats/${threatId}/${action}`, { method: 'POST' }),
          errorFallback: tSecurity('securityThreatDetail.actionFailed'),
          successMessage: queued[action],
        });
      });
      await fetchSecurityData();
    } catch (err) {
      handleActionError(err, tSecurity('securityThreatDetail.actionFailed'));
    }
  };

  if (!ENABLE_ENDPOINT_AV_FEATURES) {
    return (
      <div className="space-y-6">
        <DeviceSecurityStatus deviceId={deviceId} showAvActions={false} />
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <RecoveryKeysPanel deviceId={deviceId} timezone={timezone} />
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <TpmKeyPanel key={deviceId} deviceId={deviceId} timezone={timezone} />
        </div>
        {ENABLE_EDR_INTEGRATIONS && <DeviceEdrPanel deviceId={deviceId} orgId={orgId} timezone={timezone} />}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <DeviceSecurityStatus deviceId={deviceId} showAvActions />
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <RecoveryKeysPanel deviceId={deviceId} timezone={timezone} />
      </div>
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <TpmKeyPanel key={deviceId} deviceId={deviceId} timezone={timezone} />
      </div>
      {ENABLE_EDR_INTEGRATIONS && <DeviceEdrPanel deviceId={deviceId} orgId={orgId} timezone={timezone} />}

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
              onClick={fetchSecurityData}
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t('common:actions.refresh')}
            </button>
            <button
              type="button"
              onClick={runFullScan}
              disabled={runningFullScan}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {runningFullScan ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}
              {t('deviceSecurityTab.runFullScan')}
            </button>
          </div>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="mb-4 flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-red-500" />
            <h3 className="text-sm font-semibold">{t('deviceSecurityTab.recentThreats')}</h3>
          </div>

          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('deviceSecurityTab.loadingThreats')}
            </div>
          ) : threats.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('deviceSecurityTab.emptyThreats')}</p>
          ) : (
            <div className="space-y-3">
              {threats.map((threat) => (
                <div key={threat.id} className="rounded-md border bg-background p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium">{threat.name}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${severityBadge[threat.severity]}`}>
                        {t(/* i18n-dynamic */ `deviceSecurityTab.severity.${threat.severity}`)}
                      </span>
                      <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${statusBadge[threat.status]}`}>
                        {t(/* i18n-dynamic */ `deviceSecurityTab.threatStatus.${threat.status}`)}
                      </span>
                    </div>
                  </div>

                  <p className="mt-1 text-xs text-muted-foreground" title={threat.filePath}>
                    {compactPath(threat.filePath)}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('deviceSecurityTab.detected', { date: formatDateTime(threat.detectedAt, timezone) })}
                  </p>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {threat.status === 'active' && (
                      <>
                        <button
                          type="button"
                          data-testid={`device-threat-quarantine-${threat.id}`}
                          onClick={() => askThreatAction(threat, 'quarantine')}
                          // Not `disabled`: the question returns the focus here.
                          aria-disabled={inFlight.has(threatRequestKey(threat.id))}
                          title={inFlight.has(threatRequestKey(threat.id)) ? tSecurity('threatActionDialog.threatInFlight') : undefined}
                          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          {inFlight.has(threatRequestKey(threat.id)) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldOff className="h-3.5 w-3.5" />}
                          {threatActionLabel(tSecurity, 'quarantine')}
                        </button>
                        <button
                          type="button"
                          data-testid={`device-threat-remove-${threat.id}`}
                          onClick={() => askThreatAction(threat, 'remove')}
                          // Not `disabled`: the question returns the focus here.
                          aria-disabled={inFlight.has(threatRequestKey(threat.id))}
                          title={inFlight.has(threatRequestKey(threat.id)) ? tSecurity('threatActionDialog.threatInFlight') : undefined}
                          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          <AlertTriangle className="h-3.5 w-3.5" />
                          {threatActionLabel(tSecurity, 'remove')}
                        </button>
                      </>
                    )}

                    {/* Defender holds its own files, and this list does not say when Breeze moved one:
                        the threat's page offers the restore then (#3695). */}
                    {threat.status === 'quarantined' && threat.providerId !== 'windows_defender' && (
                      <button
                        type="button"
                        data-testid={`device-threat-restore-${threat.id}`}
                        onClick={() => askThreatAction(threat, 'restore')}
                        // Not `disabled`: the question returns the focus here.
                        aria-disabled={inFlight.has(threatRequestKey(threat.id))}
                        title={inFlight.has(threatRequestKey(threat.id)) ? tSecurity('threatActionDialog.threatInFlight') : undefined}
                        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                      >
                        {inFlight.has(threatRequestKey(threat.id)) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                        {threatActionLabel(tSecurity, 'restore')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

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
                      <button
                        type="button"
                        data-testid={`scan-cancel-${scan.id}`}
                        onClick={() => cancelScan(scan.id)}
                        disabled={cancellingScanId === scan.id}
                        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                      >
                        {cancellingScanId === scan.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                        {t('deviceSecurityTab.cancelScan')}
                      </button>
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

      {threatRequest && (
        <ThreatActionDialog
          request={threatRequest}
          onClose={() => setThreatRequest(null)}
          onConfirm={() => {
            setThreatRequest(null);
            void runThreatAction(threatRequest.targets[0].id, threatRequest.action as BreezeThreatAction);
          }}
        />
      )}
    </div>
  );
}

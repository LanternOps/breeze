import { BackupErrorDetail } from './BackupErrorDetail';
import { formatNumber } from '@/lib/i18n/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileCheck,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { friendlyFetchError } from '../../lib/utils';
import { formatBytes } from './backupDashboardHelpers';
import { useTranslation } from 'react-i18next';
import { ErrorState } from '../shared/states/ErrorState';
import MaturityBadge from '../shared/MaturityBadge';
import { deviceStartBlock } from './deviceAgentConnection';
import '../../lib/i18n';

type VerificationType = 'integrity' | 'test_restore';
type VerificationStatus = 'pending' | 'running' | 'passed' | 'failed' | 'partial';

type Verification = {
  id: string;
  deviceId: string;
  verificationType: VerificationType;
  status: VerificationStatus;
  startedAt: string;
  completedAt?: string | null;
  restoreTimeSeconds?: number | null;
  filesVerified: number;
  filesChecked?: number;
  filesFailed: number;
  sizeBytes?: number | null;
  details?: Record<string, unknown> | null;
};

type RiskFactor = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  message: string;
};

type Readiness = {
  deviceId: string;
  readinessScore: number;
  estimatedRtoMinutes?: number | null;
  estimatedRpoMinutes?: number | null;
  riskFactors: RiskFactor[];
};

const statusConfig: Record<VerificationStatus, { icon: typeof CheckCircle2; color: string }> = {
  pending: { icon: Clock, color: 'text-warning-ink' },
  running: { icon: Loader2, color: 'text-primary' },
  passed: { icon: CheckCircle2, color: 'text-success-ink' },
  failed: { icon: XCircle, color: 'text-destructive' },
  partial: { icon: AlertTriangle, color: 'text-warning-ink' },
};

const severityColors: Record<string, string> = {
  low: 'bg-warning/10 text-warning-ink border-warning/30',
  medium: 'bg-warning/20 text-warning-ink border-warning/40',
  high: 'bg-destructive/10 text-destructive-ink border-destructive/30',
};

function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null) return '-';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}


function readinessColor(score: number): string {
  if (score >= 85) return 'text-success-ink';
  if (score >= 70) return 'text-warning-ink';
  return 'text-destructive';
}

type DeviceStatus = 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';

export default function BackupVerificationTab({
  deviceId,
  deviceStatus,
}: {
  deviceId: string;
  deviceStatus?: DeviceStatus;
}) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('backup');
  const [verifications, setVerifications] = useState<Verification[]>([]);
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // A history that could not be read is unknown, never "no history". The string
  // is what the server or the connection said, if anything.
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [triggering, setTriggering] = useState<VerificationType | null>(null);
  // The device on screen: an answer for another one comes too late.
  const shownDevice = useRef(deviceId);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const [vRes, rRes] = await Promise.all([
        fetchWithAuth(`/backup/verifications?deviceId=${deviceId}&limit=50`),
        fetchWithAuth(`/backup/recovery-readiness?deviceId=${deviceId}`),
      ]);

      const vPayload = vRes.ok ? await vRes.json() : null;
      const rPayload = rRes.ok ? await rRes.json() : null;
      if (shownDevice.current !== deviceId) return;

      // After a failed read, what is already on screen stays.
      if (vPayload && vPayload.readFailed !== true) {
        setVerifications(Array.isArray(vPayload.data) ? vPayload.data : []);
        setHistoryError(null);
      } else {
        setHistoryError(vRes.ok ? '' : `HTTP ${vRes.status}`);
      }

      const devices = rPayload?.data?.devices ?? rPayload?.data ?? [];
      const match = Array.isArray(devices)
        ? devices.find((d: Readiness) => d.deviceId === deviceId)
        : null;
      if (rPayload && (match || rPayload.data?.readFailed !== true)) {
        setReadiness(match ?? null);
        setReadinessError(null);
      } else {
        setReadinessError(rRes.ok ? '' : `HTTP ${rRes.status}`);
      }
    } catch (err) {
      if (shownDevice.current !== deviceId) return;
      console.error('[BackupVerificationTab] fetchData:', err);
      const message = friendlyFetchError(err);
      setHistoryError(message);
      setReadinessError(message);
    } finally {
      if (shownDevice.current === deviceId) setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    if (shownDevice.current !== deviceId) {
      shownDevice.current = deviceId;
      setVerifications([]);
      setReadiness(null);
      setHistoryError(null);
      setReadinessError(null);
      setError(undefined);
      setLoading(true);
    }
    fetchData();
  }, [fetchData]);

  // Poll while any verification is pending/running
  useEffect(() => {
    const hasPending = verifications.some(
      (v) => v.status === 'pending' || v.status === 'running'
    );
    if (hasPending && !pollRef.current) {
      pollRef.current = setInterval(fetchData, 3000);
    } else if (!hasPending && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [verifications, fetchData]);

  const triggerVerification = async (type: VerificationType) => {
    setTriggering(type);
    setError(undefined);
    try {
      const body: Record<string, unknown> = { deviceId, verificationType: type };
      const res = await fetchWithAuth('/backup/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error((errData as { error?: string }).error || `${res.status} ${res.statusText}`);
      }

      await fetchData();
    } catch (err) {
      console.error('[BackupVerificationTab] triggerVerification:', err);
      setError(`Verification could not be started: ${friendlyFetchError(err)}`);
    } finally {
      setTriggering(null);
    }
  };

  const startBlock = deviceStartBlock(deviceStatus);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('backupVerificationTab.loadingVerificationData')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink flex items-center justify-between">
          <span>{error}</span>
        </div>
      )}

      {/* Recovery Readiness Card */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="mb-4 flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" />
          <h3 className="text-lg font-semibold">{t('backupVerificationTab.recoveryReadiness')}</h3>
        </div>
        {readinessError !== null && (
          <div className={readiness ? 'mb-4' : undefined}>
            <ErrorState
              testId="verification-readiness-error"
              title={t('backupVerificationTab.readinessNotRead')}
              message={readinessError}
              onRetry={() => void fetchData()}
            />
          </div>
        )}
        {readiness ? (
          <div className="grid gap-4 sm:grid-cols-4">
            <div className="text-center">
              <p className={`text-3xl font-bold ${readinessColor(readiness.readinessScore)}`}>
                {readiness.readinessScore}
              </p>
              <p className="text-xs text-muted-foreground">{t('backupVerificationTab.score0100')}</p>
            </div>
            <div className="text-center">
              <p className="text-xl font-semibold">{readiness.estimatedRtoMinutes ?? '-'}</p>
              <p className="text-xs text-muted-foreground">{t('backupVerificationTab.estRtoMin')}</p>
            </div>
            <div className="text-center">
              <p className="text-xl font-semibold">{readiness.estimatedRpoMinutes ?? '-'}</p>
              <p className="text-xs text-muted-foreground">{t('backupVerificationTab.estRpoMin')}</p>
            </div>
            <div>
              {readiness.riskFactors.length > 0 ? (
                // The API's `message` is the human sentence ("No restore test
                // has run in the last 30 days."); the code is only a fallback
                // for a row that somehow arrives without one.
                <ul className="space-y-1">
                  {readiness.riskFactors.map((rf) => (
                    <li
                      key={rf.code}
                      className={`rounded-md border px-2 py-1 text-xs font-medium ${severityColors[rf.severity] || ''}`}
                    >
                      {rf.message?.trim() || rf.code.replace(/_/g, ' ')}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-xs text-success-ink">{t('backupVerificationTab.noRiskFactors')}</span>
              )}
            </div>
          </div>
        ) : readinessError !== null ? null : (
          <p className="text-sm text-muted-foreground">
            {t('backupVerificationTab.noVerificationHistoryRunAVerificationToCheck')} </p>
        )}
      </div>

      {/* Actions */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">{t('backupVerificationTab.verificationActions')}</h3>
            <p className="text-sm text-muted-foreground">
              {t('backupVerificationTab.runChecksToValidateBackupIntegrityAndRecoverability')} </p>
            {startBlock && (
              <p className="mt-2 text-sm text-warning-ink">
                {startBlock === 'offline'
                  ? t('backupVerificationTab.deviceIsOfflineVerificationRequiresAConnectedAgent')
                  : t('backupVerificationTab.verificationStartsOnlyWhenOnline')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => triggerVerification('integrity')}
              disabled={triggering !== null || startBlock !== null}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              {triggering === 'integrity' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FileCheck className="h-4 w-4" />
              )}
              {t('backupVerificationTab.integrityCheck')} </button>
            <button
              type="button"
              onClick={() => triggerVerification('test_restore')}
              disabled={triggering !== null || startBlock !== null}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {triggering === 'test_restore' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {t('backupVerificationTab.testRestore')}
              <MaturityBadge feature="backup_test_restore" />
            </button>
            <button
              type="button"
              onClick={fetchData}
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              <RefreshCw className="h-4 w-4" />
              {t('backupVerificationTab.refresh')} </button>
          </div>
        </div>
      </div>

      {/* Verification History */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="mb-4 flex items-center gap-2">
          <FileCheck className="h-4 w-4 text-primary" />
          <h3 className="font-semibold">{t('backupVerificationTab.verificationHistory')}</h3>
        </div>
        {historyError !== null && (
          <div className={verifications.length > 0 ? 'mb-4' : undefined}>
            <ErrorState
              testId="verification-history-error"
              title={t('backupVerificationTab.historyNotRead')}
              message={historyError}
              onRetry={() => void fetchData()}
            />
          </div>
        )}
        {verifications.length === 0 ? historyError !== null ? null : (
          <p className="text-sm text-muted-foreground">{t('backupVerificationTab.noVerificationHistoryRunAVerificationToCheck')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4">{t('backupVerificationTab.type')}</th>
                  <th className="pb-2 pr-4">{t('backupVerificationTab.status')}</th>
                  <th className="pb-2 pr-4">{t('backupVerificationTab.started')}</th>
                  <th className="pb-2 pr-4">{t('backupVerificationTab.duration')}</th>
                  <th className="pb-2 pr-4">{t('backupVerificationTab.filesOk')}</th>
                  <th className="pb-2 pr-4">{t('backupVerificationTab.filesFailed')}</th>
                  <th className="pb-2">{t('backupVerificationTab.size')}</th>
                </tr>
              </thead>
              <tbody>
                {verifications.map((v) => {
                  const cfg = statusConfig[v.status] || statusConfig.failed;
                  const Icon = cfg.icon;
                  const reason =
                    typeof v.details?.reason === 'string' && v.details.reason.trim()
                      ? v.details.reason.trim()
                      : null;
                  const duration = v.completedAt
                    ? Math.round(
                        (new Date(v.completedAt).getTime() - new Date(v.startedAt).getTime()) / 1000
                      )
                    : null;
                  return (
                    <tr key={v.id} className="border-b last:border-0">
                      <td className="py-2 pr-4">
                        {t(/* i18n-dynamic */ `verificationTypes.${v.verificationType}`, { defaultValue: v.verificationType.replace(/_/g, ' ') })}
                      </td>
                      <td className="py-2 pr-4">
                        <span className={`inline-flex items-center gap-1 ${cfg.color}`}>
                          <Icon
                            className={`h-3.5 w-3.5 ${v.status === 'running' ? 'animate-spin' : ''}`}
                          />
                          {t(/* i18n-dynamic */ `recordStatus.${statusConfig[v.status] ? v.status : 'failed'}`)}
                        </span>
                        {v.details && Boolean((v.details as Record<string, unknown>).simulated) && (
                          <span className="ml-1 inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground border border-border">
                            {t('backupVerificationTab.simulated')} </span>
                        )}
                        {(v.status === 'failed' || v.status === 'partial') && reason && (
                          <p className="mt-1 max-w-md text-xs text-muted-foreground">
                            {reason}
                          </p>
                        )}
                        <BackupErrorDetail detail={v.details?.errorDetail} />
                      </td>
                      <td className="py-2 pr-4 text-muted-foreground">
                        {formatDateTime(v.startedAt)}
                      </td>
                      <td className="py-2 pr-4">
                        {formatDuration(v.restoreTimeSeconds ?? duration)}
                      </td>
                      <td className="py-2 pr-4">
                        {v.status === 'running'
                          ? t('deviceBackupTab.activeJobs.checked', { done: formatNumber(v.filesChecked ?? v.filesVerified) })
                          : <span className="text-success-ink">{formatNumber(v.filesVerified)}</span>}
                      </td>
                      <td className="py-2 pr-4 text-destructive">{formatNumber(v.filesFailed)}</td>
                      <td className="py-2">{formatBytes(v.sizeBytes, '-')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

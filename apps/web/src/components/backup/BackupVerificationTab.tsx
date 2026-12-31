import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FileCheck,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { friendlyFetchError } from '../../lib/utils';
import { useTranslation } from 'react-i18next';
import { ErrorState } from '../shared/states/ErrorState';
import { showToast } from '../shared/Toast';
import MaturityBadge from '../shared/MaturityBadge';
import VerificationHistoryList, { type Verification, type VerificationStatus, type VerificationType } from './VerificationHistoryList';
import { deviceStartBlock } from './deviceAgentConnection';
import '../../lib/i18n';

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

/** No answer that says whether the check started. The API names the reason when it could not send the check to the device. */
const isStartUnknown = (status: number, code: string | undefined, body: unknown): boolean =>
  isUnknownOutcome(status, code, body)
  && (status === 500 || typeof (body as { error?: unknown } | null | undefined)?.error !== 'string');

const severityColors: Record<string, string> = {
  low: 'bg-warning/10 text-warning-ink border-warning/30',
  medium: 'bg-warning/20 text-warning-ink border-warning/40',
  high: 'bg-destructive/10 text-destructive-ink border-destructive/30',
};

/** `GET /backup/verifications` answers the newest checks up to this many and does not say how many there are. */
const HISTORY_LIMIT = 50;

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
  // A history that could not be read is unknown, never "no history". The string
  // is what the server or the connection said, if anything.
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [triggering, setTriggering] = useState<VerificationType | null>(null);
  // The device on screen: an answer for another one comes too late.
  const shownDevice = useRef(deviceId);
  // The checks are read again while one runs: an older answer never replaces a newer one.
  const reads = useRef({ sent: 0, shown: 0 });
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchData = useCallback(async () => {
    const read = ++reads.current.sent;
    const isLate = () => shownDevice.current !== deviceId || read < reads.current.shown;
    try {
      const [vRes, rRes] = await Promise.all([
        fetchWithAuth(`/backup/verifications?deviceId=${deviceId}&limit=${HISTORY_LIMIT}`),
        fetchWithAuth(`/backup/recovery-readiness?deviceId=${deviceId}`),
      ]);

      const vPayload = vRes.ok ? await vRes.json() : null;
      const rPayload = rRes.ok ? await rRes.json() : null;
      if (isLate()) return;
      reads.current.shown = read;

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
      if (isLate()) return;
      reads.current.shown = read;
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
    const check = type === 'integrity' ? t('backupVerificationTab.integrityCheck') : t('backupVerificationTab.testRestore');
    setTriggering(type);
    try {
      const status = await runAction<VerificationStatus | undefined>({
        request: () => fetchWithAuth('/backup/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, verificationType: type }),
        }),
        parseSuccess: (body) => (requireApiAnswer(body) as { data?: { verification?: { status?: VerificationStatus } } }).data?.verification?.status,
        errorFallback: t('backupVerificationTab.noReasonGiven'),
        toastText: (reason) => t('backupVerificationTab.notStarted', { check, reason }),
        suppressErrorToast: isStartUnknown,
      });
      if (status === 'failed' || status === 'partial') {
        showToast({ type: 'warning', message: t('backupVerificationTab.endedAtOnce', { check, status: t(/* i18n-dynamic */ `recordStatus.${status}`) }) });
      } else {
        showToast({ type: 'success', message: t('backupVerificationTab.checkStarted', { check }) });
      }
    } catch (err) {
      if (err instanceof ActionError && isStartUnknown(err.status, err.code, err.body)) {
        showToast({ type: 'warning', message: t('backupVerificationTab.outcomeUnknown', { check }) });
      } else {
        handleActionError(err, t('backupVerificationTab.notStarted', { check, reason: t('backupVerificationTab.noReasonGiven') }));
      }
    } finally {
      setTriggering(null);
    }
    // Also after a refusal or no answer: the history says whether the check runs.
    await fetchData();
  };

  const canStart = usePermissions().can('devices', 'execute');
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

      {canStart && <div className="rounded-lg border bg-card p-6 shadow-xs">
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
          </div>
        </div>
      </div>}

      {/* Verification History */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="mb-4 flex items-center gap-2">
          <FileCheck className="h-4 w-4 text-primary" />
          <h3 className="font-semibold">{t('backupVerificationTab.verificationHistory')}</h3>
          <button
            type="button"
            onClick={() => void fetchData()}
            className="ml-auto inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t('backupVerificationTab.refresh')} </button>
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
          <VerificationHistoryList verifications={verifications} limit={HISTORY_LIMIT} />
        )}
      </div>
    </div>
  );
}

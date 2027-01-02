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
import { readinessRiskText, type ReadinessRiskFactor } from './readinessRiskText';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { SEVERITY_CHIP } from '../shared/chipTones';
import { ErrorState } from '../shared/states/ErrorState';
import { showToast } from '../shared/Toast';
import MaturityBadge from '../shared/MaturityBadge';
import VerificationHistoryList, { type Verification, type VerificationType } from './VerificationHistoryList';
import { deviceStartBlock } from './deviceAgentConnection';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';
import { readWhileVisible, type ReadPace } from './readWhileVisible';
import '../../lib/i18n';

type RiskFactor = ReadinessRiskFactor & { severity: 'low' | 'medium' | 'high' };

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

/** The levels of a risk that the server gives, in the severity colours of the product; the word says the level too. */
const RISK_LEVELS = {
  high: { chip: SEVERITY_CHIP.high, word: (t: TFunction<'backup'>) => t('backup:backupVerificationTab.severity.high') },
  medium: { chip: SEVERITY_CHIP.medium, word: (t: TFunction<'backup'>) => t('backup:backupVerificationTab.severity.medium') },
  low: { chip: SEVERITY_CHIP.low, word: (t: TFunction<'backup'>) => t('backup:backupVerificationTab.severity.low') },
};
const riskLevel = (severity: string) => (Object.hasOwn(RISK_LEVELS, severity) ? RISK_LEVELS[severity as keyof typeof RISK_LEVELS] : undefined);

/** The newest checks up to this many are shown. The API does not count them, so one more is asked for: it says whether there are older ones. */
const HISTORY_LIMIT = 50;

/** Every 3 seconds for two minutes, then every 15 seconds: about half an hour in all. */
const HISTORY_PACE: ReadPace = [{ reads: 40, everyMs: 3_000 }, { reads: 112, everyMs: 15_000 }];

const isRunning = ({ status }: Pick<Verification, 'status'>) => status === 'pending' || status === 'running';

function readinessColor(score: number): string {
  if (score >= 85) return 'text-success-ink';
  if (score >= 70) return 'text-warning-ink';
  return 'text-destructive';
}

type DeviceStatus = 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';

export default function BackupVerificationTab({
  deviceId,
  deviceStatus,
  timezone,
}: {
  deviceId: string;
  deviceStatus?: DeviceStatus;
  /** The zone of the other times on the page; without it, the zone of the browser. */
  timezone?: string | null;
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
  /** Checks started here that no history has shown with an end yet. */
  const [started, setStarted] = useState<string[]>([]);
  // The device on screen: an answer for another one comes too late.
  const shownDevice = useRef(deviceId);
  // The checks are read again while one runs: an older answer never replaces a newer one.
  const reads = useRef({ sent: 0, shown: 0 });
  /** The newest read while it is under way: the next automatic one waits for it. */
  const reading = useRef<Promise<boolean> | null>(null);

  const readHistory = useCallback(async (): Promise<boolean> => {
    const read = ++reads.current.sent;
    const isLate = () => shownDevice.current !== deviceId || read < reads.current.shown;
    try {
      const [vRes, rRes] = await Promise.all([
        fetchWithAuth(`/backup/verifications?deviceId=${deviceId}&limit=${HISTORY_LIMIT + 1}`),
        fetchWithAuth(`/backup/recovery-readiness?deviceId=${deviceId}`),
      ]);

      const vPayload = vRes.ok ? await vRes.json() : null;
      const rPayload = rRes.ok ? await rRes.json() : null;
      if (isLate()) return false;
      reads.current.shown = read;

      // After a failed read, what is already on screen stays.
      const historyRead = !!vPayload && vPayload.readFailed !== true;
      if (historyRead) {
        const rows: Verification[] = Array.isArray(vPayload.data) ? vPayload.data : [];
        setVerifications(rows);
        setStarted((ids) => {
          const open = ids.filter((id) => !rows.some((row) => row.id === id && !isRunning(row)));
          return open.length === ids.length ? ids : open;
        });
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
      return historyRead;
    } catch (err) {
      if (isLate()) return false;
      reads.current.shown = read;
      console.error('[BackupVerificationTab] fetchData:', err);
      const message = friendlyFetchError(err);
      setHistoryError(message);
      setReadinessError(message);
      return false;
    } finally {
      if (shownDevice.current === deviceId) setLoading(false);
    }
  }, [deviceId]);

  /** True when the history was read. */
  const fetchData = useCallback((): Promise<boolean> => {
    const read = readHistory().finally(() => {
      if (reading.current === read) reading.current = null;
    });
    reading.current = read;
    return read;
  }, [readHistory]);

  useEffect(() => {
    if (shownDevice.current !== deviceId) {
      shownDevice.current = deviceId;
      setVerifications([]);
      setStarted([]);
      setReadiness(null);
      setHistoryError(null);
      setReadinessError(null);
      setLoading(true);
    }
    fetchData();
  }, [fetchData]);

  // What the history is read again for: the running checks it shows, and those started here.
  const awaited = [...new Set([...started, ...verifications.slice(0, HISTORY_LIMIT).filter(isRunning).map(({ id }) => id)])].sort().join(' ');
  const [stoppedReading, setStoppedReading] = useState(false);
  const [readingRound, setReadingRound] = useState(0);
  useEffect(() => {
    setStoppedReading(false);
    if (awaited === '') return undefined;
    return readWhileVisible({
      pace: HISTORY_PACE,
      read: async () => {
        await (reading.current ?? fetchData());
        // The rows say what has ended, and with the last of them this effect stops.
        return null;
      },
      onGiveUp: () => setStoppedReading(true),
    });
  }, [awaited, readingRound, fetchData]);

  const triggerVerification = async (type: VerificationType) => {
    const check = type === 'integrity' ? t('backupVerificationTab.integrityCheck') : t('backupVerificationTab.testRestore');
    setTriggering(type);
    const stays = startedInOrg();
    const say = (type: 'success' | 'warning', message: string) => {
      if (stays()) showToast({ type, message });
    };
    try {
      const { id, status } = await runAction<Partial<Verification>>(saidOnlyWhile(stays, {
        request: () => fetchWithAuth('/backup/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, verificationType: type }),
        }),
        parseSuccess: (body) => (requireApiAnswer(body) as { data?: { verification?: Partial<Verification> } }).data?.verification ?? {},
        errorFallback: t('backupVerificationTab.noReasonGiven'),
        toastText: (reason) => t('backupVerificationTab.notStarted', { check, reason }),
        suppressErrorToast: isStartUnknown,
      }));
      if (id && status && isRunning({ status }) && shownDevice.current === deviceId) setStarted((ids) => [...ids, id]);
      if (status === 'failed' || status === 'partial') {
        say('warning', t('backupVerificationTab.endedAtOnce', { check, status: t(/* i18n-dynamic */ `recordStatus.${status}`) }));
      } else {
        say('success', t('backupVerificationTab.checkStarted', { check }));
      }
    } catch (err) {
      if (err instanceof ActionError && isStartUnknown(err.status, err.code, err.body)) {
        const read = await fetchData();
        say('warning', read ? t('backupVerificationTab.outcomeUnknown', { check }) : t('backupVerificationTab.outcomeUnknownUnread', { check }));
        return;
      }
      if (stays()) handleActionError(err, t('backupVerificationTab.notStarted', { check, reason: t('backupVerificationTab.noReasonGiven') }));
    } finally {
      setTriggering(null);
    }
    await fetchData();
  };

  const canStart = usePermissions().can('devices', 'execute');
  const noHistory = canStart ? t('backupVerificationTab.noVerificationHistoryRunAVerificationToCheck') : t('backupVerificationTab.noVerificationHistory');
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
                <ul data-testid="backup-risk-factors" className="space-y-1">
                  {readiness.riskFactors.map((rf) => {
                    const level = riskLevel(rf.severity);
                    return (
                      <li key={rf.code} className={`rounded-md border px-2 py-1 text-xs font-medium ${level?.chip ?? ''}`}>
                        {level && <span>{level.word(t)} </span>}
                        <span>{readinessRiskText(rf, t)}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <span className="text-xs text-success-ink">{t('backupVerificationTab.noRiskFactors')}</span>
              )}
            </div>
          </div>
        ) : readinessError !== null ? null : (
          <p className="text-sm text-muted-foreground">{noHistory}</p>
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
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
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
        {stoppedReading && (
          <div
            role="status"
            data-testid="verification-reading-stopped"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            <span>{t('backupVerificationTab.readingStopped')}</span>
            <button
              type="button"
              onClick={() => {
                void fetchData();
                setReadingRound((round) => round + 1);
              }}
              className="font-medium text-primary-ink underline underline-offset-4"
            >
              {t('backupVerificationTab.readOn')}
            </button>
          </div>
        )}
        {verifications.length === 0 ? historyError !== null ? null : (
          <p className="text-sm text-muted-foreground">{noHistory}</p>
        ) : (
          <VerificationHistoryList verifications={verifications} limit={HISTORY_LIMIT} timezone={timezone} />
        )}
      </div>
    </div>
  );
}

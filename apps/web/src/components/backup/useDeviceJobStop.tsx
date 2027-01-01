import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { loginPathWithNext } from '@/lib/authScope';
import { formatNumber } from '@/lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { handleActionError, runAction } from '@/lib/runAction';
import type { RecordFetch } from '@/hooks/useRecordOrg';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import '../../lib/i18n';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/**
 * Stop on a running backup of one device: asks first and then says what came of
 * it, in the words of the job list on the backup page.
 */
export function useDeviceJobStop({ activeIds, deviceName, allowed, request, onStopped }: {
  /** The jobs a stop can still reach. */
  activeIds: string[];
  deviceName: string | null;
  allowed: boolean;
  request: RecordFetch;
  onStopped: () => Promise<unknown>;
}): { ask: ((jobId: string) => void) | undefined; stoppingId: string | null; question: ReactNode } {
  const { t } = useTranslation('backup');
  const [askedId, setAskedId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const stoppingRef = useRef(false);

  // The question is about one job. When that job ends while it is open, it goes
  // away for good: the next backup of the device is not the one it asked about.
  const gone = askedId !== null && stoppingId === null && !(allowed && activeIds.includes(askedId));
  useEffect(() => {
    if (gone) setAskedId(null);
  }, [gone]);

  const stop = async (jobId: string) => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStoppingId(jobId);
    try {
      // The route answers HTTP 200 with a `warning` when the job was marked
      // cancelled but the stop signal could not reach the agent.
      const answer = await runAction<{ warning?: string } | null>({
        request: () => request(`/backup/jobs/${jobId}/cancel`, { method: 'POST' }),
        errorFallback: t('deviceBackupTab.cancelJobFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      const message = t('backupJobList.stopped', { count: 1, formatted: formatNumber(1) });
      showToast(answer?.warning
        ? { type: 'warning', message, detail: t('backupJobList.bulkCode.stopSignalNotSentCount', { count: 1 }) }
        : { type: 'success', message });
      setAskedId(null);
      await onStopped();
    } catch (err) {
      setAskedId(null);
      handleActionError(err, t('deviceBackupTab.cancelJobFailed'));
    } finally {
      stoppingRef.current = false;
      setStoppingId(null);
    }
  };

  const question = askedId !== null && !gone ? (
    <ConfirmDialog
      open
      onClose={() => (stoppingRef.current ? undefined : setAskedId(null))}
      onConfirm={() => void stop(askedId)}
      title={t('backupJobList.stopTitle', { count: 1 })}
      message={deviceName ? t('backupJobList.stopOneMessage', { device: deviceName }) : t('deviceBackupTab.stopThisDeviceMessage')}
      confirmLabel={t('backupJobList.stop')}
      variant="destructive"
      isLoading={stoppingId !== null}
      confirmTestId="device-backup-stop-confirm"
      dialogTestId="device-backup-stop-dialog"
    />
  ) : null;

  return { ask: allowed ? setAskedId : undefined, stoppingId, question };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import { downloadBlob } from '@/lib/downloadBlob';
import { showToast } from '../shared/Toast';

/**
 * The async compliance report: queues it, polls until it is ready and
 * downloads the CSV. Progress and failures go to the page's banners.
 */
export function usePatchComplianceExport({ ringId, canExport, setError, setSuccess, t }: {
  ringId: string | null | undefined;
  canExport: boolean;
  setError(message: string | undefined): void;
  setSuccess(message: string | undefined): void;
  t: TFunction<'patches'>;
}): { exporting: boolean; handleExport(): Promise<void> } {
  const [exporting, setExporting] = useState(false);
  const reportPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bumped each time an export starts polling. A poll whose generation is no
  // longer current was superseded by a newer export and must not touch the
  // newer poll's timer or banner (its download can still be in flight).
  const reportPollGenerationRef = useRef(0);

  useEffect(() => {
    return () => {
      if (reportPollTimerRef.current) {
        clearInterval(reportPollTimerRef.current);
        reportPollTimerRef.current = null;
      }
    };
  }, []);

  const handleExport = useCallback(async () => {
    if (!canExport) {
      showToast({ message: t('patches:patchComplianceView.export.selectOrganization'), type: 'error' });
      return;
    }
    try {
      setExporting(true);
      setError(undefined);
      setSuccess(undefined);
      const params = new URLSearchParams();
      if (ringId) params.set('ringId', ringId);
      params.set('format', 'csv');
      // Surface the initial queue request via runAction (toast + HTTP-200
      // {success:false} handling) so a failed export is never a silent no-op.
      // The async report itself is then polled below.
      const result = await runAction<{ reportId?: string; id?: string; data?: { id?: string } }>({
        request: () => fetchWithAuth(`/patches/compliance/report?${params}`),
        errorFallback: t('patches:patchComplianceView.export.generateFailed'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      const reportId = result.reportId ?? result.data?.id ?? result.id;
      if (reportId) {
        setSuccess(t('patches:patchComplianceView.export.queued', { reportId }));

        if (reportPollTimerRef.current) {
          clearInterval(reportPollTimerRef.current);
        }

        const generation = ++reportPollGenerationRef.current;
        const isCurrentPoll = () => reportPollGenerationRef.current === generation;
        const stopPolling = () => {
          clearInterval(timer);
          if (reportPollTimerRef.current === timer) reportPollTimerRef.current = null;
        };
        const timer = setInterval(async () => {
          try {
            const statusResponse = await fetchWithAuth(`/patches/compliance/report/${reportId}`);
            if (!statusResponse.ok) {
              throw new ActionError(t('patches:patchComplianceView.export.checkFailed'), 0);
            }
            const payload = await statusResponse.json();
            const report = payload?.data ?? payload;
            if (report?.status === 'completed') {
              stopPolling();
              setSuccess(t('patches:patchComplianceView.export.ready', { reportId }));
              // Fetch through fetchWithAuth: the access token lives in memory
              // and is attached only by fetchWithAuth, so a plain navigation to
              // the download URL reaches authMiddleware without a bearer (#8306).
              const downloadResponse = await fetchWithAuth(`/patches/compliance/report/${reportId}/download`);
              if (!downloadResponse.ok) {
                throw new ActionError(t('patches:patchComplianceView.export.downloadFailed', { reportId }), 0);
              }
              downloadBlob(await downloadResponse.blob(), `patch-compliance-${reportId}.csv`);
            } else if (report?.status === 'failed') {
              stopPolling();
              setError(report?.errorMessage || t('patches:patchComplianceView.export.failed', { reportId }));
              setSuccess(undefined);
            } else if (report?.status === 'expired') {
              // The report file is past its retention window and was removed.
              if (reportPollTimerRef.current) {
                clearInterval(reportPollTimerRef.current);
                reportPollTimerRef.current = null;
              }
              setError(t('patches:patchComplianceView.export.expired', { reportId }));
              setSuccess(undefined);
            }
          } catch (err) {
            stopPolling();
            // Superseded by a newer export: don't overwrite its banner.
            if (!isCurrentPoll()) return;
            // Any other error is the browser's, in English in every language.
            setError(err instanceof ActionError ? err.message : t('patches:patchComplianceView.export.checkFailed'));
            setSuccess(undefined);
          }
        }, 3000);
        reportPollTimerRef.current = timer;
      } else {
        setError(t('patches:patchComplianceView.export.noReportId'));
      }
    } catch (err) {
      // 401 already redirected; ActionError was already toasted by runAction —
      // mirror it in the inline banner. Plain errors fall through to the banner.
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof ActionError ? err.message : t('patches:patchComplianceView.export.generateFailed'));
    } finally {
      setExporting(false);
    }
  }, [ringId, canExport, setError, setSuccess, t]);

  return { exporting, handleExport };
}

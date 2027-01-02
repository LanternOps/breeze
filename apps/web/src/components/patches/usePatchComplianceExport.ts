import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import { downloadBlob } from '@/lib/downloadBlob';
import { fileDay, orgFilename } from '@/lib/downloadFilename';
import { showToast } from '../shared/Toast';

const POLL_MS = 3000;
/** Longer than the server lets one report run. After it nobody is working on the file. */
const GIVE_UP_MS = 10 * 60 * 1000;

/**
 * The summary of patch compliance for one organization: queues it, asks until
 * it is ready and downloads the CSV. `exporting` holds until the file is there
 * or has failed. Progress and failures go to the page's banners.
 */
export function usePatchComplianceExport({ orgName, canExport, setError, setSuccess, t }: {
  /** The organization the summary is of; its name starts the name of the file. */
  orgName: string | undefined;
  canExport: boolean;
  setError(message: string | undefined): void;
  setSuccess(message: string | undefined): void;
  t: TFunction<'patches'>;
}): { exporting: boolean; handleExport(): Promise<void> } {
  const [exporting, setExporting] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const wake = useRef<() => void>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      wake.current?.();
    };
  }, []);

  const handleExport = useCallback(async () => {
    if (!canExport) {
      showToast({ message: t('patches:patchComplianceView.export.selectOrganization'), type: 'error' });
      return;
    }
    if (busy.current) return;
    busy.current = true;
    setExporting(true);
    setError(undefined);
    setSuccess(undefined);

    const fail = (message: string) => {
      setError(message);
      setSuccess(undefined);
    };
    /** False once the page was left. */
    const pause = () => new Promise<boolean>((resolve) => {
      const done = () => { clearTimeout(timer); resolve(mounted.current); };
      const timer = setTimeout(done, POLL_MS);
      wake.current = done;
    });
    // Any error that is not ours is the browser's, in English in every language.
    let fallback = t('patches:patchComplianceView.export.generateFailed');
    try {
      // Surface the initial queue request via runAction (toast + HTTP-200
      // {success:false} handling) so a failed export is never a silent no-op.
      // The async report itself is then polled below.
      const result = await runAction<{ reportId?: string; id?: string; data?: { id?: string } }>({
        request: () => fetchWithAuth('/patches/compliance/report?format=csv'),
        errorFallback: fallback,
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      const reportId = result.reportId ?? result.data?.id ?? result.id;
      if (!mounted.current) return;
      if (!reportId) {
        fail(t('patches:patchComplianceView.export.noReportId'));
        return;
      }
      setSuccess(t('patches:patchComplianceView.export.queued', { reportId }));
      fallback = t('patches:patchComplianceView.export.checkFailed');

      for (const giveUpAt = Date.now() + GIVE_UP_MS; await pause();) {
        const statusResponse = await fetchWithAuth(`/patches/compliance/report/${reportId}`);
        if (!statusResponse.ok) throw new ActionError(fallback, 0);
        const payload = await statusResponse.json();
        const report = payload?.data ?? payload;
        if (!mounted.current) return;
        if (report?.status === 'completed') {
          setSuccess(t('patches:patchComplianceView.export.ready', { reportId }));
          // Fetch through fetchWithAuth: the access token lives in memory
          // and is attached only by fetchWithAuth, so a plain navigation to
          // the download URL reaches authMiddleware without a bearer (#8306).
          fallback = t('patches:patchComplianceView.export.downloadFailed', { reportId });
          const downloadResponse = await fetchWithAuth(`/patches/compliance/report/${reportId}/download`);
          if (!downloadResponse.ok) throw new ActionError(fallback, 0);
          const file = await downloadResponse.blob();
          if (mounted.current) await downloadBlob(file, orgFilename(orgName, `patch-compliance-summary-${fileDay()}.csv`));
          return;
        }
        if (report?.status === 'failed') {
          fail(report?.errorMessage || t('patches:patchComplianceView.export.failed', { reportId }));
          return;
        }
        if (report?.status === 'expired') {
          // The report file is past its retention window and was removed.
          fail(t('patches:patchComplianceView.export.expired', { reportId }));
          return;
        }
        if (Date.now() >= giveUpAt) throw new ActionError(fallback, 0);
      }
    } catch (err) {
      // 401 already redirected; ActionError was already toasted by runAction —
      // mirror it in the inline banner.
      if (!mounted.current || (err instanceof ActionError && err.status === 401)) return;
      fail(err instanceof ActionError ? err.message : fallback);
    } finally {
      busy.current = false;
      if (mounted.current) setExporting(false);
    }
  }, [orgName, canExport, setError, setSuccess, t]);

  return { exporting, handleExport };
}

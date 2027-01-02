import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { listBrokenInstalls, type BrokenInstall } from '@/lib/api/brokenInstalls';
import { isSessionEnded } from '@/lib/httpError';
import { usePermissions } from '@/lib/permissions';
import {
  BROKEN_INSTALL_PERMISSION,
  brokenInstallDoneMessage,
  brokenInstallName,
  canReinstall,
  isQueuedAction,
  runBrokenInstallAction,
  type BrokenInstallAction,
} from './brokenInstallActions';

/**
 * One banner per open broken install on the device's Patches tab (#14129): an
 * app a winget update left missing, with Reinstall (the version it had),
 * Install latest, Re-check and Dismiss. Repair and Re-check need a session
 * signed in with two-factor authentication; the server refuses otherwise and
 * the toast says so.
 */
export default function BrokenInstallBanner({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation('patches');
  const { can, permissions } = usePermissions();
  // UX only; repair, re-check and dismiss re-check it. An unknown list is left to them.
  const canAct = permissions === undefined || can(BROKEN_INSTALL_PERMISSION.resource, BROKEN_INSTALL_PERMISSION.action);
  const [records, setRecords] = useState<BrokenInstall[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  // Once a read failed, the place stays: Retry can find that nothing is missing, and the focus must not go with the notice.
  const [hasFailed, setHasFailed] = useState(false);
  // The record with a request in flight, and which button sent it: the server
  // de-duplicates nothing, so every button of that record is disabled meanwhile.
  const [busy, setBusy] = useState<{ id: string; action: BrokenInstallAction } | null>(null);
  // Records with a repair or re-check already queued, or sent without an answer: the record stays open until the agent reports, and a
  // second click would queue a second command. Dismiss stays available.
  const [queued, setQueued] = useState<ReadonlySet<string>>(new Set());
  const [confirmDismiss, setConfirmDismiss] = useState<BrokenInstall | null>(null);
  const mounted = useRef(true);
  // Only the newest read may set state: a slow read for a previous device must not overwrite this one.
  const readSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      const all = await listBrokenInstalls(deviceId);
      if (!mounted.current || seq !== readSeq.current) return;
      setRecords(all.filter((r) => r.status === 'open'));
      setLoadFailed(false);
    } catch (err) {
      console.error('broken installs read failed', err);
      if (mounted.current && seq === readSeq.current) {
        setLoadFailed(!isSessionEnded(err));
        setHasFailed(true);
      }
    }
  }, [deviceId]);

  useEffect(() => {
    mounted.current = true;
    setRecords([]);
    setLoadFailed(false);
    setHasFailed(false);
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const run = async (record: BrokenInstall, action: BrokenInstallAction) => {
    if (busy) return;
    setBusy({ id: record.id, action });
    try {
      const outcome = await runBrokenInstallAction(deviceId, record, action, t);
      if (outcome.kind === 'signedOut') return;
      if (outcome.kind === 'done') showToast({ type: 'success', message: brokenInstallDoneMessage(action, t) });
      else if (outcome.kind === 'unknown') showToast({ type: 'warning', message: t('brokenInstall.errors.unknown') });
      else if (!outcome.shown) showToast({ type: 'error', message: outcome.reason });
      // What may have been queued is not offered again either.
      if (outcome.kind !== 'failed' && isQueuedAction(action)) setQueued((prev) => new Set(prev).add(record.id));
      // The record may have closed meanwhile (409 not_open, 404): show what is current.
      if (outcome.kind !== 'failed' || outcome.status === 409 || outcome.status === 404) await load();
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  if (records.length === 0 && !hasFailed) return null;

  return (
    <StateRegion label={t('brokenInstall.region')} className={records.length === 0 && !loadFailed ? 'sr-only' : undefined}>
      {loadFailed && records.length === 0 && (
        <ReadFailed
          message={t('brokenInstall.loadFailed')}
          onRetry={load}
          testId="broken-install-load-failed"
          retryTestId="broken-install-load-retry"
        />
      )}
      {records.length > 0 && <div className="space-y-3" data-testid="broken-install-banners">
        {records.map((record) => {
          // The app's name when the record has one (#14618); the winget id then shows beneath it.
          const displayName = record.displayName?.trim() || null;
          const name = brokenInstallName(record);
          // Any request in flight disables every button: nothing is sent twice from here.
          const rowBusy = busy !== null;
          const actionsDisabled = rowBusy || queued.has(record.id);
          const btn =
            'inline-flex h-8 items-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50';
          return (
            <div
              key={record.id}
              role="alert"
              data-testid={`broken-install-banner-${record.id}`}
              className="rounded-lg border border-warning/40 bg-warning/10 p-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="break-words text-sm font-medium">
                    {record.fromVersion
                      ? t('brokenInstall.title', { name, failedVersion: record.failedVersion ?? '?', fromVersion: record.fromVersion })
                      : t('brokenInstall.titleNoPrevious', { name, failedVersion: record.failedVersion ?? '?' })}
                  </p>
                  {displayName && (
                    <p className="break-all font-mono text-xs text-muted-foreground" data-testid={`broken-install-package-${record.id}`}>
                      {record.packageId}
                    </p>
                  )}
                  {record.restoreResult === 'failed' && record.fromVersion && (
                    <p className="text-sm text-muted-foreground">
                      {t('brokenInstall.restoreFailed', { fromVersion: record.fromVersion })}
                    </p>
                  )}
                  {canAct && (
                  <div className="flex flex-wrap gap-2 pt-2">
                    {canReinstall(record) && (
                      <button
                        type="button"
                        className={btn}
                        disabled={actionsDisabled}
                        data-testid={`broken-install-reinstall-${record.id}`}
                        onClick={() => void run(record, 'reinstall')}
                      >
                        {t('brokenInstall.actions.reinstall', { fromVersion: record.fromVersion })}
                      </button>
                    )}
                    <button
                      type="button"
                      className={btn}
                      disabled={actionsDisabled}
                      data-testid={`broken-install-latest-${record.id}`}
                      onClick={() => void run(record, 'latest')}
                    >
                      {t('brokenInstall.actions.latest')}
                    </button>
                    <button
                      type="button"
                      className={btn}
                      disabled={actionsDisabled}
                      data-testid={`broken-install-recheck-${record.id}`}
                      onClick={() => void run(record, 'recheck')}
                    >
                      {t('brokenInstall.actions.recheck')}
                    </button>
                    <button
                      type="button"
                      className={btn}
                      disabled={rowBusy}
                      data-testid={`broken-install-dismiss-${record.id}`}
                      onClick={() => setConfirmDismiss(record)}
                    >
                      {t('brokenInstall.actions.dismiss')}
                    </button>
                  </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>}
      {loadFailed && records.length > 0 && (
        <div className="mt-2">
          <ReadFailed
            message={t('brokenInstall.refreshFailed')}
            onRetry={load}
            testId="broken-install-refresh-failed"
            retryTestId="broken-install-refresh-retry"
          />
        </div>
      )}
      <ConfirmDialog
        open={confirmDismiss !== null}
        onClose={() => setConfirmDismiss(null)}
        onConfirm={() => {
          const record = confirmDismiss;
          setConfirmDismiss(null);
          if (record) void run(record, 'dismiss');
        }}
        title={t('brokenInstall.dismissConfirm.title')}
        message={t('brokenInstall.dismissConfirm.message')}
        confirmLabel={t('brokenInstall.actions.dismiss')}
        variant="warning"
        confirmTestId="broken-install-dismiss-confirm"
      />
    </StateRegion>
  );
}

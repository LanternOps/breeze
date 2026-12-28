import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import {
  activatePatchAdvisory,
  AdvisoryListError,
  listPatchAdvisories,
  setPatchAdvisoryPublishApproval,
  withdrawPatchAdvisory,
  type AdminPatchAdvisory,
} from '@/lib/api/patchAdvisories';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import AccessDenied from '../shared/AccessDenied';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../lib/i18n';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'error';

/** The server's floor for a withdrawal reason (`withdrawBodySchema`). */
const REASON_MIN = 3;
const REASON_MAX = 500;
const TH_CLASS = 'px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground';

/**
 * Platform review of instance patch advisories (#14129, spec §9 and §11). Platform admins only:
 * the counts shown here (partners, devices) are never sent to a tenant. A candidate is computed
 * for review and enforces nothing until it is activated; an active advisory shows to every
 * partner with the package in its fleet until it expires or is withdrawn.
 *
 * Activate and withdraw need a session signed in with two-factor authentication; the server
 * answers 403 `MFA_REQUIRED` otherwise, which is explained, not treated as "not a platform admin".
 */
export default function PatchAdvisoriesAdmin() {
  const { t } = useTranslation('admin');
  const [rows, setRows] = useState<AdminPatchAdvisory[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [busy, setBusy] = useState(false);
  // A reload after a change failed: the rows on screen are the last good read.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const loaded = useRef(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const readSeq = useRef(0);
  const [confirmActivate, setConfirmActivate] = useState<AdminPatchAdvisory | null>(null);
  const [confirmPublish, setConfirmPublish] = useState<AdminPatchAdvisory | null>(null);
  const [withdrawing, setWithdrawing] = useState<AdminPatchAdvisory | null>(null);
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      const list = await listPatchAdvisories();
      if (!mounted.current || seq !== readSeq.current) return;
      loaded.current = true;
      setRows(list);
      setRefreshFailed(false);
      setLoadState('ready');
    } catch (err) {
      if (!mounted.current || seq !== readSeq.current) return;
      if (loaded.current && !(err instanceof AdvisoryListError && err.kind === 'unauthorized')) {
        setRefreshFailed(true);
        return;
      }
      setLoadState(err instanceof AdvisoryListError && err.kind === 'unauthorized' ? 'unauthorized' : 'error');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const friendly = (code: string): string | undefined =>
    code === 'MFA_REQUIRED' ? t('patchAdvisories.errors.mfaRequired') : undefined;

  // One mutation at a time. Returns true when it went through.
  const run = async (request: () => Promise<Response>, successMessage: string, errorFallback: string): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      await runAction({ request, errorFallback, successMessage, friendly });
      await load();
      return true;
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return false; // auth redirect handles it
      if (err instanceof ActionError && err.status === 403 && err.code !== 'MFA_REQUIRED') {
        if (mounted.current) setLoadState('unauthorized');
        return false;
      }
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      // 409: another admin changed the row first. Show what it is now, and drop the dialog on it.
      if (err instanceof ActionError && err.status === 409) {
        if (mounted.current) setWithdrawing(null);
        await load();
      }
      return false;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const activate = (row: AdminPatchAdvisory) =>
    run(
      () => activatePatchAdvisory(row.id),
      t('patchAdvisories.toasts.activated', { packageId: row.packageId, version: row.version }),
      t('patchAdvisories.errors.activateFailed'),
    );

  const setApproval = (row: AdminPatchAdvisory, approved: boolean) =>
    run(
      () => setPatchAdvisoryPublishApproval(row.id, approved),
      approved
        ? t('patchAdvisories.toasts.published', { packageId: row.packageId, version: row.version })
        : t('patchAdvisories.toasts.unpublished', { packageId: row.packageId, version: row.version }),
      approved ? t('patchAdvisories.errors.publishFailed') : t('patchAdvisories.errors.unpublishFailed'),
    );

  const withdraw = async (row: AdminPatchAdvisory, text: string) => {
    const done = await run(
      () => withdrawPatchAdvisory(row.id, text),
      t('patchAdvisories.toasts.withdrawn', { packageId: row.packageId, version: row.version }),
      t('patchAdvisories.errors.withdrawFailed'),
    );
    if (done && mounted.current) setWithdrawing(null);
  };

  const openWithdraw = (row: AdminPatchAdvisory) => {
    setReason('');
    setWithdrawing(row);
  };

  if (loadState === 'unauthorized') {
    return <AccessDenied testId="patch-advisories-unauthorized" message={t('patchAdvisories.unauthorized')} />;
  }
  if (loadState === 'loading' && rows.length === 0) {
    return <p className="py-12 text-center text-sm text-muted-foreground" role="status" data-testid="patch-advisories-loading">{t('patchAdvisories.loading')}</p>;
  }
  if (loadState === 'error') {
    return (
      <div className="rounded-lg border bg-card p-6 text-center shadow-xs" data-testid="patch-advisories-error">
        <p className="text-sm text-muted-foreground">{t('patchAdvisories.loadFailed')}</p>
        <button
          type="button"
          data-testid="patch-advisories-retry"
          onClick={() => { setLoadState('loading'); void load(); }}
          className="mt-3 h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= REASON_MIN;

  return (
    <div className="space-y-4" data-testid="patch-advisories-admin">
      <PageHeader
        icon={<ShieldAlert className="h-5 w-5" />}
        title={t('patchAdvisories.title')}
        description={t('patchAdvisories.description')}
      />
      <p className="max-w-3xl rounded-md border bg-muted/30 px-3 py-2 text-sm" data-testid="patch-advisories-note">
        {t('patchAdvisories.note')}
      </p>

      {refreshFailed && (
        <p className="text-sm text-muted-foreground" role="status" data-testid="patch-advisories-refresh-failed">{t('patchAdvisories.refreshFailed')}</p>
      )}

      {rows.length === 0 ? (
        <p className="rounded-lg border bg-card px-6 py-10 text-center text-sm text-muted-foreground shadow-xs" data-testid="patch-advisories-empty">
          {t('patchAdvisories.empty')}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40">
              <tr>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.package')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.version')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.severity')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.state')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.partners')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.devices')}</th>
                <th className={TH_CLASS}>{t('patchAdvisories.columns.expires')}</th>
                <th className={`${TH_CLASS} text-right`}><span className="sr-only">{t('patchAdvisories.columns.actions')}</span></th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((row) => (
                <tr key={row.id} data-testid={`patch-advisory-row-${row.id}`}>
                  <td className="px-4 py-3 font-medium">{row.packageId}</td>
                  <td className="px-4 py-3 font-mono text-xs">{row.version}</td>
                  <td className="px-4 py-3" data-testid={`patch-advisory-severity-${row.id}`}>
                    {t(/* i18n-dynamic */ `patchAdvisories.severity.${row.severity}`)}
                  </td>
                  <td className="px-4 py-3" data-testid={`patch-advisory-state-${row.id}`}>
                    {t(/* i18n-dynamic */ `patchAdvisories.state.${row.state}`)}
                    {row.state === 'withdrawn' && row.withdrawalReason && (
                      <span className="block text-xs text-muted-foreground">{row.withdrawalReason}</span>
                    )}
                    {row.publishState === 'approved' && (
                      <span className="block text-xs text-muted-foreground" data-testid={`patch-advisory-published-${row.id}`}>
                        {t('patchAdvisories.publishedLabel')}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3" data-testid={`patch-advisory-partners-${row.id}`}>{row.counts.partners}</td>
                  <td className="px-4 py-3" data-testid={`patch-advisory-devices-${row.id}`}>{row.counts.devices}</td>
                  <td className="px-4 py-3" data-testid={`patch-advisory-expires-${row.id}`}>
                    {row.expiresAt ? formatDate(row.expiresAt) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {row.state === 'candidate' && (
                      <button
                        type="button"
                        data-testid={`patch-advisory-activate-${row.id}`}
                        disabled={busy}
                        aria-label={t('patchAdvisories.activateRow', { packageId: row.packageId, version: row.version })}
                        onClick={() => setConfirmActivate(row)}
                        className="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('patchAdvisories.activate')}
                      </button>
                    )}
                    {row.origin === 'instance' && row.state === 'active' && row.publishState === 'none' && (
                      <button
                        type="button"
                        data-testid={`patch-advisory-publish-${row.id}`}
                        disabled={busy}
                        aria-label={t('patchAdvisories.publishRow', { packageId: row.packageId, version: row.version })}
                        onClick={() => setConfirmPublish(row)}
                        className="mr-2 h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('patchAdvisories.publish')}
                      </button>
                    )}
                    {row.publishState === 'approved' && (
                      <button
                        type="button"
                        data-testid={`patch-advisory-unpublish-${row.id}`}
                        disabled={busy}
                        aria-label={t('patchAdvisories.unpublishRow', { packageId: row.packageId, version: row.version })}
                        onClick={() => void setApproval(row, false)}
                        className="mr-2 h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('patchAdvisories.unpublish')}
                      </button>
                    )}
                    {row.state === 'active' && (
                      <button
                        type="button"
                        data-testid={`patch-advisory-withdraw-${row.id}`}
                        disabled={busy}
                        aria-label={t('patchAdvisories.withdrawRow', { packageId: row.packageId, version: row.version })}
                        onClick={() => openWithdraw(row)}
                        className="h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('patchAdvisories.withdraw')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={confirmActivate !== null}
        onClose={() => setConfirmActivate(null)}
        onConfirm={() => {
          const row = confirmActivate;
          setConfirmActivate(null);
          if (row) void activate(row);
        }}
        title={t('patchAdvisories.activateConfirm.title')}
        message={confirmActivate ? t('patchAdvisories.activateConfirm.message', { packageId: confirmActivate.packageId, version: confirmActivate.version }) : ''}
        confirmLabel={t('patchAdvisories.activate')}
        variant="warning"
        confirmTestId="patch-advisory-activate-confirm"
      />

      <ConfirmDialog
        open={confirmPublish !== null}
        onClose={() => setConfirmPublish(null)}
        onConfirm={() => {
          const row = confirmPublish;
          setConfirmPublish(null);
          if (row) void setApproval(row, true);
        }}
        title={t('patchAdvisories.publishConfirm.title')}
        message={confirmPublish ? t('patchAdvisories.publishConfirm.message', { packageId: confirmPublish.packageId, version: confirmPublish.version }) : ''}
        confirmLabel={t('patchAdvisories.publish')}
        variant="warning"
        confirmTestId="patch-advisory-publish-confirm"
      />

      {withdrawing && (
        <Dialog open onClose={() => setWithdrawing(null)} title={t('patchAdvisories.withdrawDialog.title')} labelledBy="withdraw-advisory-title" maxWidth="md" className="p-6">
          <h2 id="withdraw-advisory-title" className="text-lg font-semibold">{t('patchAdvisories.withdrawDialog.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('patchAdvisories.withdrawDialog.explain', { packageId: withdrawing.packageId, version: withdrawing.version })}
          </p>
          <form
            className="mt-4 space-y-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && reasonValid) void withdraw(withdrawing, trimmedReason);
            }}
          >
            <div>
              <label htmlFor="withdraw-advisory-reason" className="text-sm font-medium">{t('patchAdvisories.withdrawDialog.reasonLabel')}</label>
              <input
                id="withdraw-advisory-reason"
                data-testid="patch-advisory-withdraw-reason"
                value={reason}
                maxLength={REASON_MAX}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('patchAdvisories.withdrawDialog.reasonPlaceholder')}
                className="mt-1.5 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                autoComplete="off"
              />
              <p className="mt-1 text-xs text-muted-foreground">{t('patchAdvisories.withdrawDialog.reasonHint', { min: REASON_MIN })}</p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setWithdrawing(null)} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted">
                {t('common:actions.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy || !reasonValid}
                data-testid="patch-advisory-withdraw-submit"
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('patchAdvisories.withdrawDialog.submit')}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}

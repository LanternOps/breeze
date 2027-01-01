import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ShieldOff } from 'lucide-react';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, LoadErrorState, LoadingState, StateRegion, loadErrorFromThrown, type LoadError } from '../shared/states';
import { heldVersionKey, listHeldVersions, setVersionHold, type HeldVersion } from '@/lib/api/heldVersions';
import HoldVersionDialog, { type HoldVersionInput } from './HoldVersionDialog';

/**
 * Why a version is held. Counts, the note and the holder come only to a caller with
 * partner-wide access, so a row without them (or with a zero count) reads in the
 * count-less wording rather than "0 of your devices".
 */
export function holdReason(row: HeldVersion, t: TFunction<'patches'>): { text: string; note: string | null } {
  // A Breeze advisory carries a severity and nothing else a tenant may see: no count, no holder.
  if (row.origin === 'advisory') {
    return {
      text: row.severity === 'removes_app' ? t('heldVersions.why.advisoryRemovesApp') : t('heldVersions.why.advisoryFailsToInstall'),
      note: null,
    };
  }
  switch (row.reasonCode) {
    case 'removes_app': {
      const count = row.damagedDevices ?? 0;
      return { text: count > 0 ? t('heldVersions.why.removesApp', { count }) : t('heldVersions.why.removesAppNoCount'), note: null };
    }
    case 'fails_to_install': {
      const count = row.failedDevices ?? 0;
      return { text: count > 0 ? t('heldVersions.why.failsToInstall', { count }) : t('heldVersions.why.failsToInstallNoCount'), note: null };
    }
    default: {
      const name = row.heldBy?.name;
      return { text: name ? t('heldVersions.why.heldBy', { name }) : t('heldVersions.why.heldManually'), note: row.note || null };
    }
  }
}

/** Who holds the version: Breeze by itself, a technician, or a Breeze advisory. */
function holdType(row: HeldVersion, t: TFunction<'patches'>): string {
  if (row.origin === 'advisory') return t('heldVersions.type.advisory');
  return row.origin === 'auto' ? t('heldVersions.type.auto') : t('heldVersions.type.manual');
}

/** The one organization an automatic hold applies to, or null when it applies to all. */
const limitedTo = (row: HeldVersion) => (row.origin === 'advisory' ? null : row.limitedToOrg ?? null);

/**
 * The Held versions tab (#14129, spec §8.6): the versions this partner will not install,
 * with Release per row and Hold a version for the users who may manage partner-wide state.
 * Hold and Release need a session signed in with two-factor authentication; the server
 * refuses otherwise and the toast says so.
 */
export default function HeldVersionsTab() {
  const { t } = useTranslation('patches');
  // Same answer the server gives for writing a hold (/users/me `canManagePartnerWide`).
  // Absent (not loaded yet) shows the controls; the server still refuses a caller without access.
  const canManage = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const [rows, setRows] = useState<HeldVersion[] | null>(null);
  const [failure, setFailure] = useState<LoadError | null>(null);
  const [busy, setBusy] = useState(false);
  // Exact in-flight latch: `busy` is render state, so two events in one tick could both read false.
  const inFlight = useRef(false);
  const [confirmRelease, setConfirmRelease] = useState<HeldVersion | null>(null);
  const [holdOpen, setHoldOpen] = useState(false);
  const mounted = useRef(true);
  const readSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      const list = await listHeldVersions();
      if (!mounted.current || seq !== readSeq.current) return;
      setRows(list);
      setFailure(null);
    } catch (err) {
      if (!mounted.current || seq !== readSeq.current) return;
      const next = loadErrorFromThrown(err);
      if (next?.kind === 'forbidden') setRows(null);
      setFailure(next);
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
    code === 'MFA_REQUIRED' ? t('heldVersions.errors.mfaRequired') : undefined;

  // One mutation at a time: the buttons are disabled while any request is in flight.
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
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      return false;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const release = (row: HeldVersion) =>
    run(
      () => setVersionHold({ provider: row.provider, packageId: row.packageId, version: row.version }, 'released'),
      t('heldVersions.toasts.released', { packageId: row.packageId, version: row.version }),
      t('heldVersions.errors.releaseFailed'),
    );

  const hold = async (input: HoldVersionInput) => {
    const done = await run(
      () => setVersionHold({ provider: 'winget', packageId: input.packageId, version: input.version }, 'held', input.note),
      t('heldVersions.toasts.held', { packageId: input.packageId, version: input.version }),
      t('heldVersions.errors.holdFailed'),
    );
    if (done && mounted.current) setHoldOpen(false);
  };

  const holdForAll = (row: HeldVersion) =>
    run(
      () => setVersionHold({ provider: row.provider, packageId: row.packageId, version: row.version }, 'held'),
      t('heldVersions.toasts.heldForAll', { packageId: row.packageId, version: row.version }),
      t('heldVersions.errors.holdFailed'),
    );

  return <StateRegion label={t('patchesPage.tabs.heldVersions')}>{
    rows === null && failure ? (
      <LoadErrorState
        error={failure}
        onRetry={() => { setFailure(null); void load(); }}
        title={t('heldVersions.loadFailed')}
        testId="held-versions-load-failed"
      />
    ) : rows === null ? (
      <LoadingState layout="rows" label={t('heldVersions.loading')} testId="held-versions-loading" />
    ) : (
    <div className="space-y-4" data-testid="held-versions-tab">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('heldVersions.description')}</p>
        {canManage && (
          <button
            type="button"
            data-testid="held-versions-hold-button"
            disabled={busy}
            onClick={() => setHoldOpen(true)}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ShieldOff className="h-4 w-4" aria-hidden="true" />
            {t('heldVersions.holdButton')}
          </button>
        )}
      </div>

      {failure && (
        <ReadFailed variant="warning" message={t('heldVersions.refreshFailed')} onRetry={load} testId="held-versions-refresh-failed" retryTestId="held-versions-refresh-retry" />
      )}

      {rows.length === 0 ? (
        <EmptyState size="sm" title={t('heldVersions.empty')} testId="held-versions-empty" />
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-3 font-medium">{t('heldVersions.columns.package')}</th>
                <th className="px-4 py-3 font-medium">{t('heldVersions.columns.version')}</th>
                <th className="px-4 py-3 font-medium">{t('heldVersions.columns.type')}</th>
                <th className="px-4 py-3 font-medium">{t('heldVersions.columns.why')}</th>
                <th className="px-4 py-3 font-medium">{t('heldVersions.columns.until')}</th>
                {canManage && <th className="px-4 py-3 text-right font-medium"><span className="sr-only">{t('heldVersions.columns.actions')}</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((row) => {
                const why = holdReason(row, t);
                const key = heldVersionKey(row);
                return (
                  <tr key={key} data-testid={`held-version-row-${key}`}>
                    <td className="px-4 py-3">
                      <div className="font-medium">{row.name ?? row.packageId}</div>
                      {row.name && <div className="text-xs text-muted-foreground">{row.packageId}</div>}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{row.version}</td>
                    <td className="px-4 py-3" data-testid={`held-version-type-${key}`}>{holdType(row, t)}</td>
                    <td className="px-4 py-3" data-testid={`held-version-why-${key}`}>
                      <span>{why.text}</span>
                      {limitedTo(row) && (
                        <span className="block text-xs text-muted-foreground" data-testid={`held-version-reach-${key}`}>
                          {t('heldVersions.onlyFor', { organization: limitedTo(row)!.name ?? t('heldVersions.oneOrganization') })}
                        </span>
                      )}
                      {why.note && <span className="block text-xs text-muted-foreground">{why.note}</span>}
                      {row.origin !== 'advisory' && row.fixesCves.length > 0 && (
                        <span className="block text-xs text-muted-foreground">{t('heldVersions.fixesCves', { cves: row.fixesCves.join(', ') })}</span>
                      )}
                    </td>
                    <td className="px-4 py-3" data-testid={`held-version-until-${key}`}>
                      {row.expiresAt ? formatDate(row.expiresAt) : t('heldVersions.untilReleased')}
                    </td>
                    {canManage && (
                      <td className="px-4 py-3 text-right">
                        {limitedTo(row) && (
                          <button
                            type="button"
                            data-testid={`held-version-hold-all-${key}`}
                            disabled={busy}
                            aria-label={t('heldVersions.holdForAllRow', { packageId: row.packageId, version: row.version })}
                            onClick={() => void holdForAll(row)}
                            className="mr-2 h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {t('heldVersions.holdForAll')}
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`held-version-release-${key}`}
                          disabled={busy}
                          aria-label={t('heldVersions.releaseRow', { packageId: row.packageId, version: row.version })}
                          onClick={() => setConfirmRelease(row)}
                          className="h-8 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {t('heldVersions.release')}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={confirmRelease !== null}
        onClose={() => setConfirmRelease(null)}
        onConfirm={() => {
          const row = confirmRelease;
          setConfirmRelease(null);
          if (row) void release(row);
        }}
        title={t('heldVersions.releaseConfirm.title')}
        message={confirmRelease ? t('heldVersions.releaseConfirm.message', { packageId: confirmRelease.packageId, version: confirmRelease.version }) : ''}
        confirmLabel={t('heldVersions.release')}
        variant="warning"
        confirmTestId="held-version-release-confirm"
      />
      {/* Mounted only while open, so each opening starts with an empty form. */}
      {holdOpen && <HoldVersionDialog open busy={busy} onClose={() => setHoldOpen(false)} onSubmit={(input) => void hold(input)} />}
    </div>
    )
  }</StateRegion>;
}

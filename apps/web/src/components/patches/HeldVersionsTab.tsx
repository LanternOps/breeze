import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldOff } from 'lucide-react';
import { runAction, ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListSource, type ObjectAction } from '../shared/list';
import { LoadErrorState, LoadingState, StateRegion, loadErrorFromThrown, type LoadError } from '../shared/states';
import { heldVersionKey, listHeldVersions, setVersionHold, type HeldVersion } from '@/lib/api/heldVersions';
import { HELD_VERSION_COLUMNS, heldVersionColumns, heldVersionMatches, limitedTo } from './heldVersionColumns';
import HoldVersionDialog, { type HoldVersionInput } from './HoldVersionDialog';

/** Prefix of this list's hash keys: its own, so the tabs never share a search. */
export const HELD_VERSIONS_LIST_HASH_PREFIX = 'held';

/**
 * The Held versions tab (#14129, spec §8.6): the versions this partner will not install,
 * with Release per row and Hold a version for the users who may write a hold.
 * Hold and Release need a session signed in with two-factor authentication; the server
 * refuses otherwise and the toast says so.
 */
export default function HeldVersionsTab() {
  const { t } = useTranslation('patches');
  // What `POST /patches/held-versions` asks for: to run actions on devices, and the partner-wide right
  // (/users/me `canManagePartnerWide`; a session from before that field counts as having it).
  const { can } = usePermissions();
  const partnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const canManage = partnerWide && can('devices', 'execute');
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

  const columns = useMemo(() => heldVersionColumns(t), [t]);
  const matches = useMemo(() => heldVersionMatches(t), [t]);
  const source: ListSource<HeldVersion, never> = { kind: 'static', rows: rows ?? [], whole: true, matches, staleError: failure, onRetry: load };
  const action = (
    id: string, label: string, act: (row: HeldVersion) => unknown, more: Partial<ObjectAction<HeldVersion, never>>,
  ): ObjectAction<HeldVersion, never> => ({
    id,
    label,
    appliesTo: () => true,
    // One request at a time.
    blockedReason: busy ? t('common:states.processing') : undefined,
    surfaces: ['row'],
    run: async (targets) => {
      const row = targets.mode === 'ids' ? rows?.find((one) => heldVersionKey(one) === targets.ids[0]) : undefined;
      if (row) await act(row);
    },
    ...more,
  });
  const actions = [
    action('release', t('heldVersions.release'), setConfirmRelease, {
      primary: true, accessibleName: (row) => t('heldVersions.releaseRow', { packageId: row.packageId, version: row.version }),
    }),
    action('holdForAll', t('heldVersions.holdForAll'), holdForAll, { visibleFor: (row) => limitedTo(row) !== null }),
  ];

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

      <ObjectList<HeldVersion, never>
        listId="held-versions"
        hashPrefix={HELD_VERSIONS_LIST_HASH_PREFIX}
        label={t('patchesPage.tabs.heldVersions')}
        object={t('heldVersions.object')}
        columns={columns}
        defaultColumns={HELD_VERSION_COLUMNS}
        source={source}
        getRowId={heldVersionKey}
        getRowLabel={(row) => `${row.packageId} ${row.version}`}
        rowSelection={false}
        actions={canManage ? actions : []}
        toolbar={(list) => (
          <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-96">
            <SearchBox value={list.search} onChange={list.setSearch} scope={t('heldVersions.search')} wait={false} testId="held-versions-search" />
          </div>
        )}
        states={{ empty: <EmptyState size="sm" variant="plain" title={t('heldVersions.empty')} testId="held-versions-empty" /> }}
        testId="held-versions"
      />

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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { usePageHistory } from '@/lib/usePageHistory';
import {
  activatePatchAdvisory,
  AdvisoryListRefused,
  listPatchAdvisories,
  setPatchAdvisoryPublishApproval,
  withdrawPatchAdvisory,
  type AdminPatchAdvisory,
  type AdvisoryQuery,
  type AdvisorySort,
  type AdvisoryState,
} from '@/lib/api/patchAdvisories';
import { wasReplaced } from '../../hooks/requestLimit';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { PlatformAdminOnly } from './PlatformAdminOnly';
import { ADVISORY_STATES, patchAdvisoryFilterFields } from './patchAdvisoryFilter';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ActionTargets, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState, loadErrorFromThrown, MissingValue } from '../shared/states';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../lib/i18n';

/** The server's floor for a withdrawal reason (`withdrawBodySchema`). */
const REASON_MIN = 3;
const REASON_MAX = 500;
const SEARCH_MAX = 255;
const DEFAULT_COLUMNS = ['package', 'version', 'severity', 'state', 'partners', 'devices', 'expires'];

const nameOf = (row: AdminPatchAdvisory) => `${row.packageId} ${row.version}`;

const toServerQuery = ({ page, pageSize, search, filter, sort }: ListQueryState): AdvisoryQuery => ({
  limit: pageSize,
  offset: (page - 1) * pageSize,
  search: search.trim() || undefined,
  state: (valueOfField(filter, 'state') as AdvisoryState | null) ?? undefined,
  ...(sort && { sort: sort.key as AdvisorySort, order: sort.dir }),
});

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
  usePageHistory();
  const { t } = useTranslation('admin');
  /** What ended the page. */
  const [ended, setEnded] = useState<'signedOut' | 'forbidden' | null>(null);
  const [busy, setBusy] = useState(false);
  // Another number reads the page on screen again, in place.
  const [refreshToken, setRefreshToken] = useState(0);
  const inFlight = useRef(false);
  // After a change the actions wait until the rows were read again: the ones on screen show the state before it.
  const rowsAreOld = useRef(false);
  const mounted = useRef(true);
  // The rows on screen, for an action that gets an id.
  const shown = useRef(new Map<string, AdminPatchAdvisory>());
  const [confirmActivate, setConfirmActivate] = useState<AdminPatchAdvisory | null>(null);
  const [confirmPublish, setConfirmPublish] = useState<AdminPatchAdvisory | null>(null);
  const [withdrawing, setWithdrawing] = useState<AdminPatchAdvisory | null>(null);
  const [reason, setReason] = useState('');

  const load = useCallback(async (query: AdvisoryQuery, signal: AbortSignal) => {
    // A read that began before the change says nothing about it.
    const afterChange = rowsAreOld.current;
    try {
      const page = await listPatchAdvisories(query, signal);
      if (!signal.aborted) shown.current = new Map(page.rows.map((row) => [row.id, row]));
      return page;
    } catch (err) {
      if (err instanceof AdvisoryListRefused) {
        if (!signal.aborted) setEnded(err.status === 401 ? 'signedOut' : 'forbidden');
        throw { kind: 'forbidden', message: '', retryable: false };
      }
      const failure = loadErrorFromThrown(err);
      throw failure && { ...failure, message: t('patchAdvisories.loadFailed') };
    } finally {
      if (afterChange && !wasReplaced(signal)) {
        rowsAreOld.current = false;
        setBusy(false);
      }
    }
  }, [t]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const readAgain = () => {
    rowsAreOld.current = true;
    setRefreshToken((n) => n + 1);
  };

  const friendly = (code: string): string | undefined =>
    code === 'MFA_REQUIRED' ? t('patchAdvisories.errors.mfaRequired') : undefined;

  // One mutation at a time. Returns true when it went through.
  const run = async (request: () => Promise<Response>, successMessage: string, errorFallback: string): Promise<boolean> => {
    if (inFlight.current || rowsAreOld.current) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      await runAction({ request, errorFallback, successMessage, friendly });
      readAgain();
      return true;
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return false; // auth redirect handles it
      if (err instanceof ActionError && err.status === 403 && err.code !== 'MFA_REQUIRED') {
        if (mounted.current) setEnded('forbidden');
        return false;
      }
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      // 409: another admin changed the row first. Show what it is now, and drop the dialog on it.
      if (err instanceof ActionError && err.status === 409) {
        if (mounted.current) setWithdrawing(null);
        readAgain();
      }
      return false;
    } finally {
      inFlight.current = false;
      if (mounted.current && !rowsAreOld.current) setBusy(false);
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

  const { requestClose: closeWithdraw, discardDialog } = useDiscardGuard({
    dirty: ended === null && withdrawing !== null && reason !== '',
    busy,
    onClose: () => setWithdrawing(null),
  });

  const openWithdraw = (row: AdminPatchAdvisory) => {
    setReason('');
    setWithdrawing(row);
  };

  const columns = useMemo<ListColumn<AdminPatchAdvisory>[]>(() => {
    // The counts are computed for the rows of one page, so the server has no order of them.
    const countsNotSortable = t('patchAdvisories.sortNotHere');
    return [
      { id: 'package', label: t('patchAdvisories.columns.package'), locked: true, card: 'title', sortKey: 'package', cell: (row) => <span className="break-words font-medium">{row.packageId}</span> },
      { id: 'version', label: t('patchAdvisories.columns.version'), sortKey: 'version', cell: (row) => <span className="break-all font-mono text-xs">{row.version}</span> },
      {
        id: 'severity', label: t('patchAdvisories.columns.severity'), sortKey: 'severity',
        cell: (row) => <span data-testid={`patch-advisory-severity-${row.id}`}>{t(/* i18n-dynamic */ `patchAdvisories.severity.${row.severity}`)}</span>,
      },
      {
        id: 'state', label: t('patchAdvisories.columns.state'), sortKey: 'state',
        cell: (row) => (
          <div data-testid={`patch-advisory-state-${row.id}`}>
            {t(/* i18n-dynamic */ `patchAdvisories.state.${row.state}`)}
            {row.state === 'withdrawn' && row.withdrawalReason && (
              <span className="block break-words text-xs text-muted-foreground">{row.withdrawalReason}</span>
            )}
            {row.publishState === 'approved' && (
              <span className="block text-xs text-muted-foreground" data-testid={`patch-advisory-published-${row.id}`}>
                {t('patchAdvisories.publishedLabel')}
              </span>
            )}
          </div>
        ),
      },
      {
        id: 'partners', label: t('patchAdvisories.columns.partners'), sortDisabledReason: countsNotSortable,
        cell: (row) => <span data-testid={`patch-advisory-partners-${row.id}`}>{row.counts.partners}</span>,
      },
      {
        id: 'devices', label: t('patchAdvisories.columns.devices'), sortDisabledReason: countsNotSortable,
        cell: (row) => <span data-testid={`patch-advisory-devices-${row.id}`}>{row.counts.devices}</span>,
      },
      {
        id: 'expires', label: t('patchAdvisories.columns.expires'), sortKey: 'expires',
        cell: (row) => <span data-testid={`patch-advisory-expires-${row.id}`}>{row.expiresAt ? formatDate(row.expiresAt) : <MissingValue reason="none" />}</span>,
      },
    ];
  }, [t]);

  const fields = useMemo(() => patchAdvisoryFilterFields(t), [t]);
  const supports = useMemo(() => oneValuePerField({ state: ADVISORY_STATES }, t('patchAdvisories.filterNotHere')), [t]);

  const onRow = (act: (row: AdminPatchAdvisory) => unknown) => async (targets: ActionTargets<AdvisoryQuery>) => {
    const row = targets.mode === 'ids' ? shown.current.get(targets.ids[0] ?? '') : undefined;
    if (row) await act(row);
  };
  const common = { appliesTo: () => true as const, surfaces: ['row' as const], blockedReason: busy ? t('patchAdvisories.busy') : undefined };
  const named = (row: AdminPatchAdvisory) => ({ packageId: row.packageId, version: row.version });
  const actions: ObjectAction<AdminPatchAdvisory, AdvisoryQuery>[] = [
    {
      ...common, id: 'activate', label: t('patchAdvisories.activate'), primary: true,
      accessibleName: (row) => t('patchAdvisories.activateRow', named(row)),
      visibleFor: (row) => row.state === 'candidate',
      run: onRow(setConfirmActivate),
    },
    {
      ...common, id: 'publish', label: t('patchAdvisories.publish'),
      visibleFor: (row) => row.origin === 'instance' && row.state === 'active' && row.publishState === 'none',
      run: onRow(setConfirmPublish),
    },
    {
      ...common, id: 'unpublish', label: t('patchAdvisories.unpublish'),
      visibleFor: (row) => row.publishState === 'approved',
      run: onRow((row) => setApproval(row, false)),
    },
    {
      ...common, id: 'withdraw', label: t('patchAdvisories.withdraw'), confirm: 'destructive',
      visibleFor: (row) => row.state === 'active',
      run: onRow(openWithdraw),
    },
  ];

  const heading = { title: t('patchAdvisories.title'), icon: <ShieldAlert className="h-5 w-5" /> };
  if (ended) {
    return <PlatformAdminOnly {...heading} signedOut={ended === 'signedOut'} testId="patch-advisories-unauthorized" />;
  }

  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= REASON_MIN;

  return (
    <div className="space-y-4" data-testid="patch-advisories-admin">
      <PageHeader
        {...heading}
        description={t('patchAdvisories.description')}
      />
      <p className="max-w-3xl rounded-md border bg-muted/30 px-3 py-2 text-sm" data-testid="patch-advisories-note">
        {t('patchAdvisories.note')}
      </p>

      <ObjectList<AdminPatchAdvisory, AdvisoryQuery>
        listId="patch-advisories"
        label={t('patchAdvisories.title')}
        object={t('patchAdvisories.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load, supports }}
        refreshToken={refreshToken}
        getRowId={(row) => row.id}
        getRowLabel={nameOf}
        rowSelection={false}
        actions={actions}
        states={{ empty: <EmptyState title={t('patchAdvisories.empty')} testId="patch-advisories-empty" /> }}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            supports={supports}
            search={{ scope: t('patchAdvisories.search'), maxLength: SEARCH_MAX, wait: false }}
            advanced={false}
            testId="patch-advisories-filter"
          />
        )}
        testId="patch-advisories"
      />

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
        <Dialog open onClose={closeWithdraw} title={t('patchAdvisories.withdrawDialog.title')} labelledBy="withdraw-advisory-title" maxWidth="md" className="p-6">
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
              <button type="button" onClick={closeWithdraw} disabled={busy} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50">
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
      {discardDialog}
    </div>
  );
}

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../../lib/fetchAllOrganizations';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { ListPager } from '../../shared/list/ListPager';
import { ListSortSelect } from '../../shared/list/ListSortSelect';
import { CardActions, CardField, DataCard, ResponsiveTable } from '../../shared/ResponsiveTable';
import { SortableTh } from '../../shared/SortableTh';
import { useSortedPages } from '../useSortedPages';
import { AddDomainForm } from './AddDomainForm';
import { DomainVerificationPanel } from './DomainVerificationPanel';
import { UNKNOWN_AVAILABILITY, loadDomainTabStatus, type DomainMethodAvailability } from './methodAvailability';
import { PasswordFallbackNotice } from '../portalAccess/PasswordFallbackNotice';
import type { PortalPasswordFallbackNotice } from '../portalAccess/types';
import { clearedLabel, stateBadgeClass, stateLabel } from './labels';
import { customerDomainUrl, customerDomainsUrl, normalizeCustomerDomainList, type CustomerDomainView } from './types';

type Props = { orgId: string };

type LoadState = { status: 'loading' } | { status: 'forbidden' } | { status: 'error' } | { status: 'ready' };
type OrgOption = { id: string; name: string };

const COLUMNS = ['domain', 'status', 'checked', 'active', 'autoCreate'] as const;
/** The edge of the fixed cell says that more columns stand under it, as in the shared list. */
const STICKY_END = 'sticky right-0 z-[1] shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';

/** A domain that needs a second line breaks after a dot, not inside a word. */
const atDots = (domain: string) => domain.split('.').map((part, i) => <Fragment key={i}>{i > 0 && <>.<wbr /></>}{part}</Fragment>);

const toLogin = () => void navigateTo('/login', { replace: true });

/**
 * Organization › Domains (portal registration W5, spec §5.4): the one home for
 * an org's customer email domains. A declared row routes mail; a verified row is
 * proof of ownership that self-registration (W6) and Google sign-in (W7) trust.
 * Governance is the ticket-config gate (plan D9, OD7); the tab is shown only to
 * partner / system callers, and a 403 here means the caller lacks the admin role.
 */
export default function OrgDomainsTab({ orgId }: Props) {
  const { t } = useTranslation('settings');
  const [rows, setRows] = useState<CustomerDomainView[]>([]);
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [availability, setAvailability] = useState<DomainMethodAvailability>(UNKNOWN_AVAILABILITY);
  const [passwordFallback, setPasswordFallback] = useState<PortalPasswordFallbackNotice | null>(null);
  const [openPanel, setOpenPanel] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // The panel renders below the table, possibly off-screen from the row that opened it.
  useEffect(() => {
    if (openPanel) panelRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [openPanel]);
  const [savingRow, setSavingRow] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<CustomerDomainView | null>(null);
  const [moving, setMoving] = useState<CustomerDomainView | null>(null);
  const [moveTarget, setMoveTarget] = useState('');
  const [moveOrgs, setMoveOrgs] = useState<OrgOption[] | null>(null);
  const [moveOrgsFailed, setMoveOrgsFailed] = useState(false);
  /** A refresh after a successful change failed: the table may not show it yet. */
  const [stale, setStale] = useState(false);
  const seq = useRef(0);

  const loadRows = useCallback(async (opts: { silent?: boolean } = {}) => {
    const mine = (seq.current += 1);
    if (!opts.silent) setLoad({ status: 'loading' });
    try {
      const res = await fetchWithAuth(customerDomainsUrl(orgId));
      if (mine !== seq.current) return;
      if (res.status === 401) { toLogin(); return; }
      if (res.status === 403) { setLoad({ status: 'forbidden' }); return; }
      if (!res.ok) throw new Error(`customer domains load failed: ${res.status}`);
      const body = (await res.json()) as { data?: unknown };
      if (mine !== seq.current) return;
      setRows(normalizeCustomerDomainList(body.data, 'OrgDomainsTab'));
      setLoad({ status: 'ready' });
      setStale(false);
    } catch (err) {
      if (mine !== seq.current) return;
      console.error('[OrgDomainsTab] load failed', err);
      // A silent refresh after a mutation keeps the table on screen and says it may be out of date.
      if (opts.silent) setStale(true);
      else setLoad({ status: 'error' });
    }
  }, [orgId]);

  useEffect(() => {
    void loadRows();
    return () => { seq.current += 1; };
  }, [loadRows]);

  useEffect(() => {
    let cancelled = false;
    void loadDomainTabStatus(orgId).then((status) => {
      if (cancelled) return;
      setAvailability(status.availability);
      setPasswordFallback(status.passwordFallback);
    });
    return () => { cancelled = true; };
  }, [orgId]);

  const refresh = useCallback(() => void loadRows({ silent: true }), [loadRows]);

  const patchRow = async (row: CustomerDomainView, patch: Record<string, unknown>, successMessage: string): Promise<boolean> => {
    setSavingRow(row.id);
    try {
      await runAction({
        request: () => fetchWithAuth(customerDomainUrl(orgId, row.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }),
        errorFallback: t('orgDomains.errors.save'),
        successMessage,
        onUnauthorized: toLogin,
      });
      refresh();
      return true;
    } catch (err) {
      if (!(err instanceof ActionError)) {
        console.error('[OrgDomainsTab] update failed', err);
        showToast({ type: 'error', message: t('orgDomains.errors.save') });
      }
      return false;
    } finally {
      setSavingRow(null);
    }
  };

  const deleteRow = async () => {
    if (!deleting) return;
    const row = deleting;
    setSavingRow(row.id);
    try {
      await runAction({
        request: () => fetchWithAuth(customerDomainUrl(orgId, row.id), { method: 'DELETE' }),
        errorFallback: t('orgDomains.errors.delete'),
        successMessage: t('orgDomains.toasts.deleted', { domain: row.domain }),
        onUnauthorized: toLogin,
      });
      setDeleting(null);
      if (openPanel === row.id) setOpenPanel(null);
      refresh();
    } catch (err) {
      if (!(err instanceof ActionError)) {
        console.error('[OrgDomainsTab] delete failed', err);
        showToast({ type: 'error', message: t('orgDomains.errors.delete') });
      }
    } finally {
      setSavingRow(null);
    }
  };

  const openMove = (row: CustomerDomainView) => {
    setMoving(row);
    setMoveTarget('');
    if (moveOrgs !== null) return;
    setMoveOrgsFailed(false);
    fetchAllOrganizationsFrom<OrgOption>('/orgs/organizations')
      .then((orgs) => setMoveOrgs(orgs))
      .catch((err) => {
        console.warn('[OrgDomainsTab] organizations failed to load', err);
        setMoveOrgsFailed(true);
      });
  };

  const confirmMove = async () => {
    if (!moving || !moveTarget) return;
    const targetName = moveOrgs?.find((o) => o.id === moveTarget)?.name ?? '';
    const ok = await patchRow(moving, { orgId: moveTarget }, t('orgDomains.toasts.moved', { domain: moving.domain, org: targetName }));
    if (ok) {
      if (openPanel === moving.id) setOpenPanel(null);
      setMoving(null);
    }
  };

  const list = useSortedPages({
    rows,
    testId: 'org-domains',
    // The address of Organization settings names the open tab and nothing else.
    inAddress: false,
    valueOf: {
      domain: (row) => row.domain,
      status: (row) => stateLabel(t, row),
      checked: (row) => (row.lastCheckedAt ? Date.parse(row.lastCheckedAt) : null),
      // On before off.
      active: (row) => (row.isActive ? 0 : 1),
      autoCreate: (row) => (row.autoCreateContact ? 0 : 1),
    },
  });

  if (load.status === 'loading') {
    return <p className="text-sm text-muted-foreground" data-testid="org-domains-loading">{t('common:states.loading')}</p>;
  }

  if (load.status === 'forbidden') {
    return (
      <section className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-domains-forbidden">
        {t('orgDomains.forbidden')}
      </section>
    );
  }

  if (load.status === 'error') {
    return (
      <section className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-domains-load-error">
        {t('orgDomains.errors.load')}{' '}
        <button type="button" data-testid="org-domains-retry" onClick={() => void loadRows()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </section>
    );
  }

  const columnLabel = {
    domain: t('orgDomains.columns.domain'),
    status: t('orgDomains.columns.status'),
    checked: t('orgDomains.columns.lastChecked'),
    active: t('common:states.active'),
    autoCreate: t('orgDomains.columns.autoCreateContact'),
  };

  // The table and the cards of a phone draw the same parts. Both are in the page, so each names its own.
  // "Declared — mail routing only" on one line would push the last column of the table under the actions.
  const renderState = (row: CustomerDomainView, id: string, shape = 'rounded-xl') => {
    const cleared = row.state !== 'verified' && row.clearedReason ? clearedLabel(t, row.clearedReason) : null;
    return (
      <>
        <span
          className={`inline-flex ${shape} px-2 py-0.5 text-xs font-medium ${stateBadgeClass(row.state)}`}
          data-testid={`${id}-state-${row.id}`}
        >
          {stateLabel(t, row)}
        </span>
        {row.state === 'verified' && !row.usableForSignIn && (
          <p className="mt-1 text-xs text-warning-ink" data-testid={`${id}-not-current-${row.id}`}>
            {row.isActive ? t('orgDomains.notCurrent') : t('orgDomains.inactiveSuspended')}
          </p>
        )}
        {cleared && (
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`${id}-cleared-${row.id}`}>{cleared}</p>
        )}
      </>
    );
  };
  const lastChecked = (row: CustomerDomainView) => (row.lastCheckedAt ? formatDateTime(row.lastCheckedAt) : t('orgDomains.neverChecked'));
  const renderActive = (row: CustomerDomainView, id: string) => (
    <input
      type="checkbox"
      aria-label={t('orgDomains.aria.active', { domain: row.domain })}
      checked={row.isActive}
      disabled={savingRow === row.id}
      onChange={(e) => void patchRow(row, { isActive: e.target.checked }, t('orgDomains.toasts.saved', { domain: row.domain }))}
      data-testid={`${id}-active-${row.id}`}
    />
  );
  const renderAutoCreate = (row: CustomerDomainView, id: string) => (
    <input
      type="checkbox"
      aria-label={t('orgDomains.aria.autoCreateContact', { domain: row.domain })}
      checked={row.autoCreateContact}
      disabled={savingRow === row.id}
      onChange={(e) => void patchRow(row, { autoCreateContact: e.target.checked }, t('orgDomains.toasts.saved', { domain: row.domain }))}
      data-testid={`${id}-auto-create-${row.id}`}
    />
  );
  const renderActions = (row: CustomerDomainView, id: string) => (
    <>
      <button
        type="button"
        aria-expanded={openPanel === row.id}
        aria-controls={`org-domains-panel-${row.id}`}
        aria-label={t('orgDomains.aria.verify', { domain: row.domain })}
        onClick={() => setOpenPanel((cur) => (cur === row.id ? null : row.id))}
        className="text-primary hover:underline"
        data-testid={`${id}-verify-${row.id}`}
      >
        {row.state === 'verified' ? t('orgDomains.actions.manageVerification') : t('orgDomains.actions.verify')}
      </button>
      <button
        type="button"
        onClick={() => openMove(row)}
        disabled={savingRow === row.id}
        aria-label={t('orgDomains.aria.move', { domain: row.domain })}
        className="text-muted-foreground hover:text-foreground disabled:opacity-50"
        data-testid={`${id}-move-${row.id}`}
      >
        {t('orgDomains.actions.move')}
      </button>
      <button
        type="button"
        onClick={() => setDeleting(row)}
        disabled={savingRow === row.id}
        aria-label={t('orgDomains.aria.delete', { domain: row.domain })}
        className="text-muted-foreground hover:text-foreground disabled:opacity-50"
        data-testid={`${id}-delete-${row.id}`}
      >
        {t('common:actions.delete')}
      </button>
    </>
  );

  const movingVerified = moving?.state === 'verified';
  const openRow = openPanel ? rows.find((r) => r.id === openPanel) ?? null : null;

  return (
    <section className="space-y-4 rounded-lg border bg-card p-6 shadow-xs" data-testid="org-domains-tab">
      <div>
        <h2 className="text-lg font-semibold">{t('orgDomains.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgDomains.description')}</p>
      </div>

      {passwordFallback && (
        <PasswordFallbackNotice
          orgId={orgId}
          notice={passwordFallback}
          testIdPrefix="org-domains"
          rerun={{ hash: 'portal' }}
          onDismissed={() => setPasswordFallback(null)}
        />
      )}

      {stale && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200" data-testid="org-domains-stale">
          {t('orgDomains.stale')}{' '}
          <button type="button" onClick={() => void loadRows({ silent: true })} className="underline" data-testid="org-domains-stale-retry">
            {t('common:actions.retry')}
          </button>
        </p>
      )}

      {rows.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground" data-testid="org-domains-empty">{t('orgDomains.empty')}</p>
      ) : (
        <ResponsiveTable
          variant="flat"
          table={(
            <table className="min-w-full divide-y text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  {COLUMNS.map((key) => <SortableTh key={key} {...list.column(key, columnLabel[key])} className="px-2 py-2" />)}
                  <th className={`bg-card px-2 py-2 font-medium ${STICKY_END}`}><span className="sr-only">{t('common:labels.actions')}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {list.pageRows.map((row) => (
                  <tr key={row.id} data-testid={`org-domains-row-${row.id}`}>
                    <td className="min-w-32 px-2 py-2 font-medium [overflow-wrap:anywhere]">{atDots(row.domain)}</td>
                    <td className="px-2 py-2">{renderState(row, 'org-domains')}</td>
                    <td className="px-2 py-2 text-muted-foreground">{lastChecked(row)}</td>
                    <td className="px-2 py-2">{renderActive(row, 'org-domains')}</td>
                    <td className="px-2 py-2">{renderAutoCreate(row, 'org-domains')}</td>
                    <td className={`whitespace-nowrap bg-card px-2 py-2 text-right ${STICKY_END}`}>
                      {/* Below each other, so that they leave the columns their room. */}
                      <div className="inline-flex flex-col items-end gap-x-3 gap-y-1 2xl:flex-row">{renderActions(row, 'org-domains')}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          cards={(
            <>
              {rows.length > 1 && (
                <ListSortSelect {...list.sortSelect} options={COLUMNS.map((key) => ({ key, label: columnLabel[key] }))} />
              )}
              {list.pageRows.map((row) => (
                <div key={row.id} data-testid={`org-domains-card-${row.id}`}>
                  <DataCard>
                    <p className="break-words font-medium">{row.domain}</p>
                    <div className="mt-1">{renderState(row, 'org-domains-card', 'whitespace-nowrap rounded-full')}</div>
                    <div className="mt-3 space-y-2">
                      <CardField label={columnLabel.checked}>{lastChecked(row)}</CardField>
                      <CardField label={columnLabel.active}>{renderActive(row, 'org-domains-card')}</CardField>
                      <CardField label={columnLabel.autoCreate}>{renderAutoCreate(row, 'org-domains-card')}</CardField>
                    </div>
                    <CardActions className="flex flex-wrap justify-end gap-x-4">{renderActions(row, 'org-domains-card')}</CardActions>
                  </DataCard>
                </div>
              ))}
            </>
          )}
        />
      )}
      {list.pager && <ListPager {...list.pager} />}

      {/* Rendered outside the scrolling table: inside a table row the panel takes the
          table's scrolled width and is cut off at the left edge on a phone (#11597). */}
      {openRow && (
        <div
          id={`org-domains-panel-${openRow.id}`}
          ref={panelRef}
          role="region"
          aria-labelledby={`org-domains-panel-title-${openRow.id}`}
          className="space-y-2"
          data-testid={`org-domains-panel-row-${openRow.id}`}
        >
          <h3 id={`org-domains-panel-title-${openRow.id}`} className="break-all text-sm font-medium">
            {t('orgDomains.verify.panelTitle', { domain: openRow.domain })}
          </h3>
          <DomainVerificationPanel key={openRow.id} orgId={orgId} domain={openRow} availability={availability} onChanged={refresh} />
        </div>
      )}

      <AddDomainForm orgId={orgId} onAdded={refresh} />

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => { if (savingRow === null) setDeleting(null); }}
        onConfirm={() => void deleteRow()}
        title={t('orgDomains.delete.title', { domain: deleting?.domain ?? '' })}
        message={deleting?.state === 'verified' ? t('orgDomains.delete.messageVerified') : t('orgDomains.delete.message')}
        confirmLabel={t('common:actions.delete')}
        variant="destructive"
        isLoading={deleting !== null && savingRow === deleting.id}
        confirmTestId="org-domains-delete-confirm"
      />

      <ConfirmDialog
        open={moving !== null}
        onClose={() => { if (savingRow === null) setMoving(null); }}
        onConfirm={() => void confirmMove()}
        title={t('orgDomains.move.title', { domain: moving?.domain ?? '' })}
        message={movingVerified ? t('orgDomains.move.messageVerified') : t('orgDomains.move.message')}
        confirmLabel={t('orgDomains.actions.move')}
        variant="warning"
        isLoading={moving !== null && savingRow === moving.id}
        confirmDisabled={!moveTarget}
        confirmTestId="org-domains-move-confirm"
        dialogTestId="org-domains-move-dialog"
      >
        <div className="mt-3 space-y-1">
          <label htmlFor="org-domains-move-target" className="text-xs font-medium">{t('orgDomains.move.targetLabel')}</label>
          {moveOrgsFailed ? (
            <p className="text-xs text-destructive" data-testid="org-domains-move-orgs-error">{t('orgDomains.move.orgsFailed')}</p>
          ) : (
            <select
              id="org-domains-move-target"
              value={moveTarget}
              onChange={(e) => setMoveTarget(e.target.value)}
              disabled={moveOrgs === null}
              className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
              data-testid="org-domains-move-target"
            >
              <option value="">{moveOrgs === null ? t('common:states.loading') : t('orgDomains.move.targetPlaceholder')}</option>
              {(moveOrgs ?? []).filter((o) => o.id !== orgId).map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          )}
        </div>
      </ConfirmDialog>
    </section>
  );
}

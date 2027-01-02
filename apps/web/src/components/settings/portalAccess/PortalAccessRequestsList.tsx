import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { focusLost } from '../../shared/overlayFocus';
import { CardActions, CardField, DataCard, ResponsiveTable } from '../../shared/ResponsiveTable';
import { ListPager } from '../../shared/list/ListPager';
import { ListSortSelect } from '../../shared/list/ListSortSelect';
import { SortableTh } from '../../shared/SortableTh';
import { useSortedPages } from '../useSortedPages';
import type {
  PortalAccessRequestDecideResult,
  PortalAccessRequestListItem,
  PortalAccessRequestSource,
} from './types';

/**
 * Pending portal access requests for one organization (portal registration W3,
 * #11380). Partner/system scope only: renders nothing while loading, when the
 * API refuses the caller (403/404), or when nothing is pending. Any other load
 * failure shows an error with Retry, so waiting requests are never hidden.
 */

// Static maps (no template keys) so keyUsage.test.ts can see every key.
const SOURCE_LABEL_KEYS: Record<PortalAccessRequestSource, string> = {
  self: 'portalAccessRequests.sources.self',
  entra: 'portalAccessRequests.sources.entra',
  google: 'portalAccessRequests.sources.google',
  addin_user: 'portalAccessRequests.sources.addin_user',
};

const RESULT_LABEL_KEYS: Record<string, string> = {
  PORTAL_ACCESS_REQUEST_NOT_FOUND: 'portalAccessRequests.results.notFound',
  PORTAL_ACCESS_REQUEST_NOT_PENDING: 'portalAccessRequests.results.notPending',
  PORTAL_ACCESS_REQUEST_ACCOUNT_EXISTS: 'portalAccessRequests.results.accountExists',
  PORTAL_ACCESS_REQUEST_IDENTITY_LINKED: 'portalAccessRequests.results.identityLinked',
  PORTAL_ACCESS_REQUEST_ENTRA_TENANT_NOT_PROVEN: 'portalAccessRequests.results.entraTenantNotProven',
  // W6 D11: a single approve's 409 gets the full reason as its toast; the bulk
  // route reports the same refusal per id as `domain_not_verified`.
  PORTAL_ACCESS_REQUEST_DOMAIN_NOT_VERIFIED: 'portalAccessRequests.errors.domainNotVerified',
  domain_not_verified: 'portalAccessRequests.results.domainNotVerified',
  // W7 (#11384): the same refusal for a google request names its Workspace
  // domain. The bulk route's per-id code is shared, so the row's source picks
  // the label (GOOGLE_RESULT_LABEL_KEYS).
  PORTAL_ACCESS_REQUEST_GOOGLE_DOMAIN_NOT_VERIFIED: 'portalAccessRequests.errors.googleDomainNotVerified',
};
const GOOGLE_RESULT_LABEL_KEYS: Record<string, string> = {
  domain_not_verified: 'portalAccessRequests.results.googleDomainNotVerified',
};
const RESULT_FAILED_KEY = 'portalAccessRequests.results.failed';

type DenyTarget = { kind: 'one'; request: PortalAccessRequestListItem } | { kind: 'bulk' };

/** `POST …/decide` accepts at most this many ids; a larger selection is sent in batches. */
const DECIDE_BATCH = 100;

const base = (orgId: string) => `/orgs/organizations/${orgId}/portal-access-requests`;
const NONE: PortalAccessRequestListItem[] = [];
const TABLE = 'portal-access-request';
const CARD = 'portal-access-request-card';
/** W6 D11 / W7 D8: approve would be refused, so it is off with the reason shown. */
const domainUnverified = (r: PortalAccessRequestListItem) => (r.source === 'self' || r.source === 'google') && r.domainVerified === false;
const unauthorized = () => void navigateTo('/login', { replace: true });

export function PortalAccessRequestsList({ orgId, onChanged }: { orgId: string; onChanged?: () => void }) {
  const { t } = useTranslation('settings');
  const [requests, setRequests] = useState<PortalAccessRequestListItem[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [denyTarget, setDenyTarget] = useState<DenyTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  // What approve, deny and decide ask for; the list itself asks for read only.
  const mayDecide = usePermissions().can('organizations', 'write');

  // Reads may overlap: an older answer never replaces a newer one.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = (seq.current += 1);
    try {
      const res = await fetchWithAuth(`${base(orgId)}?status=pending`);
      if (mine !== seq.current) return;
      if (res.status === 401) { unauthorized(); return; }
      if (res.status === 403 || res.status === 404) { setRequests(null); setLoadError(false); return; }
      if (!res.ok) throw new Error(`access requests load failed: ${res.status}`);
      const body = (await res.json()) as { data?: PortalAccessRequestListItem[]; hasMore?: boolean };
      if (mine !== seq.current) return;
      const rows = body.data ?? [];
      setRequests(rows);
      setHasMore(body.hasMore === true);
      setLoadError(false);
      const ids = new Set(rows.map((r) => r.id));
      setSelected((prev) => new Set([...prev].filter((id) => ids.has(id))));
      setRowErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id))));
    } catch (err) {
      if (mine !== seq.current) return;
      console.warn('[PortalAccessRequestsList] load failed', err);
      setLoadError(true);
    }
  }, [orgId]);

  useEffect(() => {
    setRequests(null);
    setSelected(new Set());
    setRowErrors({});
    setLoadError(false);
    void load();
  }, [load]);

  const sourceLabel = (r: PortalAccessRequestListItem): string => (r.source === 'google' && r.googleHostedDomain
    ? t('portalAccessRequests.sources.googleWithDomain', { domain: r.googleHostedDomain })
    : t(/* i18n-dynamic */ SOURCE_LABEL_KEYS[r.source]));
  const list = useSortedPages({
    rows: requests ?? NONE,
    complete: !hasMore,
    testId: 'portal-access-requests',
    // The address of Organization settings names the open tab and nothing else.
    inAddress: false,
    valueOf: {
      person: (r) => r.email,
      source: sourceLabel,
      requested: (r) => Date.parse(r.lastRequestedAt),
    },
  });

  /** Decided requests go at once; the list is read behind them. */
  const headingRef = useRef<HTMLHeadingElement>(null);
  const tookOut = useRef(false);
  const takeOut = (ids: string[]) => {
    tookOut.current = true;
    setRequests((shown) => shown && shown.filter((r) => !ids.includes(r.id)));
    setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
  };
  useEffect(() => {
    if (!tookOut.current) return;
    tookOut.current = false;
    // The pressed button went with its row, or waited disabled for the answer.
    if (focusLost()) headingRef.current?.focus({ preventScroll: true });
  }, [requests]);

  const friendly = (code: string): string | undefined => {
    const key = RESULT_LABEL_KEYS[code];
    return key ? t(/* i18n-dynamic */ key) : undefined;
  };

  const decideOne = async (request: PortalAccessRequestListItem, action: 'approve' | 'deny') => {
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`${base(orgId)}/${request.id}/${action}`, { method: 'POST' }),
        errorFallback: t('portalAccessRequests.errors.action'),
        successMessage: action === 'approve'
          ? t('portalAccessRequests.toasts.approved', { email: request.email })
          : t('portalAccessRequests.toasts.denied', { email: request.email }),
        friendly,
        onUnauthorized: unauthorized,
      });
      takeOut([request.id]);
      void load();
      if (action === 'approve') onChanged?.();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('portalAccessRequests.errors.action') });
      } else if (err.status === 404 || err.status === 409) {
        await load(); // the row is stale; refresh it
      }
    } finally {
      setBusy(false);
    }
  };

  const decideSelected = async (decision: 'approve' | 'deny') => {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBusy(true);
    try {
      // Batches run one after another; a failed batch stops the rest (runAction
      // has toasted it) and its ids, like any id without a result, read as failed.
      const results = new Map<string, string>();
      for (let i = 0; i < ids.length; i += DECIDE_BATCH) {
        const batch = ids.slice(i, i + DECIDE_BATCH);
        try {
          const body = await runAction<{ data?: PortalAccessRequestDecideResult[] }>({
            request: () => fetchWithAuth(`${base(orgId)}/decide`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ requestIds: batch, decision }),
            }),
            errorFallback: t('portalAccessRequests.errors.bulk'),
            onUnauthorized: unauthorized,
          });
          for (const r of body?.data ?? []) results.set(r.requestId, r.result);
        } catch (err) {
          // Nothing decided yet: keep the selection for another try. A 401 hands
          // off to the login redirect, so no partial-result summary either.
          if (results.size === 0 || (err instanceof ActionError && err.status === 401)) throw err;
          if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('portalAccessRequests.errors.bulk') });
          break;
        }
      }
      const done = decision === 'approve' ? 'approved' : 'denied';
      const errors: Record<string, string> = {};
      const sourceOf = new Map((requests ?? []).map((r) => [r.id, r.source]));
      let succeeded = 0;
      for (const id of ids) {
        const result = results.get(id) ?? '';
        if (result === done) succeeded += 1;
        else {
          errors[id] = (sourceOf.get(id) === 'google' ? GOOGLE_RESULT_LABEL_KEYS[result] : undefined)
            ?? RESULT_LABEL_KEYS[result] ?? RESULT_FAILED_KEY;
        }
      }
      setRowErrors(errors);
      // Ticks set while the decision ran stay.
      setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
      if (succeeded === ids.length) {
        showToast({ type: 'success', message: t('portalAccessRequests.toasts.bulkDone', { count: succeeded }) });
      } else {
        showToast({
          type: 'warning',
          message: t('portalAccessRequests.toasts.bulkPartial', { succeeded, total: ids.length }),
        });
      }
      takeOut(ids.filter((id) => results.get(id) === done));
      void load();
      if (decision === 'approve' && succeeded > 0) onChanged?.();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('portalAccessRequests.errors.bulk') });
      }
    } finally {
      setBusy(false);
    }
  };

  if (loadError && !requests) {
    return (
      <p data-testid="portal-access-requests-load-error" className="text-sm text-muted-foreground">
        {t('portalAccessRequests.errors.load')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </p>
    );
  }

  if (!requests || requests.length === 0) return null;

  const onPage = new Set(list.pageRows.map((r) => r.id));
  const selectedElsewhere = requests.filter((r) => selected.has(r.id) && !onPage.has(r.id)).length;
  const failedElsewhere = requests.filter((r) => rowErrors[r.id] && !onPage.has(r.id)).map((r) => r.email);
  // A list that the server cut stays in the server's order.
  const header = (key: 'person' | 'source' | 'requested', label: string) => (hasMore
    ? <th className="py-2 pr-4 font-medium">{label}</th>
    : <SortableTh {...list.column(key, label)} className="py-2 pr-4" />);
  const allSelected = requests.every((r) => selected.has(r.id));
  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const labels = {
    person: t('portalAccessRequests.columns.person'),
    source: t('portalAccessRequests.columns.source'),
    requested: t('portalAccessRequests.columns.requested'),
  };
  // The table and the phone cards draw the same parts; `ids` keeps their test ids and element ids apart.
  const selectAll = (
    <input
      type="checkbox"
      aria-label={t('portalAccessRequests.selectAll')}
      checked={allSelected}
      onChange={() => setSelected(allSelected ? new Set() : new Set(requests.map((r) => r.id)))}
    />
  );
  const tickBox = (r: PortalAccessRequestListItem) => (
    <input
      type="checkbox"
      aria-label={t('portalAccessRequests.selectOne', { email: r.email })}
      checked={selected.has(r.id)}
      onChange={() => toggle(r.id)}
    />
  );
  const person = (r: PortalAccessRequestListItem, ids: string) => (
    <>
      <div>{r.email}</div>
      {r.name && <div className="text-xs text-muted-foreground">{r.name}</div>}
      {r.accountExists && (
        <div className="text-xs text-amber-600">{t('portalAccessRequests.accountExists')}</div>
      )}
      {domainUnverified(r) && (
        <div className="mt-1">
          <span
            data-testid="access-request-domain-unverified"
            className="inline-flex rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
          >
            {t('portalAccessRequests.domainUnverified')}
          </span>
          <div id={`${ids}-domain-reason-${r.id}`} className="mt-1 text-xs text-muted-foreground">
            {t('portalAccessRequests.domainUnverifiedReason')}
          </div>
        </div>
      )}
      {rowErrors[r.id] && (
        <span
          role="status"
          data-testid={`${ids}-error-${r.id}`}
          className="mt-1 inline-flex rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive"
        >
          {t(/* i18n-dynamic */ rowErrors[r.id])}
        </span>
      )}
    </>
  );
  const decisions = (r: PortalAccessRequestListItem, ids: string) => (
    <>
      <button
        type="button"
        data-testid={`${ids}-approve-${r.id}`}
        disabled={busy || r.accountExists || domainUnverified(r)}
        title={domainUnverified(r) ? t('portalAccessRequests.domainUnverifiedReason') : undefined}
        aria-describedby={domainUnverified(r) ? `${ids}-domain-reason-${r.id}` : undefined}
        onClick={() => void decideOne(r, 'approve')}
        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
      >
        {t('portalAccessRequests.actions.approve')}
      </button>
      <button
        type="button"
        data-testid={`${ids}-deny-${r.id}`}
        disabled={busy}
        onClick={() => setDenyTarget({ kind: 'one', request: r })}
        className="rounded-md border px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-500/10 disabled:opacity-50"
      >
        {t('portalAccessRequests.actions.deny')}
      </button>
    </>
  );

  return (
    <section id="portal-access-requests" data-testid="portal-access-requests" className="space-y-3 rounded-md border bg-muted/20 p-4">
      <div>
        <h3 ref={headingRef} tabIndex={-1} className="text-base font-semibold">{t('portalAccessRequests.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('portalAccessRequests.description')}</p>
      </div>

      {loadError && (
        <p role="alert" data-testid="portal-access-requests-refresh-error" className="text-sm text-destructive">
          {t('portalAccessRequests.refreshFailed')}{' '}
          <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
            {t('common:actions.retry')}
          </button>
        </p>
      )}
      {hasMore && (
        <p data-testid="portal-access-requests-more" className="text-xs text-muted-foreground">
          {t('portalAccessRequests.more', { count: requests.length })}
        </p>
      )}

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="portal-access-requests-bulk-approve"
            disabled={busy}
            onClick={() => void decideSelected('approve')}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {t('portalAccessRequests.actions.approveSelected', { count: selected.size })}
          </button>
          <button
            type="button"
            data-testid="portal-access-requests-bulk-deny"
            disabled={busy}
            onClick={() => setDenyTarget({ kind: 'bulk' })}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            {t('portalAccessRequests.actions.denySelected', { count: selected.size })}
          </button>
          {selectedElsewhere > 0 && (
            <span data-testid="portal-access-requests-selected-elsewhere" className="text-xs text-muted-foreground">
              {t('portalAccessRequests.selectedElsewhere', { count: selectedElsewhere })}
            </span>
          )}
        </div>
      )}

      {failedElsewhere.length > 0 && (
        <p role="status" data-testid="portal-access-requests-failed-elsewhere" className="break-words text-sm text-destructive">
          {t('portalAccessRequests.failedElsewhere', { people: failedElsewhere.join(', ') })}
        </p>
      )}

      <ResponsiveTable
        variant="flat"
        table={(
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                {mayDecide && <th className="w-8 py-2">{selectAll}</th>}
                {header('person', labels.person)}
                {header('source', labels.source)}
                {header('requested', labels.requested)}
                {mayDecide && <th className="sticky right-0 bg-card py-2 font-medium"><span className="sr-only">{t('common:labels.actions')}</span></th>}
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((r) => (
                <tr key={r.id} data-testid={`portal-access-request-row-${r.id}`} className="border-b last:border-0 align-top">
                  {mayDecide && <td className="py-2">{tickBox(r)}</td>}
                  <td className="py-2 pr-4">{person(r, TABLE)}</td>
                  <td className="py-2 pr-4" data-testid={`portal-access-request-source-${r.id}`}>{sourceLabel(r)}</td>
                  <td className="whitespace-nowrap py-2 pr-4">{formatDate(r.lastRequestedAt)}</td>
                  {mayDecide && <td className="sticky right-0 bg-card py-2 pl-2">
                    <div className="flex items-start justify-end gap-2">{decisions(r, TABLE)}</div>
                  </td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        cards={(
          <>
            {!hasMore && (
              <ListSortSelect
                {...list.sortSelect}
                options={(['person', 'source', 'requested'] as const).map((key) => ({ key, label: labels[key] }))}
              />
            )}
            {mayDecide && (
              <label className="flex min-h-11 items-center gap-3 px-4 text-sm">
                {selectAll}
                <span aria-hidden="true">{t('portalAccessRequests.selectAll')}</span>
              </label>
            )}
            <ul role="list" className="space-y-2">
              {list.pageRows.map((r) => (
                <li key={r.id} data-testid={`${CARD}-${r.id}`}>
                  <DataCard>
                    <div className="flex items-start gap-3">
                      {/* A finger needs 40 px: the area goes past the box, over the padding of the card. */}
                      {mayDecide && <label className="relative mt-0.5 shrink-0 before:absolute before:-inset-3 before:content-['']">{tickBox(r)}</label>}
                      <div className="min-w-0 flex-1 break-words">{person(r, CARD)}</div>
                    </div>
                    <div className="mt-2 space-y-1">
                      <CardField label={labels.source}>{sourceLabel(r)}</CardField>
                      <CardField label={labels.requested}>{formatDate(r.lastRequestedAt)}</CardField>
                    </div>
                    {mayDecide && <CardActions className="flex flex-wrap justify-end gap-2">{decisions(r, CARD)}</CardActions>}
                  </DataCard>
                </li>
              ))}
            </ul>
          </>
        )}
      />
      {list.pager && <ListPager {...list.pager} />}

      <ConfirmDialog
        open={denyTarget !== null}
        onClose={() => setDenyTarget(null)}
        onConfirm={() => {
          const target = denyTarget;
          if (!target) return;
          setDenyTarget(null);
          if (target.kind === 'one') void decideOne(target.request, 'deny');
          else void decideSelected('deny');
        }}
        title={t('portalAccessRequests.denyDialog.title')}
        message={denyTarget?.kind === 'one'
          ? t('portalAccessRequests.denyDialog.message', { email: denyTarget.request.email })
          : denyTarget?.kind === 'bulk'
            ? t('portalAccessRequests.denyDialog.bulkMessage', { count: selected.size })
            : ''}
        confirmLabel={t('portalAccessRequests.actions.deny')}
        variant="destructive"
        isLoading={busy}
        confirmTestId="portal-access-request-deny-confirm"
      />
    </section>
  );
}

export default PortalAccessRequestsList;

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { MailWarning } from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import { usePageHistory } from '@/lib/usePageHistory';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { showToast } from '../shared/Toast';
import { EmptyState, loadErrorFromStatus, readBody } from '../shared/states';
import { readOffsetPage } from './offsetPage';
import { PlatformAdminOnly } from './PlatformAdminOnly';
import { codeOf, endsAdminPage, needsSecondFactor, secondFactorText, signInAgain } from './secondFactorNeeded';
import { domainStateLabel } from './serverCodeLabels';
import { DialogError } from './useDialogAction';
// Initializes the shared i18next singleton before the island renders translated text.
import '../../lib/i18n';

/**
 * Platform-admin view of every partner sending domain (spec §9.3), with the
 * 7-day deliverability the admin list gained in W06 and the three kill-switch
 * actions. The server pages, searches and orders. Unlisted, like /admin/trust-queue: it is reached by URL.
 *
 * Every mutation goes through runAction so a failure is always surfaced; the
 * unauthorized state is explicit rather than an empty table, because "no rows"
 * and "you are not a platform admin" must not look the same.
 */

type SendingDomainMetrics = {
  windowDays: number;
  messages: number;
  delivered: number;
  bounced: number;
  complained: number;
  failed: number;
  suppressed: number;
  bounceRate: number;
};

type AdminSendingDomain = {
  id: string;
  partnerId: string;
  partnerName: string;
  domain: string;
  provider: string;
  status: string;
  statusReason: string | null;
  providerManaged: boolean;
  verifiedAt: string | null;
  createdAt: string;
  lastSendError: string | null;
  lastSendErrorAt: string | null;
  metrics: SendingDomainMetrics;
};

type AdminAction = 'suspend' | 'unsuspend' | 'force-release';

type T = TFunction<'admin'>;

/** What an action did to a domain, which the rows read before it do not say. `now: null`: it is released. */
type Change = { at: number; now: Pick<AdminSendingDomain, 'status' | 'statusReason'> | null };

const SORTS = ['partner', 'domain', 'status'];
const DEFAULT_COLUMNS = ['partner', 'domain', 'status', 'messages', 'bounceRate', 'complaints'];
const TEST_ID = 'sending-domains-admin';
const getRowId = (row: AdminSendingDomain) => row.id;

const errorTextOf = (t: T, action: AdminAction, domain: string) => ({
  suspend: t('admin.sendingDomainsAdmin.errors.suspend', { domain }),
  unsuspend: t('admin.sendingDomainsAdmin.errors.unsuspend', { domain }),
  'force-release': t('admin.sendingDomainsAdmin.errors.forceRelease', { domain }),
}[action]);

interface DomainsQuery { limit: number; offset: number; search: string; sort: ListQueryState['sort'] }

const toServerQuery = ({ page, pageSize, search, sort }: ListQueryState): DomainsQuery =>
  ({ limit: pageSize, offset: (page - 1) * pageSize, search: search.trim(), sort });

interface DomainsPage { rows: AdminSendingDomain[]; total: number; older: boolean }

/** The most domains that a server without pages gives at once. */
const OLDER_SERVER_LIMIT = 200;

const readDomains = async (t: T, query: URLSearchParams, signal: AbortSignal) => {
  const response = await fetchWithAuth(`/admin/sending-domains?${query.toString()}`, { signal });
  if (response.status === 403) {
    const refusal: unknown = await response.json().catch(() => null);
    // Not "no access", which ends the page: Retry works once the person signed in again, in another tab too.
    throw needsSecondFactor(response.status, codeOf(refusal))
      ? { kind: 'error', message: secondFactorText(t, codeOf(refusal)), retryable: true }
      : loadErrorFromStatus(response.status, refusal);
  }
  const body = await readBody<{ data?: AdminSendingDomain[]; total?: number } | null>(response);
  // An answer without a list does not say that there is no domain.
  if (!Array.isArray(body?.data)) throw new Error('The sending domains came without a list');
  return { rows: body.data, total: body.total };
};

/** One page as the server cuts it. One that is a version older has no pages and no total: this page cuts what it gives. */
async function loadDomains(t: T, { limit, offset, search, sort }: DomainsQuery, signal: AbortSignal): Promise<DomainsPage> {
  let older = false;
  const page = await readOffsetPage<AdminSendingDomain>(async (from) => {
    const query = new URLSearchParams({ limit: String(limit), offset: String(from) });
    if (search) query.set('search', search);
    if (sort) {
      query.set('sort', sort.key);
      query.set('order', sort.dir);
    }
    const { rows, total } = await readDomains(t, query, signal);
    if (total !== undefined) return { rows, total };
    older = true;
    // As many as were asked for: there can be more.
    const all = rows.length < limit || limit >= OLDER_SERVER_LIMIT
      ? rows
      : (await readDomains(t, new URLSearchParams({ limit: String(OLDER_SERVER_LIMIT) }), signal)).rows;
    return { rows: all.slice(from, from + limit), total: all.length };
  }, { limit, offset, signal });
  return { rows: page.rows, total: page.total ?? 0, older };
}

function columnsOf(t: T, older: boolean): ListColumn<AdminSendingDomain>[] {
  const sortable = (key: string) => (older ? { sortDisabledReason: t('admin.sendingDomainsAdmin.olderServer.noSort') } : { sortKey: key });
  // The server adds them to the page it read: they are the numbers of the partner, not of the domain.
  const sortDisabledReason = t('admin.sendingDomainsAdmin.sortNotHere');
  return [
    { id: 'partner', label: t('admin.sendingDomainsAdmin.columns.partner'), ...sortable('partner'), cell: (row) => <span className="break-words">{row.partnerName}</span> },
    {
      id: 'domain', label: t('admin.sendingDomainsAdmin.columns.domain'), ...sortable('domain'), locked: true, card: 'title',
      cell: (row) => <span className="block min-w-48 break-words font-medium">{row.domain}</span>,
    },
    {
      id: 'status', label: t('admin.sendingDomainsAdmin.columns.status'), ...sortable('status'),
      cell: (row) => (
        <span tabIndex={-1} className="break-words" data-testid={`${TEST_ID}-status-${row.id}`}>
          {domainStateLabel(t, row.status, row.statusReason)}
        </span>
      ),
    },
    {
      id: 'messages', label: t('admin.sendingDomainsAdmin.columns.messages'), sortDisabledReason, align: 'right',
      cell: (row) => <span data-testid={`${TEST_ID}-messages-${row.id}`}>{formatNumber(row.metrics.messages)}</span>,
    },
    {
      id: 'bounceRate', label: t('admin.sendingDomainsAdmin.columns.bounceRate'), sortDisabledReason, align: 'right',
      cell: (row) => (
        <span data-testid={`${TEST_ID}-bounce-rate-${row.id}`}>
          {formatNumber(row.metrics.bounceRate, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
      ),
    },
    {
      id: 'complaints', label: t('admin.sendingDomainsAdmin.columns.complaints'), sortDisabledReason, align: 'right',
      cell: (row) => <span data-testid={`${TEST_ID}-complaints-${row.id}`}>{formatNumber(row.metrics.complained)}</span>,
    },
  ];
}

/** In place of the search box. A search in the address is taken out of it: the rows are not those it asks for. */
function OlderServerNote({ search, onDropSearch }: { search: string; onDropSearch: () => void }) {
  const { t } = useTranslation('admin');
  const drop = useRef(onDropSearch);
  drop.current = onDropSearch;
  useEffect(() => {
    if (search !== '') drop.current();
  }, [search]);
  return (
    <p className="min-w-0 max-w-prose text-sm text-warning-ink" data-testid={`${TEST_ID}-older-server`}>
      {t('admin.sendingDomainsAdmin.olderServer.note', { limit: formatNumber(OLDER_SERVER_LIMIT) })}
    </p>
  );
}

/** The status stands in the table and in the card of a phone; only the one that is drawn takes the focus. */
function focusStatus(id: string) {
  for (const status of document.querySelectorAll<HTMLElement>(`[data-testid="${TEST_ID}-status-${id}"]`)) {
    status.focus();
    if (document.activeElement === status) return;
  }
}

export default function SendingDomainsAdmin() {
  const { t } = useTranslation('admin');
  usePageHistory();
  const root = useRef<HTMLDivElement>(null);
  /** Why the page ended; null while it goes on. */
  const [ended, setEnded] = useState<'signedOut' | 'forbidden' | null>(null);
  const [actingOn, setActingOn] = useState<ReadonlySet<string>>(new Set());
  const [refreshToken, setRefreshToken] = useState(0);
  const [changes, setChanges] = useState<ReadonlyMap<string, Change>>(new Map());
  /** The last answer came from a server that has no pages, no search and no order. */
  const [older, setOlder] = useState(false);
  const clock = useRef(0);
  const rowsRead = useRef(new Map<string, AdminSendingDomain>());
  /** The action that waits for its confirmation; Unsuspend asks nothing. */
  const [confirming, setConfirming] = useState<{ row: AdminSendingDomain; action: 'suspend' | 'force-release' } | null>(null);

  /** Why the action of the open dialog was refused. Only while it stands on the page; else a toast says it. */
  const [refusal, setRefusal] = useState<{ message: string; code?: string } | null>(null);
  const dialogStands = useRef(false);
  const refusalStands = useRef<string | null>(null);
  useEffect(() => {
    dialogStands.current = confirming !== null && ended === null;
    refusalStands.current = dialogStands.current ? refusal?.message ?? null : null;
    return () => { dialogStands.current = false; };
  }, [confirming, ended, refusal]);
  const endPage = useCallback((why: 'signedOut' | 'forbidden') => {
    // The dialog goes with the page, and nobody may have read it yet.
    if (refusalStands.current) showToast({ type: 'error', message: refusalStands.current });
    setEnded(why);
  }, []);

  /** The button that opened the dialog is gone after the action: where the focus goes instead. */
  const focusNext = useRef<{ status: string } | 'title' | null>(null);
  useEffect(() => {
    const next = focusNext.current;
    if (confirming || !next) return;
    focusNext.current = null;
    if (next === 'title') {
      const title = root.current?.querySelector('h1');
      if (!title) return;
      title.tabIndex = -1;
      title.focus();
    } else focusStatus(next.status);
  }, [confirming]);
  const ask = (row: AdminSendingDomain, action: 'suspend' | 'force-release') => {
    focusNext.current = null;
    setRefusal(null);
    setConfirming({ row, action });
  };

  const load = useCallback(async (query: DomainsQuery, signal: AbortSignal) => {
    const startedAt = ++clock.current;
    try {
      const page = await loadDomains(t, query, signal);
      for (const row of page.rows) rowsRead.current.set(row.id, row);
      // These rows know every change that was made before they were asked for.
      if (!signal.aborted) {
        setChanges((known) => new Map([...known].filter(([, change]) => change.at > startedAt)));
        setOlder(page.older);
      }
      return page;
    } catch (error) {
      // Null: signed out. The list draws nothing for it.
      if (error === null && !signal.aborted) endPage('signedOut');
      else if ((error as { kind?: unknown } | null)?.kind === 'forbidden' && !signal.aborted) endPage('forbidden');
      throw error;
    }
  }, [t, endPage]);

  const act = async (row: AdminSendingDomain, action: AdminAction) => {
    const successMessage = {
      suspend: t('admin.sendingDomainsAdmin.suspended', { domain: row.domain }),
      unsuspend: t('admin.sendingDomainsAdmin.unsuspended', { domain: row.domain }),
      'force-release': t('admin.sendingDomainsAdmin.forceReleased', { domain: row.domain }),
    }[action];
    const errorFallback = errorTextOf(t, action, row.domain);

    /** The dialog stays, with the reason, so that the action can be sent again from it. */
    const inDialog = (status: number, code: unknown) => action !== 'unsuspend' && dialogStands.current && !endsAdminPage(status, code);
    /** Unsuspend has no dialog: its toast gets the button to sign in again. */
    const inOwnToast = (status: number, code: unknown) => action === 'unsuspend' && root.current !== null && needsSecondFactor(status, code);
    let asksOn = false;
    if (action !== 'unsuspend') setRefusal(null);
    setActingOn((ids) => new Set(ids).add(row.id));
    try {
      const result = await runAction<{ status?: string; statusReason?: string | null }>({
        request: () => fetchWithAuth(`/admin/sending-domains/${encodeURIComponent(row.id)}/${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }),
        errorFallback,
        successMessage,
        friendly: (code) => (code === 'not_found' ? t('admin.sendingDomainsAdmin.errors.notFound') : secondFactorText(t, code)),
        suppressErrorToast: (status, code) => inDialog(status, code) || inOwnToast(status, code),
      });

      // Not Unsuspend, which asks nothing: one more Enter would lift the suspension.
      if (action === 'suspend') focusNext.current = { status: row.id };
      if (action === 'force-release') focusNext.current = 'title';
      const released = action === 'force-release';
      if (released || result?.status) {
        const now = released ? null : { status: result.status!, statusReason: result.statusReason ?? null };
        setChanges((known) => new Map(known).set(row.id, { at: ++clock.current, now }));
      }
      // Until this answers the row shows what the action did. Its place in the order, and who is on this page, are the server's to say.
      setRefreshToken((n) => n + 1);
    } catch (error) {
      const { status, code, message } = error instanceof ActionError ? error : { status: 0, code: undefined, message: errorFallback };
      if (endsAdminPage(status, code)) endPage(status === 401 ? 'signedOut' : 'forbidden');
      else {
        if (inDialog(status, code)) {
          asksOn = true;
          // The server may have done it before it broke off, or before its answer was lost.
          setRefusal({ message: mayHaveHappened(error) ? t('admin.sendingDomainsAdmin.errors.unclear', { domain: row.domain }) : message, code });
        } else if (inOwnToast(status, code)) {
          // A warning, on which the button can be read. An error toast is red, as is the text of its button on it.
          const go = signInAgain();
          showToast(go ? { type: 'warning', message, duration: 10_000, action: { label: t('admin.signInAgain'), onClick: go } } : { type: 'error', message });
        } else handleActionError(error, errorFallback);
        // Refused or without an answer: the row may not be as it is shown. A missing factor says nothing about it.
        if (!needsSecondFactor(status, code)) setRefreshToken((n) => n + 1);
      }
    } finally {
      setActingOn((ids) => new Set([...ids].filter((id) => id !== row.id)));
      if (!asksOn) setConfirming((current) => (current?.row.id === row.id && current.action === action ? null : current));
    }
  };

  const columns = useMemo(() => columnsOf(t, older), [t, older]);
  const sortAllowed = useCallback((key: string) => !older && SORTS.includes(key), [older]);
  const arrangeRows = useCallback((rows: AdminSendingDomain[]) => rows
    .filter((row) => changes.get(row.id)?.now !== null)
    .map((row) => ({ row: { ...row, ...changes.get(row.id)?.now } })), [changes]);

  const offer = (
    action: Pick<ObjectAction<AdminSendingDomain, DomainsQuery>, 'id' | 'label' | 'primary' | 'confirm' | 'visibleFor'>,
    run: (row: AdminSendingDomain) => void,
  ): ObjectAction<AdminSendingDomain, DomainsQuery> => ({
    ...action,
    surfaces: ['row'],
    appliesTo: (row) => (actingOn.has(row.id) ? { reason: t('admin.sendingDomainsAdmin.running') } : true),
    run: async (targets) => {
      const row = targets.mode === 'ids' ? rowsRead.current.get(targets.ids[0]!) : undefined;
      if (row) run(row);
    },
  });
  const actions = [
    offer({
      id: 'suspend', label: t('admin.sendingDomainsAdmin.suspendConfirm.confirm'), primary: true, visibleFor: (row) => row.status !== 'suspended',
    }, (row) => ask(row, 'suspend')),
    // In the menu: it asks nothing, so it does not take the place of the button that was just pressed.
    offer({
      id: 'unsuspend', label: t('admin.sendingDomainsAdmin.unsuspend'), visibleFor: (row) => row.status === 'suspended',
    }, (row) => { void act(row, 'unsuspend'); }),
    offer({
      id: 'force-release', label: t('admin.sendingDomainsAdmin.releaseConfirm.confirm'), confirm: 'destructive',
    }, (row) => ask(row, 'force-release')),
  ];

  const heading = { icon: <MailWarning className="h-5 w-5" />, title: t('admin.sendingDomainsAdmin.title') };
  if (ended) {
    return <PlatformAdminOnly {...heading} signedOut={ended === 'signedOut'} testId="sending-domains-admin-requires-platform-admin" />;
  }

  return (
    <div ref={root} className="space-y-6" data-testid="sending-domains-admin-page">
      <PageHeader {...heading} headingTestId="sending-domains-admin-title" />

      <ObjectList<AdminSendingDomain, DomainsQuery>
        listId="admin-sending-domains"
        label={t('admin.sendingDomainsAdmin.title')}
        object={t('admin.sendingDomainsAdmin.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load }}
        sortAllowed={sortAllowed}
        getRowId={getRowId}
        getRowLabel={(row) => row.domain}
        rowSelection={false}
        actions={actions}
        arrangeRows={arrangeRows}
        refreshToken={refreshToken}
        toolbar={(api) => (older ? <OlderServerNote search={api.search} onDropSearch={() => api.setSearch('')} /> : (
          <SearchBox
            framed
            className="sm:w-96"
            value={api.search}
            onChange={api.setSearch}
            scope={t('admin.sendingDomainsAdmin.search')}
            maxLength={255}
            testId="sending-domains-admin-search"
          />
        ))}
        states={{ empty: <EmptyState title={t('admin.sendingDomainsAdmin.empty')} testId="sending-domains-admin-empty" /> }}
        testId={TEST_ID}
      />

      {confirming && (
        <ConfirmDialog
          open
          // The outcome of a request that runs is shown here, so Escape and the backdrop wait for it.
          onClose={() => { if (!actingOn.has(confirming.row.id)) setConfirming(null); }}
          onConfirm={() => { void act(confirming.row, confirming.action); }}
          title={confirming.action === 'suspend'
            ? t('admin.sendingDomainsAdmin.suspendConfirm.title', { domain: confirming.row.domain })
            : t('admin.sendingDomainsAdmin.releaseConfirm.title', { domain: confirming.row.domain })}
          message={confirming.action === 'suspend'
            ? t('admin.sendingDomainsAdmin.suspendConfirm.message', { domain: confirming.row.domain, partner: confirming.row.partnerName })
            : t('admin.sendingDomainsAdmin.releaseConfirm.message', { domain: confirming.row.domain, partner: confirming.row.partnerName })}
          confirmLabel={confirming.action === 'suspend'
            ? t('admin.sendingDomainsAdmin.suspendConfirm.confirm')
            : t('admin.sendingDomainsAdmin.releaseConfirm.confirm')}
          variant={confirming.action === 'suspend' ? 'warning' : 'destructive'}
          isLoading={actingOn.has(confirming.row.id)}
          confirmTestId="sending-domains-admin-confirm"
          scrollBody
          startOnCancel
        >
          {refusal && <DialogError message={refusal.message} code={refusal.code} />}
        </ConfirmDialog>
      )}
    </div>
  );
}

// The inbox of document access requests: read page by page, so the order, the filter and the search are the
// server's. The names and mail addresses are of people outside: the search is kept out of the page's address,
// and no title attribute repeats a row.
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition, TrustAccessRequestStatus } from '@breeze/shared';
import { oneValuePerField, valueOfField } from '@/components/patches/oneValueFilter';
import type { OrgFetch } from '@/components/organizations/record/orgRecordFetch';
import { CHIP_TONE } from '@/components/shared/chipTones';
import { FilterBar } from '@/components/shared/filter';
import { useListFilterHash, type ListFilterHashState } from '@/components/shared/filter/useListFilterHash';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction, type Page } from '@/components/shared/list';
import { lastPage } from '@/components/shared/list/ListPager';
import { EmptyState, MissingValue } from '@/components/shared/states';
import { MailAddress } from '@/components/shared/MailAddress';
import { loadErrorFromThrown } from '@/components/shared/states/loadError';
import { formatDate } from '@/lib/dateTimeFormat';
import {
  pageTrustAccessRequests, type TrustAccessRequestItem, type TrustAccessRequestPageQuery, type TrustAccessRequestSort,
} from '@/lib/api/trustPageAccess';

export type TrustAccessVerb = 'approve' | 'deny' | 'resend' | 'revoke';

const STATUSES: TrustAccessRequestStatus[] = ['pending_approval', 'pending_verification', 'approved', 'denied', 'revoked'];
const STATUS_TONE: Record<TrustAccessRequestStatus, string> = {
  pending_approval: CHIP_TONE.warning,
  pending_verification: CHIP_TONE.neutral,
  approved: CHIP_TONE.success,
  denied: CHIP_TONE.neutral,
  revoked: CHIP_TONE.neutral,
};
const DEFAULT_COLUMNS = ['status', 'requester', 'company', 'purpose', 'requested', 'expires'];
/** The most characters the server searches by. */
const SEARCH_MAX_LENGTH = 200;
/** A purpose longer than this can be more than the three lines a row shows of it. */
const SHORT_PURPOSE = 120;

const getRowId = (request: TrustAccessRequestItem) => request.id;

export const canDeny = (r: TrustAccessRequestItem) => r.status === 'pending_approval' || r.status === 'pending_verification';

/** Which actions the server takes for a request in this state. */
const OFFERED: Record<TrustAccessVerb, (r: TrustAccessRequestItem) => boolean> = {
  approve: (r) => r.status === 'pending_approval',
  deny: canDeny,
  resend: (r) => r.status === 'approved' && !r.expired,
  revoke: (r) => r.status === 'approved' && !r.expired,
};
const VERBS = Object.keys(OFFERED) as TrustAccessVerb[];

function Purpose({ request, t }: { request: TrustAccessRequestItem; t: TFunction }) {
  const [open, setOpen] = useState(false);
  const long = request.purpose.length > SHORT_PURPOSE;
  return (
    <div className="max-w-xs">
      <p className={`whitespace-pre-line break-words ${long && !open ? 'line-clamp-3' : ''}`}>{request.purpose}</p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={(event) => { event.stopPropagation(); setOpen(!open); }}
          className="mt-1 text-xs font-medium text-primary hover:underline"
          data-testid={`trust-access-purpose-${request.id}`}
        >
          {open ? t('orgRecord.trust.access.purposeLess') : t('orgRecord.trust.access.purposeMore')}
        </button>
      )}
    </div>
  );
}

function requestColumns(t: TFunction): ListColumn<TrustAccessRequestItem>[] {
  return [
    {
      id: 'status', label: t('orgRecord.trust.access.columns.status'), sortKey: 'status',
      cell: (r) => (
        <div className="space-y-1">
          <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_TONE[r.status]}`}>
            {t(/* i18n-dynamic */ `orgRecord.trust.access.status.${r.status}`)}
          </span>
          {r.expired && <div className="text-xs text-warning-ink" data-testid={`trust-access-expired-${r.id}`}>{t('orgRecord.trust.access.expired')}</div>}
          {r.status === 'approved' && <div className="text-xs text-muted-foreground">{t('orgRecord.trust.access.downloads', { count: r.downloadCount })}</div>}
        </div>
      ),
    },
    {
      id: 'requester', label: t('orgRecord.trust.access.columns.requester'), sortKey: 'requester', locked: true, card: 'title',
      cell: (r) => (
        <div className="min-w-0">
          <div className="break-words font-medium">{r.requesterName}</div>
          <div className="break-words text-xs font-normal text-muted-foreground"><MailAddress email={r.requesterEmail} /></div>
          {r.ndaAccepted && <div className="text-xs font-normal text-muted-foreground">{t('orgRecord.trust.access.ndaAccepted')}</div>}
        </div>
      ),
    },
    {
      id: 'company', label: t('orgRecord.trust.access.columns.company'), sortKey: 'company',
      cell: (r) => <span className="break-words">{r.requesterCompany}</span>,
    },
    { id: 'purpose', label: t('orgRecord.trust.access.columns.purpose'), cell: (r) => <Purpose request={r} t={t} /> },
    {
      id: 'requested', label: t('orgRecord.trust.access.columns.requested'), sortKey: 'requested',
      cell: (r) => <span className="whitespace-nowrap">{formatDate(r.createdAt)}</span>,
    },
    {
      id: 'expires', label: t('orgRecord.trust.access.columns.expires'), sortKey: 'expires',
      cell: (r) => (r.expiresAt ? <span className="whitespace-nowrap">{formatDate(r.expiresAt)}</span> : <MissingValue reason="none" />),
    },
  ];
}

/** The filter takes one status. */
export function trustAccessFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'status', label: t('orgRecord.trust.access.columns.status'), category: 'access', categoryLabel: t('orgRecord.trust.access.requestsHeading'),
    type: 'enum', operators: ['equals'], enumValues: [...STATUSES],
    enumLabels: Object.fromEntries(STATUSES.map((s) => [s, t(/* i18n-dynamic */ `orgRecord.trust.access.status.${s}`)])),
  }];
}

export interface TrustAccessRequestListProps {
  orgId: string;
  orgFetch: OrgFetch;
  /** Holds `organizations:write`, which each action's route asks for. */
  canWrite: boolean;
  /** The request an action is being sent for. */
  acting: string | null;
  onAct(verb: TrustAccessVerb, request: TrustAccessRequestItem): void;
  /** The rows of each read. `covers` says whether all requests with a status are among them. */
  onRead(requests: TrustAccessRequestItem[], covers: (status: TrustAccessRequestStatus) => boolean): void;
  /** A new number reads the page on screen again. */
  refreshToken: number;
}

export default function TrustAccessRequestList({ orgId, orgFetch, canWrite, acting, onAct, onRead, refreshToken }: TrustAccessRequestListProps) {
  const { t } = useTranslation('organizations');
  const supports = useMemo(() => oneValuePerField({ status: STATUSES }, t('orgRecord.trust.access.oneStatus')), [t]);
  const fields = useMemo(() => trustAccessFilterFields(t), [t]);
  const quickFilters = useMemo(() => [{
    id: 'pending_approval', label: t('orgRecord.trust.access.status.pending_approval'),
    condition: { field: 'status', operator: 'equals' as const, value: 'pending_approval' },
  }], [t]);

  // The filter stands in the address; the search does not, because it is a name or a mail address.
  const inAddress = useListFilterHash({ hashPrefix: 'access', supports });
  const [search, setSearch] = useState('');
  const { clearFilters, replace } = inAddress;
  const filterState = useMemo<ListFilterHashState>(() => ({
    ...inAddress,
    search,
    setSearch,
    clearFilters: () => { setSearch(''); clearFilters(); },
    replace: (next) => { setSearch(next.search); replace({ filter: next.filter, search: '' }); },
  }), [inAddress, search, clearFilters, replace]);

  const toServerQuery = useCallback((state: ListQueryState): TrustAccessRequestPageQuery => ({
    status: (valueOfField(state.filter, 'status') as TrustAccessRequestStatus | null) ?? undefined,
    search: state.search.trim().slice(0, SEARCH_MAX_LENGTH) || undefined,
    sort: state.sort?.key as TrustAccessRequestSort | undefined,
    order: state.sort?.dir,
    limit: state.pageSize,
    offset: (state.page - 1) * state.pageSize,
  }), []);
  // The rows as they were read, for the action of a row: the list hands it an id.
  const byId = useRef(new Map<string, TrustAccessRequestItem>());
  const load = useCallback(async (query: TrustAccessRequestPageQuery, signal: AbortSignal): Promise<Page<TrustAccessRequestItem>> => {
    try {
      let { requests, total } = await pageTrustAccessRequests(orgFetch, orgId, query, signal);
      if (requests.length === 0 && total > 0 && query.offset > 0) {
        // The list became shorter than the page asked for: its last page, which the pager moves to.
        signal.throwIfAborted();
        const offset = (lastPage(total, query.limit) - 1) * query.limit;
        ({ requests, total } = await pageTrustAccessRequests(orgFetch, orgId, { ...query, offset }, signal));
      }
      if (!signal.aborted) {
        byId.current = new Map(requests.map((r) => [r.id, r]));
        const whole = !query.search && requests.length === total;
        onRead(requests, (status) => whole && (!query.status || query.status === status));
      }
      return { rows: requests, total };
    } catch (err) {
      throw loadErrorFromThrown(err);
    }
  }, [orgFetch, orgId, onRead]);

  const columns = useMemo(() => requestColumns(t), [t]);
  const actions = canWrite ? VERBS.map((verb): ObjectAction<TrustAccessRequestItem, TrustAccessRequestPageQuery> => ({
    id: verb,
    label: t(/* i18n-dynamic */ `orgRecord.trust.access.${verb}`),
    accessibleName: (r) => `${t(/* i18n-dynamic */ `orgRecord.trust.access.${verb}`)}: ${r.requesterName}`,
    appliesTo: (r) => (acting === r.id ? { reason: t('common:states.processing') } : true),
    visibleFor: OFFERED[verb],
    confirm: verb === 'deny' || verb === 'revoke' ? 'destructive' : 'none',
    primary: verb === 'approve',
    surfaces: ['row'],
    run: async (targets) => {
      const request = targets.mode === 'ids' ? byId.current.get(targets.ids[0]!) : undefined;
      if (request) onAct(verb, request);
    },
  })) : [];

  return (
    <ObjectList<TrustAccessRequestItem, TrustAccessRequestPageQuery>
      listId="trust.access-requests"
      hashPrefix="access"
      label={t('orgRecord.trust.access.title')}
      object={t('orgRecord.trust.access.object')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={{ kind: 'server', toServerQuery, load, supports }}
      sourceKey={orgId}
      filterState={filterState}
      refreshToken={refreshToken}
      getRowId={getRowId}
      getRowLabel={(r) => r.requesterName}
      // A person's name belongs in no tooltip.
      noMenuTitle
      rowSelection={false}
      actions={actions}
      toolbar={(list) => (
        <FilterBar
          state={list}
          fields={fields}
          quickFilters={quickFilters}
          supports={supports}
          advanced={false}
          search={{ scope: t('orgRecord.trust.access.search'), wait: false, maxLength: SEARCH_MAX_LENGTH }}
          testId="trust-access-filter"
        />
      )}
      states={{ empty: <EmptyState title={t('orgRecord.trust.access.empty')} testId="trust-access-empty" /> }}
      testId="trust-access"
    />
  );
}

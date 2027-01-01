import { useCallback, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { RefreshCw, UserX } from 'lucide-react';
import { usePageHistory } from '@/lib/usePageHistory';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatAbsolute, formatRelative } from '../account/relativeTime';
import { OrgNameLink } from '../aiAgents/OrgNameLink';
import { CHIP_TONE } from '../shared/chipTones';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import { ObjectList, type ListColumn, type ListQueryState, type Page } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { EmptyState, MissingValue, readBody } from '../shared/states';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const STATUSES = ['pending', 'processing', 'cancelled', 'completed'] as const;
type RequestStatus = (typeof STATUSES)[number];

interface AdminDeletionRequest {
  requestId: string;
  status: RequestStatus;
  requestedAt: string;
  processBy: string;
  processedAt: string | null;
  processedBy: string | null;
  reason: string | null;
  adminNote: string | null;
  orgId: string | null;
  user: {
    id: string;
    email: string;
    name: string;
    joinedAt: string | null;
  } | null;
}

type T = TFunction<'admin'>;

const STATUS_TONE: Record<RequestStatus, string> = {
  pending: CHIP_TONE.warning,
  processing: CHIP_TONE.info,
  completed: CHIP_TONE.success,
  cancelled: CHIP_TONE.neutral,
};
const DEFAULT_COLUMNS = ['user', 'organization', 'requested', 'processBy', 'reason', 'status'];

/** The state the list shows: one at a time, the pending ones until another is chosen. */
const statusOf = (cls: string | null | undefined): RequestStatus => STATUSES.find((status) => status === cls) ?? 'pending';
const statusLabels = (t: T): Record<RequestStatus, string> => ({
  pending: t('admin.accountDeletionRequestsList.status.pending'),
  processing: t('admin.accountDeletionRequestsList.status.processing'),
  cancelled: t('admin.accountDeletionRequestsList.status.cancelled'),
  completed: t('admin.accountDeletionRequestsList.status.completed'),
});
const requestHref = (request: AdminDeletionRequest) => `/admin/account-deletion-requests/${encodeURIComponent(request.requestId)}`;
const getRowId = (request: AdminDeletionRequest) => request.requestId;

const urlOf = (status: string, limit: number, offset: number) =>
  `/admin/account-deletion-requests?status=${status}&limit=${limit}&offset=${offset}`;
const toServerQuery = ({ cls, page, pageSize }: ListQueryState): string => urlOf(statusOf(cls), pageSize, (page - 1) * pageSize);

async function readRequests(url: string, signal: AbortSignal): Promise<Page<AdminDeletionRequest> & { total: number }> {
  const body = await readBody<{ requests?: AdminDeletionRequest[]; total?: number }>(await fetchWithAuth(url, { signal }));
  const rows = body.requests ?? [];
  return { rows, total: body.total ?? rows.length };
}

/** One page of requests. The last one of this page is gone: then the last page that has one, which the pager moves to. */
async function loadRequests(url: string, signal: AbortSignal): Promise<Page<AdminDeletionRequest>> {
  const answer = await readRequests(url, signal);
  if (answer.rows.length > 0 || answer.total === 0 || signal.aborted) return answer;
  const asked = new URLSearchParams(url.slice(url.indexOf('?')));
  const limit = Number(asked.get('limit'));
  return readRequests(urlOf(asked.get('status') ?? 'pending', limit, Math.floor((answer.total - 1) / limit) * limit), signal);
}

function columnsOf(t: T, severalOrgs: boolean): ListColumn<AdminDeletionRequest>[] {
  const labels = statusLabels(t);
  const sortDisabledReason = t('admin.accountDeletionRequestsList.sortNotHere');
  const time = (value: string) => (
    <span className="text-muted-foreground" title={formatAbsolute(value)}>{formatRelative(value)}</span>
  );
  const columns: ListColumn<AdminDeletionRequest>[] = [
    {
      id: 'user', label: t('admin.accountDeletionRequestsList.table.user'), locked: true, card: 'title',
      cell: (request) => (
        <span className="block min-w-0">
          {request.user?.name
            ? <a href={requestHref(request)} className={cn(ENTITY_LINK_CLASS, 'break-words font-medium')}>{request.user.name}</a>
            : <MissingValue reason="unknown" />}
          {request.user?.email && <span className="mt-0.5 block break-all text-xs font-normal text-muted-foreground">{request.user.email}</span>}
        </span>
      ),
    },
    {
      id: 'organization', label: t('admin.accountDeletionRequestsList.table.organization'), available: () => severalOrgs,
      cell: (request) => (request.orgId ? <OrgNameLink orgId={request.orgId} /> : <MissingValue reason="notApplicable" />),
    },
    { id: 'requested', label: t('admin.accountDeletionRequestsList.table.requested'), cell: (request) => time(request.requestedAt) },
    { id: 'processBy', label: t('admin.accountDeletionRequestsList.table.processBy'), cell: (request) => time(request.processBy) },
    {
      id: 'reason', label: t('admin.accountDeletionRequestsList.table.reason'),
      cell: (request) => (
        <span className="line-clamp-2 max-w-xs break-words text-muted-foreground">
          {request.reason || <span className="italic">{t('admin.accountDeletionRequestsList.noReasonGiven')}</span>}
        </span>
      ),
    },
    {
      id: 'status', label: t('admin.accountDeletionRequestsList.table.status'),
      cell: ({ status }) => (
        <span className={cn('inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', STATUS_TONE[status] ?? CHIP_TONE.neutral)}>
          {labels[status] ?? status}
        </span>
      ),
    },
  ];
  // The server sends one page, newest first, and takes no other order.
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}

export default function AccountDeletionRequestsList() {
  const { t } = useTranslation('admin');
  usePageHistory();
  // The endpoint answers over every organization the person has, whichever one is selected.
  const severalOrgs = useOrgStore((state) => state.organizations.length > 1);
  const [refreshToken, setRefreshToken] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [reading, setReading] = useState(true);
  // The state the answer on screen is of, for the words of an empty list.
  const [shownStatus, setShownStatus] = useState<RequestStatus>('pending');
  const newestRead = useRef<AbortSignal | null>(null);
  const failed = useRef(false);

  const load = useCallback(async (url: string, signal: AbortSignal) => {
    newestRead.current = signal;
    setReading(true);
    let ok = false;
    try {
      const page = await loadRequests(url, signal);
      ok = true;
      if (!signal.aborted) setShownStatus(statusOf(new URLSearchParams(url.slice(url.indexOf('?'))).get('status')));
      return page;
    } finally {
      if (newestRead.current === signal) {
        failed.current = !ok;
        setReading(false);
      }
    }
  }, []);

  // The list reads in place; after a read that failed only a new start does it.
  const refresh = () => (failed.current ? setAttempt((n) => n + 1) : setRefreshToken((n) => n + 1));

  const columns = useMemo(() => columnsOf(t, severalOrgs), [t, severalOrgs]);
  const labels = statusLabels(t);
  const none = (status: RequestStatus) => (
    <EmptyState
      icon={<UserX className="h-7 w-7" />}
      title={t('admin.accountDeletionRequestsList.empty.title', { status: labels[status] })}
      description={t('admin.accountDeletionRequestsList.empty.description')}
      testId="deletion-requests-empty"
    />
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('admin.accountDeletionRequestsList.title')}
        description={t('admin.accountDeletionRequestsList.description')}
        actions={(
          <button
            type="button"
            onClick={refresh}
            disabled={reading}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            <RefreshCw className={cn('h-4 w-4', reading && 'animate-spin')} aria-hidden="true" />
            {t('admin.accountDeletionRequestsList.refresh')}
          </button>
        )}
      />
      <ObjectList<AdminDeletionRequest, string>
        key={attempt}
        listId="admin-deletion-requests"
        label={t('admin.accountDeletionRequestsList.title')}
        object={t('admin.accountDeletionRequestsList.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load }}
        getRowId={getRowId}
        getRowLabel={(request) => request.user?.name ?? request.requestId}
        rowSelection={false}
        refreshToken={refreshToken}
        renderRowActions={(request) => (
          <a
            href={requestHref(request)}
            aria-label={request.user?.name
              ? t('admin.accountDeletionRequestsList.reviewOf', { name: request.user.name })
              : t('admin.accountDeletionRequestsList.reviewOne')}
            className="inline-flex h-8 items-center whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted"
          >
            {t('admin.accountDeletionRequestsList.review')}
          </a>
        )}
        toolbar={(api) => (
          <FilterSelect
            label={t('admin.accountDeletionRequestsList.filterLabel')}
            value={statusOf(api.cls)}
            onChange={(event) => {
              const status = statusOf(event.target.value);
              api.setClass(status === 'pending' ? null : status);
            }}
            className="w-full sm:w-44"
          >
            {STATUSES.map((status) => <option key={status} value={status}>{labels[status]}</option>)}
          </FilterSelect>
        )}
        states={{
          empty: none(shownStatus),
          noMatch: none(shownStatus),
          forbidden: (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6">
              <h2 className="font-semibold text-destructive">{t('admin.accountDeletionRequestsList.unauthorized.title')}</h2>
              <p className="mt-1 text-sm text-destructive">
                {t('admin.accountDeletionRequestsList.unauthorized.prefix')} <code>users:write</code>{' '}
                {t('admin.accountDeletionRequestsList.unauthorized.suffix')}
              </p>
            </div>
          ),
        }}
        testId="deletion-requests"
      />
    </div>
  );
}

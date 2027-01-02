import { useCallback, useMemo, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { KeyRound } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { formatDate } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import type { FilterFieldDefinition, ListPageSize, McpGrantableDomain, McpToolListMode, ResolvedMcpToolListMode } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import type { QuickFilter } from '../shared/filter/types';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { LoadingState } from '../shared/states/LoadingState';
import { loadErrorFromStatus } from '../shared/states/loadError';
import { STATUS_CHIP } from './statusChip';
import { useUnlinkedSearch } from './useUnlinkedSearch';

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

export type ApiKeySource = 'manual' | 'mcp_provisioning';

export type ApiKey = {
  id: string;
  name: string;
  /** The customer the key belongs to. */
  orgId?: string;
  orgName?: string | null;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  /** The id of the user who created the key; the API sends no name. */
  createdBy?: string;
  lastUsedAt: string | null;
  status: ApiKeyStatus;
  expiresAt: string | null;
  rateLimit: number | null;
  source?: ApiKeySource;
  /** B-W02 #6156: null/absent = every MCP tool area. Only meaningful with an `ai:*` scope. */
  mcpDomains?: McpGrantableDomain[] | null;
  /** #12429: null/absent = follow the deployment default. Only meaningful with an `ai:*` scope. */
  mcpToolListMode?: McpToolListMode | null;
  /** What the stored mode resolves to, and from where. */
  mcpToolListModeEffective?: ResolvedMcpToolListMode;
};

/** What an answer of `GET /api-keys` says beside its rows. */
export type ApiKeyListAnswer = { isAdmin: boolean; mcpToolListDefault: McpToolListMode };

type ApiKeyListProps = {
  /** A change reads the page on screen again, in place. */
  refreshToken?: number;
  /** What the page knows newer than the last answer, by key id. */
  changes?: Readonly<Record<string, Partial<ApiKey>>>;
  /** `before`: the changes that were known when this answer was asked for. */
  onAnswer?: (answer: ApiKeyListAnswer, before: Readonly<Record<string, Partial<ApiKey>>>) => void;
  onView: (apiKey: ApiKey) => void;
  /** Absent for a person who may not change a key. */
  onRotate?: (apiKey: ApiKey) => void;
  onRevoke?: (apiKey: ApiKey) => void;
  /** The person may create a key: an empty list asks for a first one. */
  canCreate?: boolean;
};

const statusStyles: Record<ApiKeyStatus, string> = {
  active: STATUS_CHIP.success,
  revoked: STATUS_CHIP.destructive,
  expired: STATUS_CHIP.warning
};

export const apiKeyStatusLabelKeys: Record<ApiKeyStatus, string> = {
  active: 'apiKeyList.active',
  revoked: 'apiKeyList.revoked',
  expired: 'apiKeyList.expired'
};

export function ApiKeyOrganization({ apiKey }: { apiKey: ApiKey }) {
  const { t } = useTranslation('settings');
  const opens = useOpensRecords();
  return apiKey.orgId && apiKey.orgName
    ? <EntityLink kind="org" id={opens.org ? apiKey.orgId : ''} name={apiKey.orgName} tone="muted" />
    : <span className="text-muted-foreground">{t('apiKeyList.organizationUnknown')}</span>;
}

const STATUSES: readonly ApiKeyStatus[] = ['active', 'revoked', 'expired'];
const STATUS_VALUES = { status: STATUSES };
/** The server gives no more than 100 keys at once. */
const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];
/** The status comes early: in German at 1280 px the last columns lie under the fixed actions. */
const COLUMNS = ['name', 'organization', 'status', 'keyPrefix', 'scopes', 'createdAt', 'lastUsedAt', 'expiresAt'];
const NO_CHANGES: Readonly<Record<string, Partial<ApiKey>>> = {};

const apiKeyId = (apiKey: ApiKey) => apiKey.id;
const apiKeyName = (apiKey: ApiKey) => apiKey.name;
const isActive = (apiKey: ApiKey) => apiKey.status === 'active';

/** The orders the server knows; it refuses a list asked for in another one. */
const SERVER_SORTS = ['name', 'organization', 'keyPrefix', 'createdAt', 'lastUsedAt', 'expiresAt', 'status'];
const serverSorts = (key: string) => SERVER_SORTS.includes(key);

/** The query of `GET /api-keys`. */
function toServerQuery({ filter, search, sort, page, pageSize }: ListQueryState): string {
  const params = new URLSearchParams({ page: String(page), limit: String(pageSize) });
  const text = search.trim();
  if (text) params.set('search', text.slice(0, 255));
  const status = valueOfField(filter, 'status');
  if (status) params.set('status', status);
  if (sort) {
    params.set('sort', sort.key);
    params.set('order', sort.dir);
  }
  return params.toString();
}

const statusLabels = (t: TFunction) => Object.fromEntries(
  STATUSES.map((status) => [status, t(/* i18n-dynamic */ apiKeyStatusLabelKeys[status])]),
) as Record<ApiKeyStatus, string>;

export function apiKeyFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'status', label: t('apiKeyList.statusFilterLabel'), category: 'apiKey', categoryLabel: t('apiKeyList.aPIKeys'),
    type: 'enum', operators: ['equals'], enumValues: [...STATUSES], enumLabels: statusLabels(t),
  }];
}

function formatScopes(t: TFunction, scopes: string[]): string {
  if (scopes.length === 0) return t('common:labels.none');
  if (scopes.length <= 2) return scopes.join(', ');
  return `${scopes.slice(0, 2).join(', ')} +${scopes.length - 2}`;
}

export default function ApiKeyList({
  refreshToken,
  changes = NO_CHANGES,
  onAnswer,
  onView,
  onRotate,
  onRevoke,
  canCreate = false,
}: ApiKeyListProps) {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('common');

  const supports = useMemo(() => oneValuePerField(STATUS_VALUES, tc('longTail.psa.PsaConnectionList.filterNotHere')), [tc]);
  // The search also finds a key by its first characters, so it stays out of the address.
  const filterState = useUnlinkedSearch(useListFilterHash({ supports }));
  const fields = useMemo(() => apiKeyFilterFields(t), [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => {
    const labels = statusLabels(t);
    return STATUSES.map((status) => ({
      id: status,
      label: labels[status],
      condition: { field: 'status', operator: 'equals', value: status },
    }));
  }, [t]);

  // An action is told the id of its row only: the last answer says which key it is.
  const rowsRef = useRef<ReadonlyMap<string, ApiKey>>(new Map());
  // The rows on screen answer a search or a status: none of them does not mean that there is no key.
  const [narrowed, setNarrowed] = useState(false);
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const load = useCallback(async (query: string, signal: AbortSignal) => {
    const before = changesRef.current;
    const response = await fetchWithAuth(`/api-keys?${query}`, { signal });
    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      throw null;
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) {
      throw loadErrorFromStatus(response.ok ? 500 : response.status, body ?? { error: t('apiKeysPage.failedToFetchAPIKeys') });
    }
    // A page for an earlier question says nothing about this one.
    if (!signal.aborted) onAnswer?.({ isAdmin: body.isAdmin ?? false, mcpToolListDefault: body.mcpToolListDefault ?? 'full' }, before);
    const rows: ApiKey[] = body.data ?? body.apiKeys ?? [];
    if (!signal.aborted) {
      rowsRef.current = new Map(rows.map((row) => [row.id, row]));
      const asked = new URLSearchParams(query);
      setNarrowed(asked.has('search') || asked.has('status'));
    }
    return { rows, total: body.pagination?.total ?? rows.length };
  }, [onAnswer, t]);
  const source: ListSource<ApiKey, string> = { kind: 'server', toServerQuery, load, supports };
  const liveRow = useCallback((apiKey: ApiKey) => (changes[apiKey.id] ? { ...apiKey, ...changes[apiKey.id] } : apiKey), [changes]);

  const columns = useMemo<ListColumn<ApiKey>[]>(() => {
    const dateOrNever = (value: string | null) => (value ? formatDate(value) : t('apiKeysPage.never'));
    return [
      {
        id: 'name',
        label: t('apiKeyList.name'),
        locked: true,
        card: 'title',
        sortKey: 'name',
        cell: (apiKey) => (
          <span className="flex flex-wrap items-center gap-2 font-medium">
            {/* Wraps in a narrow column: one long name would push Scopes to Status under the fixed actions. */}
            <span className="block break-words sm:max-w-24 2xl:max-w-48">{apiKey.name}</span>
            {apiKey.source === 'mcp_provisioning' && (
              <span
                className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide', STATUS_CHIP.neutral)}
                title={t('apiKeyList.mintedByTheMCPAgentBootstrapFlow')}
              >
                {t('apiKeyList.mCPProvisioning')}
              </span>
            )}
          </span>
        ),
      },
      {
        id: 'organization',
        label: t('common:labels.organization'),
        sortKey: 'organization',
        available: (ctx) => ctx.scope === 'all',
        cell: (apiKey) => <span className="block wrap-break-word sm:max-w-20 2xl:max-w-48 [&_a>span]:line-clamp-none [&_a>span]:whitespace-normal [&_a>span]:wrap-break-word [&_a>span]:[word-break:normal]" data-testid={`api-key-org-${apiKey.id}`}><ApiKeyOrganization apiKey={apiKey} /></span>,
      },
      {
        id: 'keyPrefix',
        label: t('apiKeyList.keyPrefix'),
        sortKey: 'keyPrefix',
        cell: (apiKey) => <span className="font-mono text-muted-foreground">{apiKey.keyPrefix}...</span>,
      },
      {
        id: 'scopes',
        label: t('apiKeyList.scopes'),
        cell: (apiKey) => (
          <span className="text-muted-foreground" title={apiKey.scopes.join(', ')}>
            {formatScopes(t, apiKey.scopes)}
            {apiKey.scopes.some((scope) => scope.startsWith('ai:')) && (
              <span
                data-testid={`api-key-mcp-domains-${apiKey.id}`}
                className={cn('ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium', STATUS_CHIP.neutral)}
              >
                {apiKey.mcpDomains
                  ? tc('longTail.mcpDomains.areaCount', { count: apiKey.mcpDomains.length })
                  : tc('longTail.mcpDomains.allTools')}
              </span>
            )}
          </span>
        ),
      },
      {
        id: 'createdAt',
        label: t('apiKeyList.created'),
        sortKey: 'createdAt',
        cell: (apiKey) => <span className="whitespace-nowrap text-muted-foreground">{dateOrNever(apiKey.createdAt)}</span>,
      },
      {
        id: 'lastUsedAt',
        label: t('apiKeyList.lastUsed'),
        sortKey: 'lastUsedAt',
        cell: (apiKey) => <span className="whitespace-nowrap text-muted-foreground">{dateOrNever(apiKey.lastUsedAt)}</span>,
      },
      {
        id: 'expiresAt',
        label: t('apiKeyList.expires'),
        sortKey: 'expiresAt',
        cell: (apiKey) => (
          <span className="whitespace-nowrap text-muted-foreground" data-testid={`api-key-expires-${apiKey.id}`}>
            {apiKey.expiresAt ? formatDate(apiKey.expiresAt) : t('apiKeyList.neverExpires')}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('apiKeyList.status'),
        sortKey: 'status',
        cell: (apiKey) => (
          <span className={cn('inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium', statusStyles[apiKey.status])}>
            {t(/* i18n-dynamic */ apiKeyStatusLabelKeys[apiKey.status])}
          </span>
        ),
      },
    ];
  }, [t, tc]);

  const action = (
    id: string,
    label: string,
    act: (apiKey: ApiKey) => void,
    more: Pick<ObjectAction<ApiKey, string>, 'primary' | 'visibleFor' | 'confirm'>,
  ): ObjectAction<ApiKey, string> => ({
    id,
    label,
    surfaces: ['row'],
    appliesTo: () => true,
    run: async (targets) => {
      const apiKey = targets.mode === 'ids' ? rowsRef.current.get(targets.ids[0] ?? '') : undefined;
      if (apiKey) act(liveRow(apiKey));
    },
    ...more,
  });
  const actions = [action('view', t('apiKeyList.view'), onView, { primary: true })];
  if (onRotate) actions.push(action('rotate', t('apiKeyList.rotate'), onRotate, { visibleFor: isActive }));
  if (onRevoke) actions.push(action('revoke', t('apiKeyList.revoke'), onRevoke, { visibleFor: isActive, confirm: 'destructive' }));

  return (
    <div className="rounded-lg border bg-card p-4 shadow-xs sm:p-6">
      <h2 className="mb-4 text-lg font-semibold">{t('apiKeyList.aPIKeys')}</h2>
      <ObjectList<ApiKey, string>
        listId="settings.api-keys"
        label={t('apiKeyList.aPIKeys')}
        object={t('apiKeyList.object')}
        columns={columns}
        defaultColumns={COLUMNS}
        source={source}
        filterState={filterState}
        sortAllowed={serverSorts}
        refreshToken={refreshToken}
        pageSizes={PAGE_SIZES}
        getRowId={apiKeyId}
        getRowLabel={apiKeyName}
        rowSelection={false}
        actions={actions}
        liveRow={liveRow}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            quickFilters={quickFilters}
            supports={supports}
            advanced={false}
            search={{ scope: t('apiKeyList.searchByName') }}
            testId="api-keys-filter"
          />
        )}
        states={{
          empty: narrowed ? <LoadingState layout="rows" columns={COLUMNS.length} testId="api-keys-reading" /> : (
            <EmptyState
              icon={<KeyRound className="h-8 w-8" aria-hidden="true" />}
              title={t('apiKeyList.noAPIKeysFound')}
              description={canCreate ? t('apiKeyList.createYourFirstAPIKeyToGetStarted') : undefined}
              testId="api-keys-empty"
            />
          ),
        }}
        testId="api-keys"
      />
    </div>
  );
}

import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { formatDate } from '@/lib/dateTimeFormat';
import type { McpGrantableDomain, McpToolListMode, ResolvedMcpToolListMode } from '@breeze/shared';
import { nextTableSort, sortColumns, type TableSort } from '@/lib/tableSort';
import { SortableTh } from '../shared/SortableTh';
import { FilterSelect } from '../shared/FilterSelect';
import { EntityLink } from '../shared/EntityLink';
import { NoMatchState } from '../shared/states/NoMatchState';
import { STATUS_CHIP } from './statusChip';

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

export type ApiKeyStatusFilter = ApiKeyStatus | 'all';

/** The columns that `GET /api-keys` sorts by. */
export type ApiKeySort = TableSort<'name' | 'organization' | 'keyPrefix' | 'createdAt' | 'lastUsedAt' | 'expiresAt' | 'status'>;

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

type ApiKeyListProps = {
  /** One page of the keys that match `query` and `status`; the server does the search. */
  apiKeys: ApiKey[];
  /** How many keys match over every page. */
  total?: number;
  query?: string;
  onQueryChange?: (query: string) => void;
  status?: ApiKeyStatusFilter;
  onStatusChange?: (status: ApiKeyStatusFilter) => void;
  onClearFilters?: () => void;
  /** The order of every page; null for the server's own. */
  sort?: ApiKeySort | null;
  onSortChange?: (sort: ApiKeySort | null) => void;
  /** The rows are the answer to a search or a status, whatever the controls show by now. */
  rowsFiltered?: boolean;
  /** A new answer is on its way, or the last read failed: no rows then means nothing yet. */
  unsettled?: boolean;
  /** With all organizations in view: name the customer of every key. */
  showOrganization?: boolean;
  onView?: (apiKey: ApiKey) => void;
  onRotate?: (apiKey: ApiKey) => void;
  onRevoke?: (apiKey: ApiKey) => void;
  /** The person may create a key: an empty list asks for a first one. */
  canCreate?: boolean;
  currentPage?: number;
  totalPages?: number;
  onPageChange?: (page: number) => void;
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

export default function ApiKeyList({
  apiKeys,
  total,
  query = '',
  onQueryChange,
  status = 'all',
  onStatusChange,
  onClearFilters = () => {},
  sort = null,
  onSortChange = () => {},
  showOrganization = false,
  rowsFiltered = false,
  unsettled = false,
  onView,
  onRotate,
  onRevoke,
  canCreate = false,
  currentPage = 1,
  totalPages = 1,
  onPageChange
}: ApiKeyListProps) {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('common');

  // Ensure apiKeys is always an array
  const safeApiKeys = Array.isArray(apiKeys) ? apiKeys : [];

  const dateOrNever = (value: string | null) => (value ? formatDate(value) : t('apiKeysPage.never'));

  const formatKeyPrefix = (prefix: string) => {
    return `${prefix}...`;
  };

  const formatScopes = (scopes: string[]) => {
    if (scopes.length === 0) return t('common:labels.none');
    if (scopes.length <= 2) return scopes.join(', ');
    return `${scopes.slice(0, 2).join(', ')} +${scopes.length - 2}`;
  };

  const columns = showOrganization ? 9 : 8;
  const column = sortColumns(sort, (key) => onSortChange(nextTableSort(sort, key)), 'api-keys');

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('apiKeyList.aPIKeys')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('apiKeyList.countSummary', { shown: safeApiKeys.length, total: total ?? safeApiKeys.length })}</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            placeholder={t('apiKeyList.searchByName')}
            value={query}
            aria-label={t('apiKeyList.searchByName')}
            onChange={event => onQueryChange?.(event.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
          />
          <FilterSelect
            label={t('apiKeyList.statusFilterLabel')}
            value={status}
            onChange={event => onStatusChange?.(event.target.value as ApiKeyStatusFilter)}
            className="w-full sm:w-40"
          >
            <option value="all">{t('apiKeyList.allStatuses')}</option>
            {(Object.keys(apiKeyStatusLabelKeys) as ApiKeyStatus[]).map(option => (
              <option key={option} value={option}>{t(/* i18n-dynamic */ apiKeyStatusLabelKeys[option])}</option>
            ))}
          </FilterSelect>
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <SortableTh {...column('name', t('apiKeyList.name'))} className="px-4 font-semibold" />
              {showOrganization && <SortableTh {...column('organization', t('common:labels.organization'))} className="px-4 font-semibold" />}
              <SortableTh {...column('keyPrefix', t('apiKeyList.keyPrefix'))} className="px-4 font-semibold" />
              <th className="px-4 py-3">{t('apiKeyList.scopes')}</th>
              <SortableTh {...column('createdAt', t('apiKeyList.created'))} className="px-4 font-semibold" />
              <SortableTh {...column('lastUsedAt', t('apiKeyList.lastUsed'))} className="px-4 font-semibold" />
              <SortableTh {...column('expiresAt', t('apiKeyList.expires'))} className="px-4 font-semibold" />
              <SortableTh {...column('status', t('apiKeyList.status'))} className="px-4 font-semibold" />
              <th className="px-4 py-3 text-right">{t('apiKeyList.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {safeApiKeys.length === 0 && unsettled ? null : safeApiKeys.length === 0 && rowsFiltered ? (
              <tr>
                <td colSpan={columns} className="p-4">
                  <NoMatchState
                    object={t('apiKeyList.aPIKeys')}
                    onClearFilters={onClearFilters}
                    testId="api-keys-no-match"
                  />
                </td>
              </tr>
            ) : safeApiKeys.length === 0 ? (
              <tr>
                <td colSpan={columns} className="px-4 py-12 text-center">
                  <div className="flex flex-col items-center gap-2">
                    <svg
                      className="h-12 w-12 text-muted-foreground/50"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={1.5}
                        d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z"
                      />
                    </svg>
                    <p className="text-sm font-medium text-muted-foreground">{t('apiKeyList.noAPIKeysFound')}</p>
                    {canCreate && <p className="text-xs text-muted-foreground">
                      {t('apiKeyList.createYourFirstAPIKeyToGetStarted')}
                    </p>}
                  </div>
                </td>
              </tr>
            ) : (
              safeApiKeys.map(apiKey => (
                <tr key={apiKey.id} className="transition hover:bg-muted/40">
                  <td className="px-4 py-3 text-sm font-medium">
                    <div className="flex items-center gap-2">
                      <span>{apiKey.name}</span>
                      {apiKey.source === 'mcp_provisioning' && (
                        <span
                          className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide', STATUS_CHIP.neutral)}
                          title={t('apiKeyList.mintedByTheMCPAgentBootstrapFlow')}
                        >
                          {t('apiKeyList.mCPProvisioning')}</span>
                      )}
                    </div>
                  </td>
                  {showOrganization && (
                    <td className="px-4 py-3 text-sm" data-testid={`api-key-org-${apiKey.id}`}>
                      <ApiKeyOrganization apiKey={apiKey} />
                    </td>
                  )}
                  <td className="px-4 py-3 text-sm font-mono text-muted-foreground">
                    {formatKeyPrefix(apiKey.keyPrefix)}
                  </td>
                  <td className="px-4 py-3 text-sm text-muted-foreground" title={apiKey.scopes.join(', ')}>
                    {formatScopes(apiKey.scopes)}
                    {apiKey.scopes.some(s => s.startsWith('ai:')) && (
                      <span
                        data-testid={`api-key-mcp-domains-${apiKey.id}`}
                        className={cn('ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium', STATUS_CHIP.neutral)}
                      >
                        {apiKey.mcpDomains
                          ? tc('longTail.mcpDomains.areaCount', { count: apiKey.mcpDomains.length })
                          : tc('longTail.mcpDomains.allTools')}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm text-muted-foreground">{dateOrNever(apiKey.createdAt)}</td>
                  <td className="px-4 py-3 text-sm text-muted-foreground">{dateOrNever(apiKey.lastUsedAt)}</td>
                  <td className="px-4 py-3 text-sm text-muted-foreground" data-testid={`api-key-expires-${apiKey.id}`}>
                    {apiKey.expiresAt ? formatDate(apiKey.expiresAt) : t('apiKeyList.neverExpires')}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    <span
                      className={cn(
                        'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                        statusStyles[apiKey.status]
                      )}
                    >
                      {t(/* i18n-dynamic */ apiKeyStatusLabelKeys[apiKey.status])}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => onView?.(apiKey)}
                        className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                      >
                        {t('apiKeyList.view')}</button>
                      {apiKey.status === 'active' && (
                        <>
                          {onRotate && <button
                            type="button"
                            onClick={() => onRotate(apiKey)}
                            className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                          >
                            {t('apiKeyList.rotate')}</button>}
                          {onRevoke && <button
                            type="button"
                            onClick={() => onRevoke(apiKey)}
                            className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive hover:bg-destructive/10"
                          >
                            {t('apiKeyList.revoke')}</button>}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('apiKeyList.pageSummary', { current: currentPage, total: totalPages })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => onPageChange?.(currentPage - 1)}
              disabled={currentPage <= 1}
              className="h-9 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('apiKeyList.previous')}</button>
            <button
              type="button"
              onClick={() => onPageChange?.(currentPage + 1)}
              disabled={currentPage >= totalPages}
              className="h-9 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('apiKeyList.next')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

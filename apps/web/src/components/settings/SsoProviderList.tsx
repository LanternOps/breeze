import '@/lib/i18n';
import { formatDate } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';
import { FilterSelect } from '../shared/FilterSelect';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from './useSortedPages';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';

export type SsoProvider = {
  id: string;
  name: string;
  type: 'oidc' | 'saml';
  status: 'active' | 'inactive' | 'testing';
  issuer?: string;
  autoProvision: boolean;
  enforceSSO: boolean;
  createdAt: string;
  // Set for partner-wide providers used for technician login (#2183). When
  // present, the row shows a "Partner" badge.
  partnerId?: string | null;
  // Which callback address the provider's sign-ins return to. 'shared' marks a
  // provider created before per-provider redirect URIs that has not switched.
  redirectUriMode?: 'shared' | 'per_provider';
};

type SsoProviderListProps = {
  providers: SsoProvider[];
  /** No customer was read, so an empty list speaks of partner-wide providers only. */
  partnerWideOnly?: boolean;
  onEdit?: (provider: SsoProvider) => void;
  onTest?: (provider: SsoProvider) => void;
  onToggleStatus?: (provider: SsoProvider, newStatus: 'active' | 'inactive') => void;
  onDelete?: (provider: SsoProvider) => void;
  /** One activation or deactivation is under way. */
  statusBusy?: boolean;
  /** Whether this person may change that provider; without it, every one. */
  mayChange?: (provider: SsoProvider) => boolean;
  /** Whether this person may test a provider; its route does not ask for the whole partner. */
  mayTest?: boolean;
};

const typeLabels: Record<SsoProvider['type'], string> = {
  oidc: 'OIDC',
  saml: 'SAML'
};

const statusConfig: Record<SsoProvider['status'], { labelKey: string; className: string }> = {
  active: {
    labelKey: 'ssoProviderList.active',
    className: 'border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-950 dark:text-green-400'
  },
  inactive: {
    labelKey: 'ssoProviderList.inactive',
    className: 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400'
  },
  testing: {
    labelKey: 'ssoProviderList.testing',
    className: 'border-yellow-200 bg-yellow-50 text-yellow-700 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-400'
  }
};

export default function SsoProviderList({
  providers,
  partnerWideOnly = false,
  onEdit,
  onTest,
  onToggleStatus,
  onDelete,
  statusBusy = false,
  mayChange = () => true,
  mayTest = true
}: SsoProviderListProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const statusOptions = useMemo(() => {
    const uniqueStatuses = Array.from(new Set(providers.map(p => p.status)));
    return ['all', ...uniqueStatuses];
  }, [providers]);

  const filteredProviders = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return providers.filter(provider => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : provider.name.toLowerCase().includes(normalizedQuery);
      const matchesStatus = statusFilter === 'all' ? true : provider.status === statusFilter;

      return matchesQuery && matchesStatus;
    });
  }, [providers, query, statusFilter]);

  const list = useSortedPages({
    rows: filteredProviders,
    testId: 'sso-providers',
    valueOf: {
      name: (provider) => provider.name,
      type: (provider) => typeLabels[provider.type],
      status: (provider) => t(/* i18n-dynamic */ statusConfig[provider.status].labelKey),
      enforced: (provider) => (provider.enforceSSO ? t('ssoProviderList.enforced') : t('ssoProviderList.optional')),
      created: (provider) => Date.parse(provider.createdAt),
    },
  });

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('ssoProviderList.sSOProviders')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('ssoProviderList.countSummary', { shown: filteredProviders.length, total: providers.length })}</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            placeholder={t('ssoProviderList.searchProviders')}
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              list.resetPage();
            }}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
          />
          <FilterSelect
            label={t('ssoProviderList.statusFilterLabel')}
            value={statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value);
              list.resetPage();
            }}
            className="w-full sm:w-40"
          >
            {statusOptions.map(status => (
              <option key={status} value={status}>
                {status === 'all' ? t('ssoProviderList.allStatuses') : t(/* i18n-dynamic */ statusConfig[status as SsoProvider['status']].labelKey)}
              </option>
            ))}
          </FilterSelect>
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <SortableTh {...list.column('name', t('ssoProviderList.name'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('type', t('ssoProviderList.type'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('status', t('ssoProviderList.status'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('enforced', t('ssoProviderList.enforceSSO'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('created', t('ssoProviderList.created'))} className="px-4 py-3 font-semibold" />
              <th className={`sticky right-0 ${STICKY_HEAD_SHADE} px-4 py-3 text-right`}>{t('ssoProviderList.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {filteredProviders.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-12 text-center">
                  {providers.length === 0 ? (
                    <div className="space-y-2">
                      <div className="mx-auto h-12 w-12 rounded-full bg-muted flex items-center justify-center">
                        <svg
                          className="h-6 w-6 text-muted-foreground"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={1.5}
                            d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z"
                          />
                        </svg>
                      </div>
                      <p className="text-sm font-medium text-muted-foreground">
                        {partnerWideOnly ? t('ssoProviderList.noPartnerWideProviders') : t('ssoProviderList.noSSOProvidersConfigured')}</p>
                      <p className="text-sm text-muted-foreground">
                        {partnerWideOnly
                          ? t('ssoProviderList.addAPartnerWideProvider')
                          : t('ssoProviderList.addAnSSOProviderToEnableSingleSignOnForYourOrganization')}</p>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {t('ssoProviderList.noProvidersFoundTryAdjustingYourSearchOrFilters')}</p>
                  )}
                </td>
              </tr>
            ) : (
              list.pageRows.map(provider => {
                const statusStyle = statusConfig[provider.status];
                const toggle = provider.status === 'active' ? t('ssoProviderList.deactivate') : t('ssoProviderList.activate');
                return (
                  <tr
                    key={provider.id}
                    data-focus-row={provider.id}
                    className="transition hover:bg-muted/40"
                  >
                    <td className="px-4 py-3 text-sm font-medium">
                      <div className="flex items-center gap-2">
                        <span>{provider.name}</span>
                        {provider.partnerId && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                            title={t('ssoProviderList.partnerWideProviderUsedForTechnicianLoginAcrossAllOrgani')}
                            data-testid="sso-provider-partner-badge"
                          >
                            {t('ssoProviderList.partner')}</span>
                        )}
                        {provider.redirectUriMode === 'shared' && (
                          <span
                            className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
                            data-testid="sso-provider-shared-callback-badge"
                          >
                            {t('ssoCallbackAddress.sharedBadge')}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span className="inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium">
                        {typeLabels[provider.type]}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${statusStyle.className}`}>
                        {t(/* i18n-dynamic */ statusStyle.labelKey)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {provider.enforceSSO ? (
                        <span className="inline-flex items-center text-amber-600 dark:text-amber-400">
                          <svg className="mr-1 h-4 w-4" fill="currentColor" viewBox="0 0 20 20">
                            <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                          </svg>
                          {t('ssoProviderList.enforced')}</span>
                      ) : (
                        <span className="text-muted-foreground">{t('ssoProviderList.optional')}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatDate(provider.createdAt)}
                    </td>
                    <td className="sticky right-0 bg-card px-4 py-3 text-right">
                      <div className="flex flex-col items-end gap-1 sm:flex-row sm:justify-end sm:gap-2">
                        {mayChange(provider) && <button
                          type="button"
                          onClick={() => onEdit?.(provider)}
                          aria-label={`${t('ssoProviderList.edit')}: ${provider.name}`}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                        >
                          {t('ssoProviderList.edit')}</button>}
                        {mayTest && <button
                          type="button"
                          onClick={() => onTest?.(provider)}
                          aria-label={`${t('ssoProviderList.test')}: ${provider.name}`}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                        >
                          {t('ssoProviderList.test')}</button>}
                        {mayChange(provider) && <>
                        <button
                          type="button"
                          onClick={() => {
                            if (!statusBusy) onToggleStatus?.(provider, provider.status === 'active' ? 'inactive' : 'active');
                          }}
                          aria-label={`${toggle}: ${provider.name}`}
                          aria-disabled={statusBusy}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          {toggle}
                        </button>
                        <button
                          type="button"
                          onClick={() => onDelete?.(provider)}
                          aria-label={`${t('ssoProviderList.delete')}: ${provider.name}`}
                          className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive hover:bg-destructive/10"
                        >
                          {t('ssoProviderList.delete')}</button>
                        </>}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
    </div>
  );
}

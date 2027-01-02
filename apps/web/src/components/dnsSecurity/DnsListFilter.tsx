import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { readChoice, readText, type HashParams } from '@/lib/useHashParams';
import { useOrgStore } from '../../stores/orgStore';
import { useShowRowOrganization } from '../security/RowOrganization';
import { SearchBox } from '../shared/filter/SearchBox';
import { NoMatchState } from '../shared/states';

const SEARCH_MAX = 200;

/** Narrows a DNS list that is on the page whole. The search and "Only with a failed sync" are in its address. */
export function useDnsListFilter<Row extends { name: string; orgId: string }>(
  [params, setParams]: [HashParams | null, (patch: Record<string, string | null>) => void],
  rows: readonly Row[],
  syncFailed: (row: Row) => boolean,
) {
  const organizations = useOrgStore((s) => s.organizations);
  const withOrganization = useShowRowOrganization();
  const search = readText(params, 'search', SEARCH_MAX) ?? '';
  const failedOnly = readChoice(params, 'failed', ['1']) === '1';
  const needle = search.trim().toLowerCase();
  const names = new Map(withOrganization ? organizations.map((org) => [org.id, org.name.toLowerCase()]) : []);
  const found = rows.filter((row) => (!failedOnly || syncFailed(row))
    && (row.name.toLowerCase().includes(needle) || (names.get(row.orgId)?.includes(needle) ?? false)));
  const active = needle !== '' || failedOnly;
  // A list of one needs no narrowing. Once there, the search stays: it is not taken from under the person who clears it.
  const offered = useRef(false);
  if (rows.length > 1 || active) offered.current = true;
  return {
    found,
    total: rows.length,
    search,
    failedOnly,
    withOrganization,
    active,
    offered: offered.current,
    setSearch: (next: string) => setParams({ search: next || null }),
    setFailedOnly: (next: boolean) => setParams({ failed: next ? '1' : null }),
    clear: () => setParams({ search: null, failed: null }),
  };
}

type Filter = Omit<ReturnType<typeof useDnsListFilter>, 'found'> & { found: readonly unknown[] };

/** Stands over the list; where nothing matches, it says so in place of the list. */
export function DnsListFilter({ filter, list }: { filter: Filter; list: 'integrations' | 'policies' }) {
  const { t } = useTranslation('security');
  if (!filter.offered) return null;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SearchBox
          framed
          className="sm:w-80"
          value={filter.search}
          onChange={filter.setSearch}
          maxLength={SEARCH_MAX}
          scope={filter.withOrganization ? t('dnsSecurityListFilter.byNameOrOrganization') : t('dnsSecurityListFilter.byName')}
          testId="dns-list-search"
        />
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={filter.failedOnly}
            onChange={(event) => filter.setFailedOnly(event.target.checked)}
            className="rounded border-border"
          />
          {t('dnsSecurityListFilter.failedOnly')}
        </label>
        {/* Always there, so that a screen reader hears it change. */}
        <span role="status" className="text-sm text-muted-foreground" data-testid="dns-list-shown">
          {filter.active && t('dnsSecurityListFilter.shown', { shown: formatNumber(filter.found.length), total: formatNumber(filter.total) })}
        </span>
      </div>
      {filter.found.length === 0 && (
        <NoMatchState
          size="sm"
          object={t(/* i18n-dynamic */ `dnsSecurityListFilter.objects.${list}`)}
          onClearFilters={filter.clear}
          testId="dns-list-no-match"
        />
      )}
    </>
  );
}

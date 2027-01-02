import { useTranslation } from 'react-i18next';
import { useNameWithOrganization } from '../../hooks/useNameWithOrganization';
import { fetchWithAuth } from '../../stores/auth';
import ScanDeviceFilter from '../security/ScanDeviceFilter';
import { readListBody, rowsIn } from '../security/readListBody';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { useRead } from '../shared/states';
import DnsRangeSelect from './DnsRangeSelect';
import { DNS_ACTIONS, DNS_CATEGORIES, categoryLabel, type DnsEventFilters } from './dnsView';

/** What the events are filtered by; every choice is in the address. */
export default function DnsEventFilterBar({ filters, onChange }: {
  filters: DnsEventFilters;
  onChange: (patch: Record<string, string | null>) => void;
}) {
  const { t } = useTranslation('security');
  const withOrganization = useNameWithOrganization();
  // Without the list the events can still be read, so its failure only leaves the choice away.
  const integrations = useRead('/dns-security/integrations', async (url, signal) =>
    rowsIn((await readListBody<{ data?: Array<{ id: string; orgId: string; name: string }> }>(await fetchWithAuth(url, { signal }))).data)).data ?? [];
  const unlisted = filters.integration && !integrations.some(({ id }) => id === filters.integration) ? filters.integration : null;

  return (
    <div className="flex flex-wrap items-start gap-2" data-testid="dns-events-filters">
      <SearchBox
        value={filters.domain ?? ''}
        onChange={(domain) => onChange({ domain: domain.trim() || null })}
        scope={t('dnsSecurityDnsSecurityEventsTab.filters.domain')}
        testId="dns-events-domain"
        framed
      />
      <DnsRangeSelect value={filters.range} onChange={onChange} testId="dns-events-window" />
      <FilterSelect
        label={t('dnsSecurityDnsSecurityEventsTab.table.action')}
        value={filters.action}
        onChange={(e) => onChange({ action: e.target.value === 'blocked' ? null : e.target.value })}
        data-testid="dns-events-action"
      >
        {DNS_ACTIONS.map((action) => (
          <option key={action} value={action}>{t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.filters.actions.${action}`)}</option>
        ))}
      </FilterSelect>
      <FilterSelect
        label={t('dnsSecurityDnsSecurityEventsTab.table.category')}
        value={filters.category ?? ''}
        onChange={(e) => onChange({ category: e.target.value || null })}
        data-testid="dns-events-category"
      >
        <option value="">{t('dnsSecurityDnsSecurityEventsTab.filters.allCategories')}</option>
        {DNS_CATEGORIES.map((category) => <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
      </FilterSelect>
      {(integrations.length > 0 || unlisted) && (
        <FilterSelect
          label={t('dnsSecurityAddDnsPolicyModal.fields.integration')}
          value={filters.integration ?? ''}
          onChange={(e) => onChange({ integration: e.target.value || null })}
          className="max-w-full"
          data-testid="dns-events-integration"
        >
          <option value="">{t('dnsSecurityDnsSecurityEventsTab.filters.allIntegrations')}</option>
          {unlisted && <option value={unlisted}>{t('dnsSecurityDnsSecurityEventsTab.filters.oneIntegration')}</option>}
          {integrations.map(({ id, orgId, name }) => <option key={id} value={id}>{withOrganization(name, orgId)}</option>)}
        </FilterSelect>
      )}
      <ScanDeviceFilter deviceId={filters.device} onChange={(device) => onChange({ device: device ?? null })} clearLabel={t('securitySecurityScanManager.allDevices')} />
    </div>
  );
}

import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../shared/FilterSelect';
import { DEFAULT_RANGE, DNS_RANGES, type DnsRange } from './dnsView';

/** The period that Overview and Events describe. */
export default function DnsRangeSelect({ value, onChange, testId }: {
  value: DnsRange;
  onChange: (patch: { range: string | null }) => void;
  testId: string;
}) {
  const { t } = useTranslation('security');
  return (
    <FilterSelect
      label={t('dnsSecurityDnsSecurityEventsTab.window.label')}
      value={value}
      onChange={(e) => onChange({ range: e.target.value === DEFAULT_RANGE ? null : e.target.value })}
      data-testid={testId}
    >
      {Object.keys(DNS_RANGES).map((range) => (
        <option key={range} value={range}>{t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.window.${range}`)}</option>
      ))}
    </FilterSelect>
  );
}

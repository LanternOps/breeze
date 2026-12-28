import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useOrgStore } from '../../stores/orgStore';
import { FilterSelect } from '../shared/FilterSelect';

const useAllOrgsInView = () => useOrgStore((s) => s.allOrgs && !s.currentOrgId);

/**
 * The organization a list is filtered to, whatever the address names: none
 * unless all are in view, since only then `OrganizationFilter` shows it.
 */
export function useOrganizationFilter(orgId: string): string {
  return useAllOrgsInView() ? orgId : '';
}

/** One organization's rows out of all of them. Not there while the header selects the organization. */
export function OrganizationFilter({ value, onChange, className, testId }: {
  value: string;
  onChange: (orgId: string) => void;
  className?: string;
  testId: string;
}) {
  const { t } = useTranslation('settings');
  const allOrgs = useAllOrgsInView();
  const organizations = useOrgStore((s) => s.organizations);
  const loaded = useOrgStore((s) => s.organizationsLoaded);
  const options = useMemo(() => [...organizations].sort((a, b) => a.name.localeCompare(b.name)), [organizations]);
  if (!allOrgs) return null;
  return (
    <FilterSelect
      label={t('common:labels.organization')}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={className}
      data-testid={testId}
    >
      <option value="">{t('common:layout.org.allOrganizations')}</option>
      {options.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
      {/* A filter in force is never shown as "All organizations". */}
      {value && !options.some((org) => org.id === value) && (
        <option value={value}>{loaded ? t('aiAgentsPage.impact.helpdesk.unknownOrganization') : '—'}</option>
      )}
    </FilterSelect>
  );
}

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../stores/orgStore';
import { useOrgScope } from './useOrgScope';

/**
 * For a choice that holds text only: the name with its organization behind it while all organizations
 * are in view, else the name alone. An `orgId` of null is a record of every organization; where the
 * organization is not known, nothing is added.
 */
export function useNameWithOrganization(): (name: string, orgId: string | null | undefined) => string {
  const { t } = useTranslation('common');
  const showsAll = useOrgScope().scope === 'all';
  const organizations = useOrgStore((s) => s.organizations);
  return useCallback((name, orgId) => {
    if (!showsAll) return name;
    const owner = orgId === null ? t('common:layout.org.allOrganizations') : organizations.find((org) => org.id === orgId)?.name;
    return owner ? `${name} · ${owner}` : name;
  }, [t, showsAll, organizations]);
}

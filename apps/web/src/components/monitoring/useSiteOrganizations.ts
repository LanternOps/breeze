import { useMemo } from 'react';
import { fetchAllSites } from '../../lib/fetchAllSites';
import { usePermissions } from '../../lib/permissions';
import { useRead } from '../shared/states/useRead';

export interface SiteOrganization {
  orgId: string;
  orgName: string;
}

type SiteRow = { id: string; orgId: string; orgName?: string | null };

// Of every organization, whichever the header shows: the monitor says which devices are listed.
const loadSites = (path: string, signal: AbortSignal) =>
  fetchAllSites<SiteRow>(path, { signal, skipOrgIdInjection: true }, { strictShape: true });

/**
 * Whose device it is, by its site: neither the devices of a monitor nor the
 * device options say it. `enabled` for a monitor of every organization; without
 * the permission to read sites nothing is asked, and nothing is known.
 */
export function useSiteOrganizations(enabled: boolean) {
  const { can } = usePermissions();
  const wanted = enabled && can('sites', 'read');
  const { data, error, reload, loading } = useRead(wanted ? '/orgs/sites' : null, loadSites);
  const bySite = useMemo(
    () => new Map<string, SiteOrganization>((data ?? []).map((site) => [site.id, { orgId: site.orgId, orgName: site.orgName ?? '' }])),
    [data],
  );
  return { wanted, bySite, known: data !== null, failed: error !== null, retry: reload, loading };
}

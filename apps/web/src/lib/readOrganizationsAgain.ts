import { useOrgStore, type Organization } from '../stores/orgStore';
import { fetchAllOrganizationsFrom } from './fetchAllOrganizations';

/**
 * Brings the organizations that the switcher knows up to date. Its own
 * `fetchOrganizations` would also choose another organization for the whole
 * page when the chosen one is gone. A failure leaves what is known; the answer
 * says whether they were read.
 */
export async function readOrganizationsAgain(): Promise<boolean> {
  const { currentPartnerId } = useOrgStore.getState();
  const rows = await fetchAllOrganizationsFrom<Organization>(
    `/orgs/organizations${currentPartnerId ? `?partnerId=${currentPartnerId}` : ''}`,
  ).catch(() => null);
  if (rows === null) return false;
  const fresh = new Map(rows.map((o) => [o.id, o]));
  useOrgStore.setState((s) => ({ organizations: s.organizations.map((o) => fresh.get(o.id) ?? o) }));
  return true;
}

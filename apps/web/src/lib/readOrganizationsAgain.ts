import { useOrgStore, type Organization } from '../stores/orgStore';
import { fetchAllOrganizationsFrom } from './fetchAllOrganizations';

/**
 * Brings the organizations that the switcher knows up to date. Its own
 * `fetchOrganizations` would also choose another organization for the whole
 * page when the chosen one is gone. Returns the organizations of the answer,
 * also those that the switcher does not know; a failure leaves what is known and
 * returns null.
 */
export async function readOrganizationsAgain(): Promise<Organization[] | null> {
  const { currentPartnerId } = useOrgStore.getState();
  const rows = await fetchAllOrganizationsFrom<Organization>(
    `/orgs/organizations${currentPartnerId ? `?partnerId=${currentPartnerId}` : ''}`,
  ).catch(() => null);
  if (rows === null) return null;
  const fresh = new Map(rows.map((o) => [o.id, o]));
  useOrgStore.setState((s) => ({ organizations: s.organizations.map((o) => fresh.get(o.id) ?? o) }));
  return rows;
}

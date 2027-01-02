import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states';

/** Whether a list says whose each row is: with one organization in view the header says it already. */
export const useShowRowOrganization = (): boolean => useOrgScope().scope === 'all';

/** The organization of a row by its id; `orgName` is the name that came with the row, where one did. */
export function RowOrganization({ orgId, orgName }: { orgId: string | null | undefined; orgName?: string | null }) {
  const listed = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  const name = orgName ?? listed;
  return orgId && name ? <EntityLink kind="org" id={orgId} name={name} tone="muted" /> : <MissingValue reason="unknown" />;
}

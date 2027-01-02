import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states';

/** Whether a list says whose each row is: with one organization in view the header says it already. */
export const useShowRowOrganization = (): boolean => useOrgScope().scope === 'all';

/** The organization of a row that carries only its id. */
export function RowOrganization({ orgId }: { orgId: string | null | undefined }) {
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  return orgId && name ? <EntityLink kind="org" id={orgId} name={name} tone="muted" /> : <MissingValue reason="unknown" />;
}

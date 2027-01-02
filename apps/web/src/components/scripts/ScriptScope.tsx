import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink, entityHref } from '../shared/EntityLink';
import { ScopeBadge } from '../shared/ScopeBadge';

type ScriptScopeProps = {
  orgId: string | null;
  partnerId: string | null;
  isSystem: boolean;
  /** The name where the caller has it; else it is looked up. */
  orgName?: string;
  /** On the badge: per row in a list. */
  testId?: string;
};

export function useOrgName(orgId: string | null | undefined): string | undefined {
  const { organizations } = useOrgStore();
  return orgId ? organizations.find((o) => o.id === orgId)?.name : undefined;
}

/** The organization record refuses an organization user, and whoever may not read organizations: its name is plain text for them. */
function useOpensOrganizations(): boolean {
  const claims = useJwtClaims();
  const { can } = usePermissions();
  return claims.status === 'resolved' && claims.claims.scope !== 'organization' && can('organizations', 'read');
}

/** The name of an organization, with a link to its record where the viewer can open it. */
export function OrgName({ orgId, name }: { orgId: string; name: string }) {
  return useOpensOrganizations() ? <EntityLink kind="org" id={orgId} name={name} /> : <>{name}</>;
}

/** Whose script or flow it is. The badge of one organization leads to its record, once its name is known: a link says where it goes. */
export function ScriptScope({ orgId, partnerId, isSystem, orgName, testId }: ScriptScopeProps) {
  const storedName = useOrgName(orgId);
  const name = orgName || storedName;
  const opensOrgs = useOpensOrganizations();
  const badge = <ScopeBadge orgId={orgId} partnerId={partnerId} isSystem={isSystem} orgName={name} testId={testId} />;
  if (isSystem || !orgId || !name || !opensOrgs) return badge;
  return (
    <a
      href={entityHref('org', orgId)}
      data-testid="script-org-link"
      className="min-w-0 max-w-full rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      {badge}
    </a>
  );
}

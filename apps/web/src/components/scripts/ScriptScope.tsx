import { useJwtClaims } from '@/lib/authScope';
import { useOrgStore } from '../../stores/orgStore';
import { entityHref } from '../shared/EntityLink';
import { ScopeBadge } from '../shared/ScopeBadge';

type ScriptScopeProps = {
  orgId: string | null;
  partnerId: string | null;
  isSystem: boolean;
};

/** Whose script it is. The badge of one organization leads to its record. */
export function ScriptScope({ orgId, partnerId, isSystem }: ScriptScopeProps) {
  const claims = useJwtClaims();
  const { organizations } = useOrgStore();
  const orgName = organizations.find((o) => o.id === orgId)?.name;
  const badge = <ScopeBadge orgId={orgId} partnerId={partnerId} isSystem={isSystem} orgName={orgName} />;
  // The organization record refuses an organization user: plain text for them.
  if (isSystem || !orgId || claims.status !== 'resolved' || claims.claims.scope === 'organization') return badge;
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

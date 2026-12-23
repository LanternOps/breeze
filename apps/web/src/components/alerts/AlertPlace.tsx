import { Building2, MapPin } from 'lucide-react';
import { EntityLink } from '../shared/EntityLink';

/** Whose alert it is: the organization and the site, each as a link. Nothing when neither has a name. */
export default function AlertPlace({ orgId, orgName, siteId, siteName }: {
  orgId?: string | null;
  orgName?: string | null;
  siteId?: string | null;
  siteName?: string | null;
}) {
  if (!orgName && !siteName) return null;
  return (
    <div data-testid="alert-place" className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      {orgName && (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <EntityLink kind="org" id={orgId ?? ''} name={orgName} />
        </span>
      )}
      {siteName && (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <EntityLink kind="site" id={siteId ?? ''} name={siteName} />
        </span>
      )}
    </div>
  );
}

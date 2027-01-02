import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';

/** The site of a scan profile or a scan, under its name. Nothing while the sites of the organization are not read. */
export function RowSite({ siteId }: { siteId: string | undefined }) {
  const name = useOrgStore((s) => s.sites.find((site) => site.id === siteId)?.name);
  const opens = useOpensRecords();
  if (!siteId || !name) return null;
  return <div className="text-xs font-normal"><EntityLink kind="site" id={opens.site ? siteId : ''} name={name} tone="muted" /></div>;
}

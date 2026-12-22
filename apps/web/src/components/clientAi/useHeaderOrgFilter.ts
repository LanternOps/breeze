import { useState } from "react";
import { useOrgStore } from "../../stores/orgStore";

/**
 * An organization filter that starts from, and follows, the organization
 * picked in the header. "" is all organizations: a read under it must opt out
 * of the header's organization (`orgFilterInit`), or it would hold only that
 * one under the label "All organizations".
 */
export function useHeaderOrgFilter(): [string, (orgId: string) => void] {
  const headerOrgId = useOrgStore((s) => s.currentOrgId) ?? "";
  // A pick holds until the header moves to another organization.
  const [pick, setPick] = useState<{ under: string; orgId: string } | null>(null);
  const filter = pick && pick.under === headerOrgId ? pick.orgId : headerOrgId;
  return [filter, (orgId) => setPick({ under: headerOrgId, orgId })];
}

export function orgFilterInit(orgFilter: string): { skipOrgIdInjection?: true } {
  return orgFilter ? {} : { skipOrgIdInjection: true };
}

/** The filter's options, always with the one in force, also when the list was not read. */
export function useOrgFilterOptions(orgs: { orgId: string; orgName: string }[], orgFilter: string) {
  const name = useOrgStore((s) => s.organizations.find((o) => o.id === orgFilter)?.name);
  if (!orgFilter || orgs.some((o) => o.orgId === orgFilter)) return orgs;
  return [{ orgId: orgFilter, orgName: name ?? orgFilter }, ...orgs];
}

import { useState } from "react";
import { fetchWithAuth } from "../../stores/auth";
import { readBody, useRead } from "../shared/states";
import { useOrgStore } from "../../stores/orgStore";

/**
 * An organization filter that starts from, and follows, the organization
 * picked in the header. "" is all organizations: a read under it must opt out
 * of the header's organization (`skipOrgIdInjection`), or it would hold only that
 * one under the label "All organizations".
 */
export function useHeaderOrgFilter(): [string, (orgId: string) => void] {
  const headerOrgId = useOrgStore((s) => s.currentOrgId) ?? "";
  // A pick holds until the header moves to another organization.
  const [pick, setPick] = useState<{ under: string; orgId: string } | null>(null);
  const filter = pick && pick.under === headerOrgId ? pick.orgId : headerOrgId;
  return [filter, (orgId) => setPick({ under: headerOrgId, orgId })];
}

/** The filter's options, always with the one in force, also when the list was not read. */
export function useOrgFilterOptions(orgs: { orgId: string; orgName: string }[], orgFilter: string) {
  const name = useOrgStore((s) => s.organizations.find((o) => o.id === orgFilter)?.name);
  if (!orgFilter || orgs.some((o) => o.orgId === orgFilter)) return orgs;
  return [{ orgId: orgFilter, orgName: name ?? orgFilter }, ...orgs];
}

/** The organizations a filter offers; with `error` set, the page says that they could not be read. */
export function useClientAiOrgs() {
  const read = useRead("/client-ai/admin/orgs", async (url) =>
    (await readBody<{ data?: { orgId: string; orgName: string }[] }>(await fetchWithAuth(url))).data ?? [],
  );
  return { orgs: read.data ?? NO_ORGS, failed: read.error !== null, reload: read.reload };
}
const NO_ORGS: { orgId: string; orgName: string }[] = [];

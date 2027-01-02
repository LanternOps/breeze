// The sites the Alerts filter bar names. The organization store fills its own
// list only after a switch in the header, and never for all organizations.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { fetchAllSites } from '../../lib/fetchAllSites';
import { useOrgStore, type Site } from '../../stores/orgStore';

export interface AlertSites {
  /** By the name to show: with its organization when all are in view. Undefined until read, and after a failed read. */
  sites: { id: string; name: string }[] | undefined;
  /** The name of the organization a site belongs to, when all are in view. */
  orgNameOf(siteId: string | null): string | undefined;
  failed: boolean;
  retry(): void;
}

export function useAlertSites(enabled: boolean): AlertSites {
  const scope = useOrgScope();
  const scopeKey = orgScopeKey(scope);
  const allOrgs = scope.scope === 'all';
  const orgs = useOrgStore((s) => s.organizations);
  const [attempt, setAttempt] = useState(0);
  // Of one organization: what was read for another one is not shown.
  const [read, setRead] = useState<{ of: string; sites: Site[] | null }>();
  const on = enabled && scope.ready;

  useEffect(() => {
    if (!on) return undefined;
    const controller = new AbortController();
    setRead(undefined);
    fetchAllSites<Site>('/orgs/sites', { signal: controller.signal })
      .then((sites) => !controller.signal.aborted && setRead({ of: scopeKey, sites }))
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.warn('Failed to fetch sites:', err);
        setRead({ of: scopeKey, sites: null });
      });
    return () => controller.abort();
  }, [on, scopeKey, attempt]);

  const current = on && read?.of === scopeKey ? read.sites : undefined;
  const orgNames = useMemo(() => new Map((orgs ?? []).map((org) => [org.id, org.name])), [orgs]);
  const orgOfSite = useMemo(
    () => new Map(allOrgs ? (current ?? []).map((site) => [site.id, orgNames.get(site.orgId)]) : []),
    [allOrgs, current, orgNames],
  );
  const sites = useMemo(
    () =>
      current?.map(({ id, name }) => {
        const org = orgOfSite.get(id);
        return { id, name: org ? `${name} (${org})` : name };
      }),
    [current, orgOfSite],
  );
  return {
    sites,
    orgNameOf: useCallback((siteId) => (siteId === null ? undefined : orgOfSite.get(siteId)), [orgOfSite]),
    failed: current === null,
    retry: useCallback(() => setAttempt((n) => n + 1), []),
  };
}

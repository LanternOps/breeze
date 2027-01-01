import { useEffect, useMemo, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { getJwtClaims } from '../../lib/authScope';
import type { IntegrationProvider } from './providerBranding';

export interface ReadinessCheck {
  key: string;
  label: string;
  ok: boolean;
  detail?: string;
  fixHref?: string;
}

export interface EdrReadiness {
  status: 'loading' | 'ready' | 'incomplete' | 'unknown';
  checks: ReadinessCheck[];
  mappedOrgCount?: number;
}

/** The first failing check, if any. Derived from `checks` rather than stored so
 *  a 'ready' readiness can never carry a gap (single source of truth). */
export function firstGap(readiness: EdrReadiness): ReadinessCheck | undefined {
  return readiness.checks.find((c) => !c.ok);
}

const LOADING: EdrReadiness = { status: 'loading', checks: [] };
const UNKNOWN: EdrReadiness = { status: 'unknown', checks: [] };
const INTEGRATIONS_FIX = '/integrations';
const HUNTRESS_FIX = '/integrations#huntress';
const SOFTWARE_FIX = '/software';

function finalize(checks: ReadinessCheck[], mappedOrgCount?: number): EdrReadiness {
  return {
    status: checks.some((c) => !c.ok) ? 'incomplete' : 'ready',
    checks,
    mappedOrgCount,
  };
}

/** Organizations with at least one Huntress organization mapped to them; null when that cannot be read. */
async function readHuntressMappedOrgs(): Promise<number | null> {
  try {
    // The connection is partner-wide, so the count does not follow the header.
    const res = await fetchWithAuth('/huntress/organizations', { orgIdOverride: null });
    if (!res.ok) {
      console.warn(`[edr-readiness] huntress organizations fetch failed: ${res.status}`);
      return null;
    }
    const json = (await res.json()) as { data?: Array<{ mappedOrgId?: string | null }> };
    if (!Array.isArray(json.data)) return null;
    return new Set(json.data.map((row) => row.mappedOrgId).filter(Boolean)).size;
  } catch (err) {
    console.warn('[edr-readiness] huntress organizations fetch failed:', err);
    return null;
  }
}

async function fetchHuntress(): Promise<EdrReadiness> {
  const res = await fetchWithAuth('/huntress/integration');
  if (!res.ok) {
    // Advisory badge only — degrade to 'unknown', but leave a breadcrumb so a
    // persistent readiness outage isn't completely silent for maintainers.
    console.warn(`[edr-readiness] huntress status fetch failed: ${res.status}`);
    return UNKNOWN;
  }
  const json = (await res.json()) as {
    data?: { isActive?: boolean; hasAccountKey?: boolean } | null;
  };
  const data = json.data ?? null;
  const connected = !!data && data.isActive === true;
  const accountKey = !!data?.hasAccountKey;
  const checks: ReadinessCheck[] = [
    { key: 'connected', label: 'Integration connected', ok: connected, fixHref: HUNTRESS_FIX },
    {
      key: 'accountKey',
      label: 'Account key configured',
      ok: accountKey,
      detail: accountKey ? undefined : 'Add your Huntress account key in Integrations',
      fixHref: HUNTRESS_FIX,
    },
  ];
  // An organization user is sent the connection only when the organization is
  // mapped, and the list of all mappings answers the partner only.
  if (connected && getJwtClaims().scope === 'organization') return finalize(checks);
  // `lastSyncOrgs` counts what the last sync found at Huntress, mapped or not.
  const mappedOrgCount = connected ? await readHuntressMappedOrgs() : null;
  if (mappedOrgCount === null) {
    // Without the count "ready" cannot be said; a gap that is known still is one.
    return connected && accountKey ? UNKNOWN : finalize(checks);
  }
  checks.push({
    key: 'orgsMapped',
    label: 'Organizations mapped',
    ok: mappedOrgCount > 0,
    detail: `${mappedOrgCount} org${mappedOrgCount === 1 ? '' : 's'} mapped`,
    fixHref: HUNTRESS_FIX,
  });
  return finalize(checks, mappedOrgCount);
}

async function fetchSentinelOne(s1VersionCount: number): Promise<EdrReadiness> {
  // GET /s1/integration (mounts at /s1) currently returns `isActive` but NOT a
  // site-token boolean — the S1 site token is a per-org secret in
  // s1_org_mappings, not surfaced here today. We consume `hasSiteToken` if the
  // endpoint ever adds it (third check below); while it's absent we degrade to
  // connected + installer-uploaded rather than inventing a signal.
  let connected: boolean | undefined;
  let hasSiteToken: boolean | undefined;
  try {
    const res = await fetchWithAuth('/s1/integration');
    if (res.ok) {
      const json = (await res.json()) as {
        data?: { isActive?: boolean; hasSiteToken?: boolean } | null;
      };
      const data = json.data ?? null;
      connected = !!data && data.isActive === true;
      hasSiteToken = typeof data?.hasSiteToken === 'boolean' ? data.hasSiteToken : undefined;
    }
  } catch (err) {
    console.warn('[edr-readiness] sentinelone status fetch failed:', err);
    /* fall through to the version-only readiness below */
  }

  const installerUploaded = s1VersionCount >= 1;
  const checks: ReadinessCheck[] = [];
  if (connected !== undefined) {
    checks.push({ key: 'connected', label: 'Integration connected', ok: connected, fixHref: INTEGRATIONS_FIX });
  }
  checks.push({
    key: 'installerUploaded',
    label: installerUploaded ? 'Installer uploaded' : 'Upload the installer',
    ok: installerUploaded,
    detail: installerUploaded ? undefined : 'Upload the SentinelOne installer (Versions tab)',
    fixHref: SOFTWARE_FIX,
  });
  if (hasSiteToken !== undefined) {
    checks.push({
      key: 'siteToken',
      label: 'Site token configured',
      ok: hasSiteToken,
      detail: hasSiteToken ? undefined : 'Connect SentinelOne so the site token syncs',
      fixHref: INTEGRATIONS_FIX,
    });
  }
  // If we couldn't read the integration at all and the installer is present, we
  // can't prove readiness — report unknown so Deploy defers to the server.
  if (connected === undefined && installerUploaded) return UNKNOWN;
  return finalize(checks);
}

export function useEdrReadiness(
  providers: IntegrationProvider[],
  opts?: { s1VersionCount?: number },
): Record<IntegrationProvider, EdrReadiness> {
  const s1VersionCount = opts?.s1VersionCount ?? 0;
  const key = useMemo(
    () => `${Array.from(new Set(providers)).sort().join(',')}|${s1VersionCount}`,
    [providers, s1VersionCount],
  );
  const [map, setMap] = useState<Record<IntegrationProvider, EdrReadiness>>({
    huntress: LOADING,
    sentinelone: LOADING,
  });

  useEffect(() => {
    let cancelled = false;
    const [provPart] = key.split('|');
    const wanted = provPart ? (provPart.split(',') as IntegrationProvider[]) : [];

    if (wanted.includes('huntress')) {
      setMap((m) => ({ ...m, huntress: LOADING }));
      fetchHuntress()
        .then((r) => { if (!cancelled) setMap((m) => ({ ...m, huntress: r })); })
        .catch(() => { if (!cancelled) setMap((m) => ({ ...m, huntress: UNKNOWN })); });
    }
    if (wanted.includes('sentinelone')) {
      setMap((m) => ({ ...m, sentinelone: LOADING }));
      fetchSentinelOne(s1VersionCount)
        .then((r) => { if (!cancelled) setMap((m) => ({ ...m, sentinelone: r })); })
        .catch(() => { if (!cancelled) setMap((m) => ({ ...m, sentinelone: UNKNOWN })); });
    }
    return () => { cancelled = true; };
  }, [key, s1VersionCount]);

  return map;
}

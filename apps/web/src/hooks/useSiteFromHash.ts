import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createCancellableRequest } from '@/lib/cancellableRequest';
import { useHashState } from '@/lib/useHashState';
import { applyOrgSwitch, consumeSwitchToast, keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { navigateTo } from '@/lib/navigation';
import { replaceUrl } from '@/lib/replaceUrl';
import { confirmLeave } from '@/lib/unsavedWork';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

/** The site a destination's hash names, once `GET /orgs/sites/:id` has answered. */
export interface ResolvedSite {
  id: string;
  name: string;
  orgId: string;
}

/**
 * Where a site key in a destination's hash stands. Only `none` and `resolved`
 * let the page read rows; every other state holds them.
 */
export type SiteScope =
  /** First render, before the hash is read (it never reaches the server): hold reads. */
  | { status: 'reading' }
  /** The hash names no site: the page reads its ordinary, unfiltered list. */
  | { status: 'none' }
  /** The site is being resolved, or the switch to its organization is being decided. */
  | { status: 'pending'; siteId: string }
  | { status: 'resolved'; siteId: string; site: ResolvedSite }
  | { status: 'forbidden'; siteId: string }
  | { status: 'notFound'; siteId: string }
  | { status: 'error'; siteId: string }
  /** The header shows an organization that does not own the site. `orgName` is null for All organizations. */
  | { status: 'mismatch'; siteId: string; site: ResolvedSite; orgName: string | null };

export interface SiteFromHashOptions {
  /** The page's own parser: the site key in the hash (no leading `#`), or null when there is none. */
  parse: (hash: string) => string | null;
  /** The page's hash with the site removed (no leading `#`). */
  withoutSite: (hash: string) => string;
  /**
   * The part of a site-carrying hash that survives an organization switch made
   * in the header (no leading `#`). Without it the switch drops the hash, as
   * it does on every page that does not opt in.
   */
  keepAcrossOrgSwitch?: (hash: string) => string | null;
  /** Asks `keepAcrossOrgSwitch` also for a hash that names no site: a page has one kept hash, and this hook owns it. */
  keepWithoutSite?: boolean;
}

export interface SiteFromHash {
  scope: SiteScope;
  /** True only for `none` and `resolved`: the page may read rows. */
  canRead: boolean;
  /** The site to filter by, only once resolved under its own organization. */
  siteId: string | undefined;
  /** Drop the site: pushes the hash without it, so Back restores it. */
  remove: () => void;
  /** Ask again after a failed lookup. */
  retry: () => void;
}

type Lookup = { siteId: string; result: 'loading' | 'forbidden' | 'notFound' | 'error' | ResolvedSite };

/**
 * Set when the header switcher keeps this page's site hash across a switch
 * (it asks the kept-hash provider only for a switch it makes in place). The
 * page island then remounts with the site still in the hash; the remount must
 * not switch back to the site's organization, because the user just chose
 * another one. Consumed by the next mount that holds the same site.
 */
let keptByUserSwitch: string | null = null;

function toResolvedSite(body: unknown): ResolvedSite | null {
  if (!body || typeof body !== 'object') return null;
  const { id, name, orgId } = body as Record<string, unknown>;
  if (typeof id !== 'string' || typeof orgId !== 'string' || typeof name !== 'string') return null;
  return { id, name, orgId };
}

function currentHash(): string {
  return window.location.hash.replace(/^#/, '');
}

/**
 * Resolve a site key in a destination's URL hash before the page reads
 * anything (spec 2026-12-19 §4.4, #14519).
 *
 * The site is read with `GET /orgs/sites/:id`, which checks organization
 * access and the caller's site allowlist. When the header shows another
 * organization, or All organizations, the hook switches to the site's
 * organization through `applyOrgSwitch` with the same toast as an `?orgId=`
 * link (`useOrgIdParamSwitch`), and stays on the page: no navigation, so the
 * hash and its site survive. A 403, a 404 or a non-uuid key, and a failed
 * lookup each hold every read until the user removes the site; the key is
 * never dropped in favour of the unfiltered list.
 *
 * The user's own switch wins. One made while the lookup is pending cancels the
 * hook's switch; one made after arrival leaves the site in the hash and shows
 * `mismatch` with no rows. A switch from the header keeps the site in the hash
 * (`keepAcrossOrgSwitch`) for the same reason.
 *
 * A site key wins over a conflicting `?orgId=`: it names exactly one
 * organization, and the param is removed from the address.
 */
export function useSiteFromHash(options: SiteFromHashOptions): SiteFromHash {
  const { t } = useTranslation('common');
  const latest = useRef(options);
  latest.current = options;

  // undefined until the hash is read (post-mount, SSR-safe); null when it names no site.
  const [hashSite] = useHashState<string | null | undefined>(undefined, (hash) => latest.current.parse(hash) ?? null);

  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const allOrgs = useOrgStore((s) => s.allOrgs);
  const organizations = useOrgStore((s) => s.organizations);
  const organizationsLoaded = useOrgStore((s) => s.organizationsLoaded);
  const orgListError = useOrgStore((s) => s.error);
  const orgListSettled = organizationsLoaded || orgListError !== null;
  // null while the store has neither an organization nor the All-organizations intent (fresh session).
  const orgKey = currentOrgId ?? (allOrgs ? 'all' : null);

  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The site whose switch has been decided: no further automatic switch for it.
  const [decided, setDecided] = useState<string | null>(null);
  const ourSwitchTarget = useRef<string | null>(null);
  const seenOrgKey = useRef<string | null | undefined>(undefined);

  // Keep the site in the hash when the header switches organization in place.
  useEffect(
    () =>
      keepHashAcrossOrgSwitch(() => {
        const hash = currentHash();
        const site = latest.current.parse(hash);
        const kept = site || latest.current.keepWithoutSite ? (latest.current.keepAcrossOrgSwitch?.(hash) ?? null) : null;
        // A page may let the site go: then no mount holds it, and a later link to it is an ordinary arrival.
        if (site && kept && latest.current.parse(kept.replace(/^#/, '')) === site) keptByUserSwitch = site;
        return kept;
      }),
    [],
  );

  // Resolve the site.
  useEffect(() => {
    if (typeof hashSite !== 'string' || !isOrgIdForHash(hashSite)) return;
    if (keptByUserSwitch === hashSite) {
      keptByUserSwitch = null;
      setDecided(hashSite);
    }
    const request = createCancellableRequest();
    setLookup({ siteId: hashSite, result: 'loading' });
    const settle = (result: Lookup['result']) => {
      if (!request.cancelled) setLookup({ siteId: hashSite, result });
    };
    // Never scoped to the header's organization: the site names its own.
    fetchWithAuth(`/orgs/sites/${hashSite}`, { orgIdOverride: null, signal: request.signal })
      .then(async (res) => {
        if (res.status === 403) return settle('forbidden');
        if (res.status === 404) return settle('notFound');
        if (!res.ok) {
          console.error('[useSiteFromHash] site lookup failed with HTTP', res.status);
          return settle('error');
        }
        const site = toResolvedSite(await res.json());
        if (!site || site.id !== hashSite) {
          console.error('[useSiteFromHash] unexpected site response shape');
          return settle('error');
        }
        settle(site);
      })
      .catch((err) => {
        if (request.cancelled) return;
        console.error('[useSiteFromHash] site lookup failed', err);
        settle('error');
      })
      .finally(request.settle);
    return () => {
      request.cancel();
      // A later return to this key (Back) resolves it again rather than reusing this answer.
      setLookup(null);
    };
  }, [hashSite, attempt]);

  // A change of organization that this hook did not make is the user's: it cancels any pending switch.
  useEffect(() => {
    // Before the org list settles, a change is the store choosing its first organization.
    if (!orgListSettled || orgKey === null) return;
    const previous = seenOrgKey.current;
    seenOrgKey.current = orgKey;
    if (previous === undefined || previous === orgKey) return;
    if (ourSwitchTarget.current === orgKey) {
      ourSwitchTarget.current = null;
      return;
    }
    if (typeof hashSite === 'string') setDecided(hashSite);
  }, [orgKey, orgListSettled, hashSite]);

  const site = typeof hashSite === 'string' && lookup?.siteId === hashSite && typeof lookup.result === 'object' ? lookup.result : null;

  // Arrival: switch the header to the site's organization, once.
  useEffect(() => {
    if (!site || decided === site.id) return;
    if (site.orgId !== currentOrgId && !orgListSettled) return; // wait for the switcher's list
    setDecided(site.id);

    const url = new URL(window.location.href);
    if (url.searchParams.has('orgId')) {
      url.searchParams.delete('orgId');
      replaceUrl(`${url.pathname}${url.search}${url.hash}`);
    }
    if (site.orgId === currentOrgId) return;
    const target = organizations.find((o) => o.id === site.orgId);
    if (!target) return; // the switcher does not offer it: shown as a mismatch, no rows
    // Nothing navigates below, so nothing else asks. Whoever stays with unsaved work sees the mismatch.
    if (!confirmLeave()) return;
    ourSwitchTarget.current = target.id;
    // "Switch and stay": the destination is this URL with its hash, so nothing navigates.
    const here = `${url.pathname}${url.search}${url.hash}`;
    applyOrgSwitch(target.id, t('layout.org.toast.switched', { name: target.name }), here).catch((err) => {
      // The selection moved before the failure, so the page still reads under the site's
      // organization; drop the stashed "Switched to" toast so it cannot surface later, out of context.
      consumeSwitchToast();
      console.error('[useSiteFromHash] organization switch failed', err);
    });
  }, [site, decided, currentOrgId, orgListSettled, organizations, t]);

  const remove = useCallback(() => {
    const next = latest.current.withoutSite(currentHash());
    navigateTo(`${window.location.pathname}${window.location.search}#${next}`).catch((err) => {
      console.error('[useSiteFromHash] removing the site from the hash failed', err);
    });
  }, []);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  let scope: SiteScope;
  if (hashSite === undefined) scope = { status: 'reading' };
  else if (hashSite === null) scope = { status: 'none' };
  else if (!isOrgIdForHash(hashSite)) scope = { status: 'notFound', siteId: hashSite };
  else if (lookup?.siteId !== hashSite || lookup.result === 'loading') scope = { status: 'pending', siteId: hashSite };
  else if (typeof lookup.result === 'string') scope = { status: lookup.result, siteId: hashSite };
  else if (lookup.result.orgId === currentOrgId) scope = { status: 'resolved', siteId: hashSite, site: lookup.result };
  else if (decided !== hashSite) scope = { status: 'pending', siteId: hashSite };
  else {
    const orgName = currentOrgId ? (organizations.find((o) => o.id === currentOrgId)?.name ?? null) : null;
    scope = { status: 'mismatch', siteId: hashSite, site: lookup.result, orgName };
  }

  return {
    scope,
    canRead: scope.status === 'none' || scope.status === 'resolved',
    siteId: scope.status === 'resolved' ? scope.siteId : undefined,
    remove,
    retry,
  };
}

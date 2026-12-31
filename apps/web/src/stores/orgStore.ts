import type { ResolvedEnrollmentDefaults } from '@breeze/shared';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { fetchWithAuth, registerOrgIdProvider } from './auth';
import { registerLogoutHook } from './logoutHooks';
import { isGlobalScopeRoute } from '../lib/routeScope';
import { orgScopeChanged } from '../lib/orgScopeStamp';
import { fetchAllOrganizations } from '../lib/fetchAllOrganizations';
import { fetchAllPages } from '../lib/fetchAllPages';
import { sortByDisplayName } from '../lib/sortByDisplayName';

export interface Partner {
  id: string;
  name: string;
  status: 'active' | 'inactive' | 'suspended';
  createdAt: string;
}

export interface Organization {
  id: string;
  partnerId: string;
  name: string;
  /**
   * Mirrors the API's organization status enum (`orgStatusEnum`,
   * `apps/api/src/db/schema/orgs.ts`). `inactive` was never one of its values
   * — that spelling belongs to SSO providers, and to the (also drifted)
   * `Partner.status` union above — while `churned` and `offboarding` were
   * missing. Lifecycle branches keyed off this type therefore type-checked
   * against states the server can never send, and failed to compile against
   * the ones it does (#5075 W01).
   */
  status: 'active' | 'trial' | 'suspended' | 'churned' | 'offboarding' | 'merging' | 'archived' | 'purging';
  trialEndsAt?: string;
  /** ISO 4217 billing currency (wave 1, `organizations.currency_code`). Present on
   *  the partner/system-scope list (full row); the org-scoped projection of
   *  GET /orgs/organizations omits it, hence optional. */
  currencyCode?: string;
  /** Billing address — present on the partner/system-scope list only, like
   *  `currencyCode`. Read by the org switcher's pane via `formatAddress`. */
  billingAddressLine1?: string | null;
  billingAddressLine2?: string | null;
  billingAddressCity?: string | null;
  billingAddressRegion?: string | null;
  billingAddressPostalCode?: string | null;
  billingAddressCountry?: string | null;
  createdAt: string;
}

export interface Site {
  id: string;
  orgId: string;
  name: string;
  address?: string;
  deviceCount: number;
  createdAt: string;
}

/**
 * Which service-desk/billing module a partner runs (#5075 W04).
 *
 * The web-side mirror of the API's `partners.service_management_mode` and of
 * `partners_service_management_mode_chk`. Declared here, in the store that owns
 * the runtime value, so there is exactly ONE definition — `orgRecordTabs.ts`
 * re-exports this type rather than declaring a second copy that could drift.
 */
export type ServiceManagementMode = 'native' | 'external' | 'off';

/** How many switched-to orgs the switcher's Recent group remembers. */
export const MAX_RECENT_ORGS = 3;

/** Mirrors the CHECK constraint. Used to sanitise a persisted value on rehydrate. */
export const SERVICE_MANAGEMENT_MODES: readonly ServiceManagementMode[] = ['native', 'external', 'off'];

interface OrgState {
  currentPartnerId: string | null;
  currentOrgId: string | null;
  /**
   * True when the user has *explicitly* chosen the All-orgs scope via the
   * scope pill (currentOrgId is null on purpose), as opposed to the transient
   * null of a fresh session before the first org is auto-selected. This flag is
   * the difference: it suppresses the auto-select-first-org fallback in
   * `fetchOrganizations` so the All-orgs choice survives the post-switch reload
   * instead of silently snapping back to the first org.
   */
  allOrgs: boolean;
  /**
   * The last *concrete* org the user had selected. Lets the "Current" pill
   * button return to where they were when leaving All-orgs scope, instead of
   * arbitrarily jumping to the first org in the list.
   */
  lastOrgId: string | null;
  partners: Partner[];
  organizations: Organization[];
  sites: Site[];
  /**
   * The current org's resolved enrollment defaults (TTL, device count, partner
   * TTL cap), delivered on the GET /orgs/sites response rather than by a
   * dedicated fetch — the Add Device modal is on the device-add hot path and
   * already waits on that request (#2776). Null until the first sites fetch for
   * the selected org resolves, or when the API soft-failed the settings read;
   * consumers must fall back to the shared product defaults.
   */
  enrollmentDefaults: ResolvedEnrollmentDefaults | null;
  isLoading: boolean;
  error: string | null;
  /**
   * How the last read of the organizations ended without them: `denied` is a
   * refusal (403), which reading again cannot help. It stays until a read
   * succeeds, also while a new one runs, and unlike `error` it is never set or
   * cleared by the reads of partners and sites.
   */
  organizationsFailure: 'denied' | 'failed' | null;
  /**
   * Flips true the first time `fetchOrganizations` completes successfully this
   * session (never persisted — resets each load). Lets consumers tell "the org
   * list hasn't loaded yet" apart from "it loaded and this partner has zero
   * orgs": both leave currentOrgId null with allOrgs false, but the first is a
   * transient skeleton state and the second is terminal. See `useOrgScope`.
   */
  organizationsLoaded: boolean;
  /**
   * Which service-desk/billing module the current partner runs (#5075 W04).
   * Persisted so the sidebar renders the right sections on the very first paint
   * after a reload, before the shell's read resolves (`/orgs/partners/me` for
   * partner users, `/users/me` for organization users) —
   * without it, a partner running `off` sees Service Desk and Billing flash in
   * and then vanish on every navigation.
   *
   * Defaults to `native` and FAILS OPEN: a failed mode fetch leaves whatever is
   * here untouched rather than hiding a module the partner pays for. This is a
   * product module switch, not authorization — the API re-checks everything.
   */
  serviceManagementMode: ServiceManagementMode;
  /**
   * The partner `serviceManagementMode` was learned for, persisted with it: a
   * session can end without a sign-out, and another tab can sign in as someone
   * else, so the value alone does not say whose it is. Null when unknown (a
   * state from before this field, or after a sign-out).
   */
  serviceManagementPartnerId: string | null;

  // Actions
  setPartner: (partnerId: string) => void;
  /** Seed currentPartnerId WITHOUT resetting the org context. For "we just
   * learned which partner this session belongs to" (JWT claims, first partner
   * fetch) — as opposed to setPartner's real partner switch, whose reset +
   * auto-select silently snaps the user to the first org. */
  adoptPartnerId: (partnerId: string) => void;
  /** Select a concrete organization (fetches its sites). */
  selectOrganization: (orgId: string) => void;
  /** Enter the explicit All-organizations (fleet) scope. */
  selectAllOrgs: () => void;
  /** Clear the selection WITHOUT asserting fleet intent — currentOrgId → null,
   * allOrgs → false (the transient/unresolved shape). For the vanished-org
   * path, not user-initiated. */
  resetSelection: () => void;
  /** Thin delegator kept for existing call sites: a non-empty orgId selects
   * that org, '' or null enters fleet view. Prefer the explicit
   * `selectOrganization` / `selectAllOrgs` in new code. */
  setOrganization: (orgId: string | null) => void;
  fetchPartners: () => Promise<void>;
  fetchOrganizations: () => Promise<void>;
  fetchSites: () => Promise<void>;
  clearOrgContext: () => void;
  /** Adopt the partner's stored Service Management mode (the Sidebar, from the read for the user's scope).
   *  Without `partnerId` the partner it belongs to stays the known one. */
  setServiceManagementMode: (mode: ServiceManagementMode, partnerId?: string | null) => void;
  /** The session's partner is known: a mode learned for another partner starts again at `native`.
   *  A mode with no known partner is taken as this partner's. */
  adoptServiceManagementPartner: (partnerId: string) => void;
  /** Last switched-to orgs, newest first (max MAX_RECENT_ORGS). Written only by `applyOrgSwitch`. */
  recentOrgIds: string[];
  recordRecentOrg: (orgId: string) => void;
}

export const useOrgStore = create<OrgState>()(
  persist(
    (set, get) => ({
      currentPartnerId: null,
      currentOrgId: null,
      allOrgs: false,
      lastOrgId: null,
      partners: [],
      organizations: [],
      sites: [],
      enrollmentDefaults: null,
      isLoading: false,
      error: null,
      organizationsFailure: null,
      organizationsLoaded: false,
      serviceManagementMode: 'native',
      serviceManagementPartnerId: null,
      recentOrgIds: [],

      setPartner: (partnerId) => {
        set({
          currentPartnerId: partnerId,
          currentOrgId: null,
          // Switching partner resets to the default scope so the new partner's
          // first org gets auto-selected rather than landing in All-orgs.
          allOrgs: false,
          organizations: [],
          // The new partner's org list hasn't loaded yet — back to the
          // "loading" shape until the refetch below resolves.
          organizationsLoaded: false,
          sites: [],
          enrollmentDefaults: null,
          recentOrgIds: []
        });
        // Fetch organizations for the new partner
        get().fetchOrganizations();
      },

      adoptPartnerId: (partnerId) => {
        set({ currentPartnerId: partnerId });
      },

      selectOrganization: (orgId) => {
        set({
          currentOrgId: orgId,
          sites: [],
          // Belongs to the org we just left — never show one org's cap while
          // minting a link for another.
          enrollmentDefaults: null,
          allOrgs: false,
          // Remember the concrete org so the "Current" pill can return to it.
          lastOrgId: orgId
        });
        get().fetchSites();
      },

      selectAllOrgs: () => {
        set({ currentOrgId: null, sites: [], enrollmentDefaults: null, allOrgs: true });
      },

      resetSelection: () => {
        // Clear WITHOUT asserting fleet intent: currentOrgId null + allOrgs
        // false is the transient/unresolved shape, distinct from an explicit
        // All-orgs choice.
        set({ currentOrgId: null, sites: [], enrollmentDefaults: null, allOrgs: false });
      },

      setOrganization: (orgId) => {
        // Falsy ('' or null) clears the selection entirely → explicit All-orgs.
        if (orgId) get().selectOrganization(orgId);
        else get().selectAllOrgs();
      },

      fetchPartners: async () => {
        set({ isLoading: true, error: null });
        try {
          const response = await fetchWithAuth('/orgs/partners');
          if (!response.ok) {
            throw new Error('Failed to fetch partners');
          }
          const data = await response.json();
          const partners = Array.isArray(data?.data)
            ? data.data
            : Array.isArray(data?.partners)
              ? data.partners
              : Array.isArray(data)
                ? data
                : [];
          set({
            partners,
            isLoading: false
          });

          // Auto-select first partner if none selected or cached partner no longer exists
          const { currentPartnerId } = get();
          const cachedPartnerExists = currentPartnerId && partners.some((p: Partner) => p.id === currentPartnerId);
          if (!currentPartnerId && partners.length > 0) {
            // First resolution of the partner id (typical single-partner login):
            // adopt it WITHOUT the setPartner reset. setPartner clears the org
            // selection and the allOrgs intent, and the subsequent auto-select
            // then snaps the user to the first org — so any page that fetched
            // partners (e.g. /settings/partner) silently hijacked whatever
            // context the user had chosen.
            get().adoptPartnerId(partners[0].id);
            get().fetchOrganizations();
          } else if (currentPartnerId && !cachedPartnerExists) {
            // The cached partner genuinely vanished — a real context change, so
            // the full reset (or clear when nothing to select) is correct.
            if (partners.length > 0) {
              get().setPartner(partners[0].id);
            } else {
              get().clearOrgContext();
            }
          }
        } catch (error) {
          set({
            error: error instanceof Error ? error.message : 'Failed to fetch partners',
            isLoading: false
          });
        }
      },

      fetchOrganizations: async () => {
        const { currentPartnerId } = get();

        set({ isLoading: true, error: null });
        let denied = false;
        try {
          // Walk every page (#3446): the server clamps limit to 100, so a
          // single request truncates past-100 tenants. This store feeds the
          // org switcher — a truncated list makes orgs past the first page
          // unswitchable-to, and its search only filters what was loaded.
          const organizations = await fetchAllOrganizations<Organization>(async (page, limit) => {
            const partnerParam = currentPartnerId ? `&partnerId=${currentPartnerId}` : '';
            const response = await fetchWithAuth(
              `/orgs/organizations?page=${page}&limit=${limit}${partnerParam}`
            );
            if (!response.ok) {
              denied = response.status === 403;
              throw new Error('Failed to fetch organizations');
            }
            return response.json();
          });
          if (organizations === null) {
            set({ isLoading: false });
            return;
          }
          set({
            organizations,
            isLoading: false,
            organizationsFailure: null,
            // The list has now resolved for this session; a still-null org from
            // here on means "zero orgs", not "not loaded yet".
            organizationsLoaded: true
          });

          // Auto-select first organization if none selected or cached org no
          // longer exists — UNLESS the user explicitly chose All-orgs scope, in
          // which case currentOrgId is null on purpose and must stay that way
          // (otherwise the post-switch reload snaps back to the first org).
          const { currentOrgId, allOrgs } = get();
          const cachedOrgExists = currentOrgId && organizations.some((o: Organization) => o.id === currentOrgId);
          if (!allOrgs && (!currentOrgId || !cachedOrgExists) && organizations.length > 0) {
            get().selectOrganization(organizations[0].id);
          } else if (currentOrgId && !cachedOrgExists) {
            // Cached org vanished with nothing to auto-select. Reset to the
            // unresolved shape (allOrgs stays false) so we don't persist a
            // contradictory null that reads as an explicit All-orgs choice.
            get().resetSelection();
          }
        } catch (error) {
          set({
            error: error instanceof Error ? error.message : 'Failed to fetch organizations',
            organizationsFailure: denied ? 'denied' : 'failed',
            isLoading: false
          });
        }
      },

      fetchSites: async () => {
        const { currentOrgId } = get();
        if (!currentOrgId) {
          set({ sites: [], enrollmentDefaults: null });
          return;
        }

        set({ isLoading: true, error: null });
        try {
          // `includeEnrollmentDefaults=1` opts this ONE caller into the extra
          // org⋈partner settings read (#2776). It is opt-in because that read
          // takes a second pooled connection while this request holds the
          // first, and GET /orgs/sites is called from several places — see the
          // pool-exhaustion note at the route. This store is the only consumer
          // of `enrollmentDefaults`, so it is the only caller that asks.
          // #2776: the API rides the org's resolved enrollment defaults along
          // on the FIRST page's response body. Captured via closure since
          // `fetchAllPages` only hands back the flattened site list.
          let rawEnrollmentDefaults: ResolvedEnrollmentDefaults | null | undefined;
          const sites = await fetchAllPages<Site>(async (page, limit) => {
            // Only page 1 asks for the defaults: the flag costs a second
            // pooled connection per request, and pages 2+ would pay it to have
            // the answer discarded below.
            const defaultsParam = page === 1 ? '&includeEnrollmentDefaults=1' : '';
            const response = await fetchWithAuth(
              `/orgs/sites?organizationId=${currentOrgId}${defaultsParam}&page=${page}&limit=${limit}`,
            );
            if (!response.ok) {
              throw new Error('Failed to fetch sites');
            }
            const body = await response.json();
            if (page === 1) {
              rawEnrollmentDefaults = body?.enrollmentDefaults;
            }
            return body;
          }, { aliasKeys: ['sites'] }) ?? [];
          // The server orders by created_at,id, never by name (G2-2, #6459) —
          // this fetch bypasses fetchAllSites (it needs the enrollmentDefaults
          // side channel above), so it must sort independently rather than
          // inherit the shared helper's sort.
          const sortedSites = sortByDisplayName(sites);
          // Absent when the settings read soft-failed server side — keep the
          // previous value rather than blanking a good one.
          const enrollmentDefaults = (rawEnrollmentDefaults ??
            get().enrollmentDefaults) as ResolvedEnrollmentDefaults | null;
          set({
            sites: sortedSites,
            enrollmentDefaults,
            isLoading: false
          });
        } catch (error) {
          set({
            error: error instanceof Error ? error.message : 'Failed to fetch sites',
            isLoading: false
          });
        }
      },

      clearOrgContext: () => {
        set({
          currentPartnerId: null,
          currentOrgId: null,
          // Reset the persisted scope fields too, or a logout→login as a
          // different user inherits the prior user's All-orgs choice / stale
          // lastOrgId (both are persisted).
          allOrgs: false,
          lastOrgId: null,
          partners: [],
          organizations: [],
          organizationsLoaded: false,
          organizationsFailure: null,
          sites: [],
          enrollmentDefaults: null,
          error: null,
          // Persisted, so reset it for the same reason allOrgs/lastOrgId above
          // are reset: a logout→login as a DIFFERENT partner would otherwise
          // inherit the prior partner's module choice until the Sidebar's
          // /orgs/partners/me fetch resolves.
          serviceManagementMode: 'native',
          serviceManagementPartnerId: null,
          recentOrgIds: []
        });
      },

      setServiceManagementMode: (mode, partnerId) => {
        set({ serviceManagementMode: mode, ...(partnerId === undefined ? {} : { serviceManagementPartnerId: partnerId }) });
      },

      adoptServiceManagementPartner: (partnerId) => {
        const known = get().serviceManagementPartnerId;
        if (known === partnerId) return;
        set({ serviceManagementPartnerId: partnerId, ...(known === null ? {} : { serviceManagementMode: 'native' as const }) });
      },

      recordRecentOrg: (orgId) => {
        set((state) => ({
          recentOrgIds: [orgId, ...state.recentOrgIds.filter((id) => id !== orgId)].slice(0, MAX_RECENT_ORGS)
        }));
      }
    }),
    {
      name: 'breeze-org',
      // currentSiteId is intentionally no longer part of this state: the global
      // site selection only ever filtered data on Discovery; two enrollment
      // forms (AddDeviceModal, EnrollmentKeyManager) merely read it as a default
      // site. So site handling moved into the pages that support it, and
      // dropping it from partialize discards any stale persisted value.
      partialize: (state) => ({
        currentPartnerId: state.currentPartnerId,
        currentOrgId: state.currentOrgId,
        allOrgs: state.allOrgs,
        lastOrgId: state.lastOrgId,
        serviceManagementMode: state.serviceManagementMode,
        serviceManagementPartnerId: state.serviceManagementPartnerId,
        recentOrgIds: state.recentOrgIds
      }),
      // Normalize a contradictory persisted pair on rehydrate. A concrete org
      // selection wins over a stale allOrgs flag (an older schema or tampered
      // localStorage could persist both). useOrgScope's precedence rule papers
      // over this too, but only for hook consumers — fix it at the source so
      // raw `allOrgs` readers can't observe the contradiction either.
      merge: (persisted, current) => {
        const merged = { ...current, ...(persisted as Partial<OrgState> | undefined) };
        if (merged.currentOrgId && merged.allOrgs) merged.allOrgs = false;
        // A value written by a newer build (or hand-edited localStorage) must
        // not leave the sidebar gated on a mode nothing understands — fail open
        // to native, exactly as the API's getServiceManagementMode does.
        if (!SERVICE_MANAGEMENT_MODES.includes(merged.serviceManagementMode)) {
          merged.serviceManagementMode = 'native';
        }
        if (typeof merged.serviceManagementPartnerId !== 'string') merged.serviceManagementPartnerId = null;
        // Tampered / legacy value: coerce to a clean, capped array of strings.
        merged.recentOrgIds = Array.isArray(merged.recentOrgIds)
          ? [...new Set(merged.recentOrgIds.filter((x): x is string => typeof x === 'string' && x !== ''))].slice(0, MAX_RECENT_ORGS)
          : [];
        return merged;
      }
    }
  )
);

// Page-aware org scoping: on a global (catalog) route the selector does not
// apply, so inject no orgId; on a scoped route inject the selected org. The
// pathname is read at call time so it tracks Astro client-side navigation.
registerOrgIdProvider(() => {
  if (typeof window !== 'undefined' && isGlobalScopeRoute(window.location.pathname)) {
    return null;
  }
  return useOrgStore.getState().currentOrgId;
});

useOrgStore.subscribe((now, before) => {
  if (now.currentOrgId !== before.currentOrgId || now.currentPartnerId !== before.currentPartnerId || now.allOrgs !== before.allOrgs) orgScopeChanged();
});

// Sign-out does not reload the page, so the mode would stay in memory (and be
// written back) for the next person, who may belong to another partner.
registerLogoutHook(() => useOrgStore.getState().setServiceManagementMode('native', null));

// Helper to get current organization details
export function getCurrentOrganization(): Organization | null {
  const { currentOrgId, organizations } = useOrgStore.getState();
  if (!currentOrgId) return null;
  return organizations.find((org) => org.id === currentOrgId) || null;
}

// Helper to get current partner details
export function getCurrentPartner(): Partner | null {
  const { currentPartnerId, partners } = useOrgStore.getState();
  if (!currentPartnerId) return null;
  return partners.find((partner) => partner.id === currentPartnerId) || null;
}

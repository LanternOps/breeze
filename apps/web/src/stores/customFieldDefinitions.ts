// Custom field DEFINITION catalog (issue #6594): the device list column
// picker, the advanced filter's field dropdown, the filter chip labeler, and
// the device-group rule builder / card chips (via useDeviceFilterFields, #8843)
// all need to know which custom fields exist for the current org/partner
// scope. GET /custom-fields already returns exactly that, scoped correctly
// by the request's auth context (same endpoint DeviceInfoTab uses to render
// the device-detail "Custom fields" section) — this store just caches it so
// every consuming surface shares one fetch instead of each re-requesting.
import { create } from 'zustand';
import { fetchWithAuth } from './auth';
import { registerLogoutHook } from './logoutHooks';
import { optionsOrgOverride } from '../lib/deviceList/optionsOrg';

export interface CustomFieldDefinition {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  name: string;
  fieldKey: string;
  type: 'text' | 'number' | 'boolean' | 'dropdown' | 'date';
  options: {
    choices?: Array<{ label: string; value: string } | string>;
  } | null;
  required: boolean;
  defaultValue: unknown;
  deviceTypes: string[] | null;
}

function asDefinitionList(data: unknown): CustomFieldDefinition[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { data?: unknown }).data)
      ? (data as { data: unknown[] }).data
      : [];
  return rows.filter(
    (row): row is CustomFieldDefinition =>
      !!row && typeof row === 'object' && typeof (row as CustomFieldDefinition).fieldKey === 'string'
  );
}

export type CustomFieldDefinitionsStatus = 'idle' | 'loading' | 'loaded' | 'error';

/** The definitions of one organization, read for it whatever the switcher points at. */
export interface OrgCustomFieldDefinitions {
  definitions: CustomFieldDefinition[];
  status: Exclude<CustomFieldDefinitionsStatus, 'idle'>;
}

interface CustomFieldDefinitionsState {
  /** Read in the header org/partner scope (the organization switcher's). */
  definitions: CustomFieldDefinition[];
  status: CustomFieldDefinitionsStatus;
  fetchCustomFieldDefinitions: () => Promise<void>;
  /**
   * Read for one named organization (#14214): a device list pinned to an
   * organization other than the switcher's (an organization record's Devices
   * tab) offers that organization's fields. Under `EVERY_ORGANIZATION`: those of a
   * list over all organizations. Absent = not read yet.
   */
  byOrg: Record<string, OrgCustomFieldDefinitions>;
  fetchCustomFieldDefinitionsForOrg: (orgId: string) => Promise<void>;
}

// Bumped whenever the header org/partner scope changes so a response that was
// in flight for the previous scope is discarded instead of repopulating the cache (#8946).
let scopeGeneration = 0;
// The same for the per-organization reads, bumped only when they stop being
// valid: a partner change or a sign-out. An organization's fields do not
// depend on the organization switcher, so switching keeps them.
let orgReadsGeneration = 0;

export const useCustomFieldDefinitionsStore = create<CustomFieldDefinitionsState>()((set, get) => ({
  definitions: [],
  status: 'idle',
  fetchCustomFieldDefinitions: async () => {
    // Idempotent — every consuming surface calls this on mount; only the
    // first caller should hit the network.
    if (get().status === 'loading' || get().status === 'loaded') return;
    const generation = scopeGeneration;
    set({ status: 'loading' });
    try {
      const res = await fetchWithAuth('/custom-fields');
      if (generation !== scopeGeneration) return;
      if (!res.ok) {
        console.error(`Failed to fetch custom field definitions (HTTP ${res.status})`);
        set({ status: 'error' });
        return;
      }
      const body = await res.json();
      if (generation !== scopeGeneration) return;
      set({ definitions: asDefinitionList(body), status: 'loaded' });
    } catch (err) {
      if (generation !== scopeGeneration) return;
      console.error('Failed to load custom field definitions:', err);
      set({ status: 'error' });
    }
  },
  byOrg: {},
  fetchCustomFieldDefinitionsForOrg: async (orgId) => {
    const current = get().byOrg[orgId];
    if (current?.status === 'loading' || current?.status === 'loaded') return;
    const generation = orgReadsGeneration;
    const setEntry = (entry: OrgCustomFieldDefinitions) => {
      if (generation !== orgReadsGeneration) return;
      set((state) => ({ byOrg: { ...state.byOrg, [orgId]: entry } }));
    };
    setEntry({ definitions: current?.definitions ?? [], status: 'loading' });
    try {
      const res = await fetchWithAuth('/custom-fields', { orgIdOverride: optionsOrgOverride(orgId) });
      if (!res.ok) {
        if (generation === orgReadsGeneration) {
          console.error(`Failed to fetch custom field definitions for org ${orgId} (HTTP ${res.status})`);
        }
        setEntry({ definitions: [], status: 'error' });
        return;
      }
      const body = await res.json();
      setEntry({ definitions: asDefinitionList(body), status: 'loaded' });
    } catch (err) {
      if (generation === orgReadsGeneration) console.error(`Failed to load custom field definitions for org ${orgId}:`, err);
      setEntry({ definitions: [], status: 'error' });
    }
  },
}));

// GET /custom-fields is scoped by the header org/partner, so the cache is only
// valid for the scope it was fetched under. On any scope change, drop it and, if
// it had been in use, refetch for the new scope (#8946). orgStore is imported
// lazily (as aiStore does) so this store does not pull orgStore and its auth
// provider registration into every test/module that only needs definitions.
void import('./orgStore')
  .then(({ useOrgStore }) => {
    useOrgStore.subscribe((state, prev) => {
      if (
        state.currentOrgId === prev.currentOrgId &&
        state.currentPartnerId === prev.currentPartnerId &&
        state.allOrgs === prev.allOrgs
      ) {
        return;
      }
      scopeGeneration += 1;
      const wasInUse = useCustomFieldDefinitionsStore.getState().status !== 'idle';
      // Logout/reset clears the whole scope; don't fire an unauthenticated fetch then.
      const scopeResolved = !!(state.currentOrgId || state.currentPartnerId || state.allOrgs);
      // The per-organization reads (#14214) outlive an organization switch;
      // a partner change or a sign-out drops them, and a pinned list reads its
      // organization again (useListCustomFieldDefinitions).
      const dropOrgReads = !scopeResolved || state.currentPartnerId !== prev.currentPartnerId;
      if (dropOrgReads) orgReadsGeneration += 1;
      useCustomFieldDefinitionsStore.setState({
        definitions: [],
        status: 'idle',
        ...(dropOrgReads ? { byOrg: {} } : {}),
      });
      if (wasInUse && scopeResolved) void useCustomFieldDefinitionsStore.getState().fetchCustomFieldDefinitions();
    });
  })
  .catch((err) => {
    console.error('Failed to subscribe custom field definitions to org scope changes:', err);
  });

// Both caches belong to the signed-in user, not only to the organization
// scope: sign-out does not reload the page or reset the organization store,
// so the next user of the same partner can sign in with the switcher where the
// previous user left it. Any change of signed-in user (sign-out, an expired
// session, another user signing in) drops both caches and discards reads in
// flight; the next user's surfaces read again.
function dropForSignedInUserChange(): void {
  scopeGeneration += 1;
  orgReadsGeneration += 1;
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} });
}

// Sign-out runs the logout hooks synchronously, before local storage is
// cleared; this does not depend on the subscription below having attached.
registerLogoutHook(dropForSignedInUserChange);

// The auth identity covers the paths that do not run the logout hooks (an
// expired session) and a different user signing in over a session. Imported
// lazily, as orgStore is above. A test that mocks ./auth without the auth
// store simply has no identity to follow.
void import('./auth')
  .then((auth) => {
    if (!Object.keys(auth).includes('useAuthStore')) return;
    const { useAuthStore } = auth;
    let signedInUserId = useAuthStore.getState().user?.id ?? null;
    useAuthStore.subscribe((state) => {
      const next = state.user?.id ?? null;
      if (next === signedInUserId) return;
      signedInUserId = next;
      dropForSignedInUserChange();
    });
  })
  .catch((err) => {
    console.error('Failed to subscribe custom field definitions to the signed-in user:', err);
  });


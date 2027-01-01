/**
 * Custom field definitions do not outlive the signed-in user (#14214 follow-up).
 *
 * Sign-out does not reload the page and does not reset the organization
 * store, so a second user of the same partner can sign in on the same
 * document with the switcher unchanged. Neither the per-organization cache nor
 * the shared one may hand that user what the previous user read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth')>();
  // Only the request helper the store uses is stubbed; apiLogout, the auth
  // store and handleSessionExpired are the real ones.
  return { ...actual, fetchWithAuth: vi.fn() };
});
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { apiLogout, fetchWithAuth, handleSessionExpired, useAuthStore } from './auth';
import { useOrgStore } from './orgStore';
import { runLogoutHooks } from './logoutHooks';
import { useCustomFieldDefinitionsStore, type CustomFieldDefinition } from './customFieldDefinitions';

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_X = 'org-x';
const ORG_Y = 'org-y';

const def = (fieldKey: string): CustomFieldDefinition => ({
  id: `cf-${fieldKey}`,
  orgId: null,
  partnerId: 'p-1',
  name: fieldKey,
  fieldKey,
  type: 'text',
  options: null,
  required: false,
  defaultValue: null,
  deviceTypes: null,
});
const ok = (defs: CustomFieldDefinition[]) =>
  ({ ok: true, status: 200, json: async () => ({ data: defs }) }) as unknown as Response;
const overrideOf = (init: unknown) => (init as { orgIdOverride?: string } | undefined)?.orgIdOverride;

function signIn(id: string) {
  useAuthStore.getState().login(
    { id, email: `${id}@example.test`, name: id, permissions: [] } as never,
    { accessToken: `token-${id}`, expiresInSeconds: 900 } as never,
  );
}

/** User A (partner p-1, organizations X and Y) reads both caches. */
async function userAReadsEverything() {
  signIn('user-a');
  fetchMock.mockImplementation(async (_url, init) =>
    ok([def(overrideOf(init) === ORG_Y ? 'a_saw_y' : 'a_saw_shared')]),
  );
  const store = useCustomFieldDefinitionsStore.getState();
  await store.fetchCustomFieldDefinitionsForOrg(ORG_Y);
  await store.fetchCustomFieldDefinitions();
  expect(useCustomFieldDefinitionsStore.getState().byOrg[ORG_Y]?.definitions.map((d) => d.fieldKey)).toEqual(['a_saw_y']);
  expect(useCustomFieldDefinitionsStore.getState().definitions.map((d) => d.fieldKey)).toEqual(['a_saw_shared']);
}

function expectNothingOfUserA() {
  const state = useCustomFieldDefinitionsStore.getState();
  expect(state.byOrg[ORG_Y]).toBeUndefined();
  expect(Object.keys(state.byOrg)).toEqual([]);
  expect(state.definitions).toEqual([]);
  expect(state.status).toBe('idle');
}

/** User B (same partner, organization X only) reads; every read goes to the server. */
async function userBReadsFresh() {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ok([def('b_own')]));
  const store = useCustomFieldDefinitionsStore.getState();
  await store.fetchCustomFieldDefinitionsForOrg(ORG_Y);
  await store.fetchCustomFieldDefinitions();
  expect(fetchMock.mock.calls.map(([url, init]) => [url, overrideOf(init) ?? null])).toEqual([
    ['/custom-fields', ORG_Y],
    ['/custom-fields', null],
  ]);
  const state = useCustomFieldDefinitionsStore.getState();
  expect(state.byOrg[ORG_Y]?.definitions.map((d) => d.fieldKey)).toEqual(['b_own']);
  expect(state.definitions.map((d) => d.fieldKey)).toEqual(['b_own']);
}

beforeEach(async () => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  localStorage.clear();
  // apiLogout's POST /auth/logout.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })));
  // Let the store's lazy subscriptions attach.
  await new Promise((r) => setTimeout(r, 0));
  useAuthStore.getState().logout();
  // The switcher stays where user A left it, as it does across a sign-out.
  useOrgStore.setState({ currentOrgId: ORG_X, currentPartnerId: 'p-1', allOrgs: false });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('custom field definitions across a change of signed-in user', () => {
  it('sign-out drops both caches, and the next user of the same partner reads fresh', async () => {
    await userAReadsEverything();
    await apiLogout('user_request');
    expect(useOrgStore.getState().currentPartnerId).toBe('p-1');
    expectNothingOfUserA();
    signIn('user-b');
    expectNothingOfUserA();
    await userBReadsFresh();
  });

  it('the logout hooks alone drop both caches (sign-out runs them before anything else)', async () => {
    await userAReadsEverything();
    runLogoutHooks();
    expectNothingOfUserA();
  });

  it('a session that expires drops both caches too', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await userAReadsEverything();
    handleSessionExpired();
    expectNothingOfUserA();
    signIn('user-b');
    await userBReadsFresh();
    errorSpy.mockRestore();
  });

  it('a different user signing in over a session drops both caches', async () => {
    await userAReadsEverything();
    signIn('user-b');
    expectNothingOfUserA();
    await userBReadsFresh();
  });

  it('a read that was in flight when the user signed out writes nothing', async () => {
    signIn('user-a');
    let resolveY!: (r: Response) => void;
    let resolveShared!: (r: Response) => void;
    fetchMock.mockImplementation((_url, init) =>
      new Promise<Response>((r) => {
        if (overrideOf(init) === ORG_Y) resolveY = r;
        else resolveShared = r;
      }),
    );
    const store = useCustomFieldDefinitionsStore.getState();
    const readingY = store.fetchCustomFieldDefinitionsForOrg(ORG_Y);
    const readingShared = store.fetchCustomFieldDefinitions();
    await apiLogout('user_request');
    resolveY(ok([def('a_saw_y')]));
    resolveShared(ok([def('a_saw_shared')]));
    await Promise.all([readingY, readingShared]);
    expectNothingOfUserA();
  });

  it('a refresh of the same user keeps the caches', async () => {
    await userAReadsEverything();
    useAuthStore.getState().setUser({ id: 'user-a', email: 'user-a@example.test', name: 'A renamed', permissions: [] } as never);
    expect(useCustomFieldDefinitionsStore.getState().byOrg[ORG_Y]?.status).toBe('loaded');
    expect(useCustomFieldDefinitionsStore.getState().status).toBe('loaded');
  });
});

// Two customers behind the real `fetchWithAuth`, for the tests of Discovery and Monitoring with All
// organizations. It stands in for the network, so a test sees each request as it is sent, with an
// organization that `fetchWithAuth` or the header selection adds by itself.
import { vi } from 'vitest';
import type { NetworkAssetListRow, NetworkAssetSummary } from '@breeze/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { answerNetworkAssets, asset, BRANCH, HQ, ORG } from './networkAssetTestServer';

export { asset, BRANCH, HQ, ORG };
export const ORG_B = '22222222-2222-4222-8222-222222222222';
export const DEPOT = 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const ORGANIZATIONS = [{ id: ORG, name: 'Contoso' }, { id: ORG_B, name: 'Fabrikam' }];
/** An asset of the second customer. */
export const ofB = (id: string, fact: Parameters<typeof asset>[1] = {}): NetworkAssetListRow =>
  asset(id, fact, { orgId: ORG_B, orgName: 'Fabrikam', siteId: DEPOT, siteName: 'Depot' });

export interface SentRequest {
  method: string;
  /** Path and query, without the API's prefix. */
  url: string;
  body: unknown;
  headers: Headers;
  /** All organizations was chosen when it was sent. */
  all: boolean;
}
type Answer = { status?: number; body: unknown } | undefined;

/** `more` answers first; what it leaves out is one of the reads of the network assets, or an empty list. */
export function startServer(rows: () => NetworkAssetListRow[], more: (request: SentRequest) => Answer = () => undefined) {
  const sent: SentRequest[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request: SentRequest = {
      method: init.method ?? 'GET',
      url: String(input).replace(/^(https?:\/\/[^/]+)?\/api\/v1/, ''),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: new Headers(init.headers),
      all: useOrgStore.getState().currentOrgId === null,
    };
    sent.push(request);
    const { status = 200, body } = more(request) ?? answer(rows(), request.url);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }));
  return {
    sent,
    urls: (pattern = /./) => sent.map(({ url }) => url).filter((url) => pattern.test(url)),
    /** What was sent with All organizations chosen. */
    whileAll: () => sent.filter(({ all }) => all),
  };
}

function answer(rows: NetworkAssetListRow[], url: string): { status?: number; body: unknown } {
  const orgId = new URLSearchParams(url.split('?')[1]).get('orgId');
  const mine = orgId ? rows.filter((row) => row.orgId === orgId) : rows;
  const assets = answerNetworkAssets(mine, url);
  if (url.startsWith('/network/assets/summary') && assets?.status === 200) {
    const { data } = assets.body as { data: NetworkAssetSummary };
    data.networks = [
      { cidr: '192.0.2.0/24', orgId: ORG, orgName: 'Contoso' },
      { cidr: '198.51.100.0/24', orgId: ORG_B, orgName: 'Fabrikam' },
    ].filter((network) => !orgId || network.orgId === orgId);
  }
  if (assets) return assets;
  const site = [{ id: HQ, name: 'HQ', orgId: ORG }, { id: BRANCH, name: 'Branch', orgId: ORG }, { id: DEPOT, name: 'Depot', orgId: ORG_B }]
    .find(({ id }) => url.split('?')[0] === `/orgs/sites/${id}`);
  return { body: site ?? { data: [] } };
}

/** Signed in, with the organizations read and `orgId`, or all of them, chosen in the header. */
export function signIn(orgId: string | null, permissions = [{ resource: '*', action: '*' }], organizations = ORGANIZATIONS): void {
  window.localStorage.clear();
  window.sessionStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions },
    tokens: { accessToken: 'token', expiresInSeconds: 900 },
    isAuthenticated: true,
  } as never);
  useOrgStore.setState({
    currentOrgId: orgId, allOrgs: orgId === null && organizations.length > 0, lastOrgId: ORG,
    error: null, organizationsLoaded: true, organizations, sites: [],
  } as never);
}

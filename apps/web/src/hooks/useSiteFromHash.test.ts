import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrgStore, type Organization } from '../stores/orgStore';
import { fetchWithAuth } from '../stores/auth';
import { applyOrgSwitch, orgSwitchKeptHash } from '../lib/orgSwitch';
import { useSiteFromHash, type SiteScope } from './useSiteFromHash';

vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

// The real switch ritual navigates; here it only moves the selection, as its
// first synchronous step does, so the hook sees the store change.
vi.mock('../lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null });
  }),
}));

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_C = '33333333-3333-4333-8333-333333333333';

const org = (id: string, name: string): Organization => ({
  id,
  partnerId: 'p-1',
  name,
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
});
const ORGS = [org(ORG_A, 'Org Alpha'), org(ORG_B, 'Org Bravo'), org(ORG_C, 'Org Charlie')];

const fetchMock = vi.mocked(fetchWithAuth);
const switchMock = vi.mocked(applyOrgSwitch);

// A test grammar in Discovery's style: `<tab>/site/<id>`.
const parse = (hash: string) => hash.match(/^assets\/site\/([^/]+)/)?.[1] ?? null;
const withoutSite = (hash: string) => hash.split('/')[0];
const keepAcrossOrgSwitch = (hash: string) => (parse(hash) ? `assets/site/${parse(hash)}` : null);
const options = { parse, withoutSite, keepAcrossOrgSwitch };

function json(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}
const siteBody = { id: SITE, name: 'North Office', orgId: ORG_A };

function seedStore(partial: Partial<ReturnType<typeof useOrgStore.getState>>) {
  useOrgStore.setState({
    currentOrgId: null,
    allOrgs: false,
    organizations: ORGS,
    organizationsLoaded: true,
    error: null,
    sites: [],
    ...partial,
  });
}

function setUrl(url: string) {
  window.history.replaceState(window.history.state, '', url);
}

/** Every status the hook reported, render by render. */
function track() {
  const seen: SiteScope['status'][] = [];
  const hook = renderHook(() => {
    const value = useSiteFromHash(options);
    seen.push(value.scope.status);
    return value;
  });
  return { ...hook, seen };
}

describe('useSiteFromHash', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    switchMock.mockClear();
    setUrl(`/discovery#assets/site/${SITE}`);
  });
  afterEach(() => {
    setUrl('/');
  });

  it('returns pending, then resolved with orgId after GET /orgs/sites/:id', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result, seen } = track();

    expect(result.current.scope.status).toBe('pending');
    expect(result.current.canRead).toBe(false);
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(fetchMock).toHaveBeenCalledWith(`/orgs/sites/${SITE}`, expect.objectContaining({ orgIdOverride: null }));
    expect(result.current.scope).toMatchObject({ site: { id: SITE, orgId: ORG_A, name: 'North Office' } });
    expect(result.current.canRead).toBe(true);
    expect(result.current.siteId).toBe(SITE);
    // Reads were held from the first render on.
    expect(seen[0]).not.toBe('none');
    expect(seen[0]).not.toBe('resolved');
  });

  it('switches to the site\'s organization with the toast when the switcher shows another organization', async () => {
    seedStore({ currentOrgId: ORG_B });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result, seen } = track();

    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(switchMock).toHaveBeenCalledTimes(1);
    expect(switchMock).toHaveBeenCalledWith(ORG_A, 'Switched to Org Alpha', `/discovery#assets/site/${SITE}`);
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_A);
    // Never a mismatch or a readable state under the other organization.
    expect(seen).not.toContain('mismatch');
    expect(seen.slice(0, seen.indexOf('resolved'))).not.toContain('none');
  });

  it('switches from All organizations', async () => {
    seedStore({ currentOrgId: null, allOrgs: true });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result, seen } = track();

    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(switchMock).toHaveBeenCalledWith(ORG_A, 'Switched to Org Alpha', `/discovery#assets/site/${SITE}`);
    expect(seen).not.toContain('mismatch');
  });

  it('does not switch when already on the site\'s organization', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result } = track();

    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(switchMock).not.toHaveBeenCalled();
  });

  it('waits for the organization list, and the first automatic selection is not a manual switch', async () => {
    seedStore({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result } = track();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current.scope.status).toBe('pending');
    expect(switchMock).not.toHaveBeenCalled();

    // The store hydrates and auto-selects its first organization (not the site's).
    act(() => seedStore({ currentOrgId: ORG_B }));
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(switchMock).toHaveBeenCalledWith(ORG_A, 'Switched to Org Alpha', expect.any(String));
  });

  describe('a site that cannot be shown: no switch, no reads', () => {
    it.each([
      [403, 'forbidden'],
      [404, 'notFound'],
      [500, 'error'],
    ] as const)('HTTP %i → %s', async (status, expected) => {
      seedStore({ currentOrgId: ORG_B });
      fetchMock.mockResolvedValue(json(status, { error: 'x' }));
      const { result } = track();

      await waitFor(() => expect(result.current.scope.status).toBe(expected));
      expect(result.current.canRead).toBe(false);
      expect(result.current.siteId).toBeUndefined();
      expect(switchMock).not.toHaveBeenCalled();
      expect(useOrgStore.getState().currentOrgId).toBe(ORG_B);
      expect(window.location.hash).toBe(`#assets/site/${SITE}`);
    });

    it('a non-uuid → notFound without a request', async () => {
      setUrl('/discovery#assets/site/not-a-uuid');
      seedStore({ currentOrgId: ORG_B });
      const { result } = track();

      expect(result.current.scope.status).toBe('notFound');
      expect(result.current.canRead).toBe(false);
      await act(async () => {});
      expect(fetchMock).not.toHaveBeenCalled();
      expect(switchMock).not.toHaveBeenCalled();
    });

    it('a network failure → error; Retry resolves it', async () => {
      seedStore({ currentOrgId: ORG_A });
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { result } = track();

      await waitFor(() => expect(result.current.scope.status).toBe('error'));
      expect(result.current.canRead).toBe(false);
      expect(switchMock).not.toHaveBeenCalled();

      fetchMock.mockResolvedValue(json(200, siteBody));
      act(() => result.current.retry());
      expect(result.current.scope.status).toBe('pending');
      await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    });
  });

  it('a manual switch during resolution cancels the pending switch', async () => {
    seedStore({ currentOrgId: ORG_B });
    let answer: (r: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    const { result } = track();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    act(() => useOrgStore.setState({ currentOrgId: ORG_C }));
    await act(async () => answer(json(200, siteBody)));

    await waitFor(() => expect(result.current.scope.status).toBe('mismatch'));
    expect(result.current.scope).toMatchObject({ orgName: 'Org Charlie', site: { name: 'North Office' } });
    expect(result.current.canRead).toBe(false);
    expect(switchMock).not.toHaveBeenCalled();
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_C);
  });

  it('a manual switch after arrival to another organization → mismatch', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result } = track();
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));

    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    expect(result.current.scope).toMatchObject({ status: 'mismatch', orgName: 'Org Bravo' });
    expect(result.current.canRead).toBe(false);
    expect(result.current.siteId).toBeUndefined();

    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true }));
    expect(result.current.scope).toMatchObject({ status: 'mismatch', orgName: null });
    expect(switchMock).not.toHaveBeenCalled();
  });

  it('a header switch keeps the site in the hash, and the remount shows the mismatch instead of switching back', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const first = track();
    await waitFor(() => expect(first.result.current.scope.status).toBe('resolved'));

    // The header switcher: selection first, then it asks the page which hash to keep.
    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    expect(orgSwitchKeptHash()).toBe(`assets/site/${SITE}`);
    first.unmount();

    const remounted = track();
    await waitFor(() => expect(remounted.result.current.scope.status).toBe('mismatch'));
    expect(switchMock).not.toHaveBeenCalled();
    remounted.unmount();

    // A later arrival on the same link is an arrival again: it switches.
    const later = track();
    await waitFor(() => expect(later.result.current.scope.status).toBe('resolved'));
    expect(switchMock).toHaveBeenCalledWith(ORG_A, 'Switched to Org Alpha', expect.any(String));
    later.unmount();
  });

  it('keeps no hash across a switch when the hash names no site', () => {
    setUrl('/discovery#assets');
    seedStore({ currentOrgId: ORG_A });
    const { result, unmount } = track();
    expect(result.current.scope.status).toBe('none');
    expect(orgSwitchKeptHash()).toBeNull();
    unmount();
  });

  it('site= wins over a conflicting orgId=', async () => {
    setUrl(`/discovery?orgId=${ORG_C}#assets/site/${SITE}`);
    seedStore({ currentOrgId: ORG_B });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result } = track();

    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(switchMock).toHaveBeenCalledTimes(1);
    expect(switchMock).toHaveBeenCalledWith(ORG_A, 'Switched to Org Alpha', `/discovery#assets/site/${SITE}`);
    expect(window.location.search).toBe('');
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_A);
  });

  it('removing the site pushes a hash without it; Back restores it', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const { result } = track();
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    const entries = window.history.length;

    await act(async () => result.current.remove());
    await waitFor(() => expect(result.current.scope.status).toBe('none'));
    expect(window.location.hash).toBe('#assets');
    expect(window.history.length).toBe(entries + 1);
    expect(result.current.canRead).toBe(true);
    expect(result.current.siteId).toBeUndefined();

    await act(async () => window.history.back());
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    expect(window.location.hash).toBe(`#assets/site/${SITE}`);
    expect(result.current.siteId).toBe(SITE);
    expect(switchMock).not.toHaveBeenCalled();
  });

  it('a late answer for a previous site never resolves the current one', async () => {
    seedStore({ currentOrgId: ORG_A });
    const SITE_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    let answerA: (r: Response) => void = () => {};
    fetchMock.mockImplementation((url) =>
      String(url).endsWith(SITE)
        ? new Promise<Response>((resolve) => { answerA = resolve; })
        : Promise.resolve(json(200, { id: SITE_B, name: 'South Office', orgId: ORG_A })),
    );
    const { result } = track();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      window.location.hash = `assets/site/${SITE_B}`;
    });
    await waitFor(() => expect(result.current.scope.status).toBe('resolved'));
    await act(async () => answerA(json(200, siteBody)));

    expect(result.current.scope).toMatchObject({ status: 'resolved', siteId: SITE_B, site: { id: SITE_B, name: 'South Office' } });
    expect(result.current.siteId).toBe(SITE_B);
  });

  it('a reload of a resolved link shows the same view', async () => {
    seedStore({ currentOrgId: ORG_A });
    fetchMock.mockResolvedValue(json(200, siteBody));
    const first = track();
    await waitFor(() => expect(first.result.current.scope.status).toBe('resolved'));
    first.unmount();

    // Reload: same URL, the persisted selection, a fresh mount.
    const reloaded = track();
    await waitFor(() => expect(reloaded.result.current.scope.status).toBe('resolved'));
    expect(reloaded.result.current.siteId).toBe(SITE);
    expect(switchMock).not.toHaveBeenCalled();
    reloaded.unmount();
  });
});

describe('keepWithoutSite', () => {
  // Alerts keeps its other filters too, so it is asked when the hash names no site.
  const keepAll = (hash: string) => hash || null;

  it('asks the page what to keep also when the hash names no site', async () => {
    seedStore({ currentOrgId: ORG_A });
    setUrl('/alerts#severity=high');
    const asked = renderHook(() => useSiteFromHash({ ...options, keepAcrossOrgSwitch: keepAll, keepWithoutSite: true }));
    expect(orgSwitchKeptHash()).toBe('severity=high');
    asked.unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('is off by default: a hash without a site keeps nothing', () => {
    seedStore({ currentOrgId: ORG_A });
    setUrl('/alerts#severity=high');
    renderHook(() => useSiteFromHash({ ...options, keepAcrossOrgSwitch: keepAll }));
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('a page that lets the site go does not mark it as kept: a later link to it switches organization', async () => {
    seedStore({ currentOrgId: ORG_A });
    setUrl(`/discovery#assets/site/${SITE}`);
    fetchMock.mockResolvedValue(json(200, siteBody));
    const first = renderHook(() => useSiteFromHash({ ...options, keepAcrossOrgSwitch: () => 'sort=due', keepWithoutSite: true }));
    await waitFor(() => expect(first.result.current.scope.status).toBe('resolved'));
    expect(orgSwitchKeptHash()).toBe('sort=due');
    first.unmount();
    seedStore({ currentOrgId: ORG_B });
    switchMock.mockClear();
    const later = track();
    await waitFor(() => expect(switchMock).toHaveBeenCalledTimes(1));
    later.unmount();
  });
});

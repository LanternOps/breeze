import '@/lib/i18n';

import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useNetworkAsset } from './useNetworkAsset';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const ASSET_ID = 'asset-1';

const baseAsset = {
  id: ASSET_ID,
  assetType: 'switch',
  approvalStatus: 'approved',
  isOnline: true,
  ipAddress: '10.0.0.2',
};

describe('useNetworkAsset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces reachability, probe, nicVendor and siteTimezone on extras', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeJsonResponse({
          data: {
            ...baseAsset,
            siteTimezone: 'America/Chicago',
            nicVendor: 'LEXMARK INTERNATIONAL, INC.',
            reachability: {
              state: 'responding',
              source: 'snmp',
              observedAt: '2026-09-16T10:00:00.000Z',
              lastKnown: null,
              detail: { snmp: { state: 'ok', observedAt: '2026-09-16T10:00:00.000Z', consecutiveFailures: 0 } },
            },
            probe: { state: 'ok', responseMs: 3.2, observedAt: '2026-09-16T09:59:00.000Z' },
          },
        }),
      )
      .mockResolvedValue(makeJsonResponse({ data: [] }));

    const { result } = renderHook(() => useNetworkAsset(ASSET_ID));

    await waitFor(() => expect(result.current.asset).toBeTruthy());
    expect(result.current.extras.siteTimezone).toBe('America/Chicago');
    expect(result.current.extras.nicVendor).toBe('LEXMARK INTERNATIONAL, INC.');
    expect(result.current.extras.reachability?.state).toBe('responding');
    expect(result.current.extras.reachability?.source).toBe('snmp');
    expect(result.current.extras.probe?.responseMs).toBe(3.2);
  });

  it('leaves the four new fields null when the API omits them (W01 not yet deployed)', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
      .mockResolvedValue(makeJsonResponse({ data: [] }));

    const { result } = renderHook(() => useNetworkAsset(ASSET_ID));

    await waitFor(() => expect(result.current.asset).toBeTruthy());
    expect(result.current.extras.siteTimezone).toBeNull();
    expect(result.current.extras.reachability).toBeNull();
    expect(result.current.extras.probe).toBeNull();
    expect(result.current.extras.nicVendor).toBeNull();
  });

  // #reviewFix4: fetchDevices had no stale-response guard, so a slower
  // earlier call could resolve after a later one and clobber it with older
  // data.
  it('keeps the later device list when two overlapping fetchDevices calls resolve out of order', async () => {
    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });

    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset })) // initial asset load
      .mockReturnValueOnce(firstPromise as unknown as Promise<Response>); // mount's fetchDevices call (slow)

    const { result } = renderHook(() => useNetworkAsset(ASSET_ID));

    await waitFor(() => expect(result.current.asset).toBeTruthy());

    // Second, overlapping fetchDevices call — started while the first is
    // still in flight.
    fetchWithAuthMock.mockReturnValueOnce(secondPromise as unknown as Promise<Response>);
    void result.current.fetchDevices();

    // Resolve the SECOND (later) call first, with its own list.
    resolveSecond(makeJsonResponse({ data: [{ id: 'dev-2', displayName: 'Later', status: 'online' }] }));
    await waitFor(() =>
      expect(result.current.devices).toEqual([{ id: 'dev-2', name: 'Later', online: true }]),
    );

    // Then resolve the FIRST (earlier, now-stale) call with a different list.
    // It must be ignored — the later list must survive. Resolving/flushing
    // must be wrapped in `act` for renderHook's `result.current` to reflect
    // the (would-be, pre-fix) stale update at all.
    await act(async () => {
      resolveFirst(makeJsonResponse({ data: [{ id: 'dev-1', displayName: 'Earlier', status: 'online' }] }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current.devices).toEqual([{ id: 'dev-2', name: 'Later', online: true }]);
  });
});

it('returns true for a successful refresh and false on failure while preserving the asset', async () => {
  fetchWithAuthMock.mockImplementation(async (url) => makeJsonResponse(url.startsWith('/discovery/') ? { data: baseAsset } : { data: [] }));
  const { result } = renderHook(() => useNetworkAsset(ASSET_ID));
  await waitFor(() => expect(result.current.status).toBe('ready'));
  await act(async () => {
    expect(await result.current.fetchAsset({ background: true })).toBe(true);
  });
  const previous = result.current.asset;
  fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({}, false));
  await act(async () => {
    expect(await result.current.fetchAsset({ background: true })).toBe(false);
  });
  expect(result.current.asset).toBe(previous);
  expect(result.current.status).toBe('ready');
  expect(result.current.refreshFailed).toBe(true);
});

it('a refresh that fails before the first read has answered ends the loading', async () => {
  fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
  const { result } = renderHook(() => useNetworkAsset(ASSET_ID));
  expect(result.current.status).toBe('loading');
  fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({}, false));
  await act(async () => { await result.current.fetchAsset({ background: true }); });
  expect(result.current.status).toMatchObject({ kind: 'error', retryable: true });
});

describe('useNetworkAsset: the agents a web session can go through', () => {
  const agent = (id: string, name: string) => ({ id, displayName: name, status: 'online' });
  const urls = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices'));
  const serve = (page: unknown, found: unknown = { data: [] }) =>
    fetchWithAuthMock.mockReset().mockImplementation(async (url) =>
      makeJsonResponse(url.startsWith('/discovery/') ? { data: { ...baseAsset, siteId: 'site-1' } } : url.includes('search=') ? found : page));
  const ready = async () => {
    const view = renderHook(() => useNetworkAsset(ASSET_ID));
    await waitFor(() => expect(view.result.current.devicesLoaded).toBe(true));
    return view.result;
  };

  it('asks for the online agents of the site only, so offline ones take no place in the page', async () => {
    serve({ data: [agent('d1', 'Alpha')], pagination: { nextCursor: null, limit: 500, total: 1 } });
    const result = await ready();
    const query = new URLSearchParams(urls()[0]!.split('?')[1]);
    expect(Object.fromEntries(query)).toEqual({ siteId: 'site-1', status: 'online', includeTotal: 'true' });
    expect(result.current.moreAgents).toBeNull();
  });

  it('tells how many agents the page leaves out', async () => {
    serve({ data: [agent('d1', 'Alpha'), agent('d2', 'Beta')], pagination: { nextCursor: 'c', limit: 2, total: 7 } });
    const result = await ready();
    expect(result.current.moreAgents).toMatchObject({ listed: 2, total: 7 });
  });

  it('adds what a search on the server finds, behind the agents already listed', async () => {
    serve(
      { data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } },
      { data: [agent('d1', 'Beta'), agent('d9', 'Aardvark')] },
    );
    const result = await ready();
    await act(async () => { await result.current.moreAgents!.search(' aard & co '); });
    const query = new URLSearchParams(urls().at(-1)!.split('?')[1]);
    expect(query.get('search')).toBe('aard & co');
    expect(query.get('siteId')).toBe('site-1');
    expect(query.get('status')).toBe('online');
    expect(result.current.devices.map((d) => d.name)).toEqual(['Beta', 'Aardvark']);
    expect(result.current.devicesError).toBe(false);
  });

  it('says when that search failed and keeps the list', async () => {
    serve({ data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } });
    const result = await ready();
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({}, false));
    let ok: string | undefined;
    await act(async () => { ok = await result.current.moreAgents!.search('aard'); });
    expect(ok).toBe('failed');
    expect(result.current.devices).toHaveLength(1);
  });

  it('keeps the hostname of an agent that goes by another name', async () => {
    serve({ data: [{ ...agent('d1', 'Front Desk'), hostname: 'ws-042' }], pagination: { nextCursor: null, limit: 500, total: 1 } });
    const result = await ready();
    expect(result.current.devices).toEqual([{ id: 'd1', name: 'Front Desk', hostname: 'ws-042', online: true }]);
  });

  it('takes the newer record of a listed agent that came online', async () => {
    fetchWithAuthMock.mockReset().mockImplementation(async (url) => {
      if (url.startsWith('/discovery/')) return makeJsonResponse({ data: { ...baseAsset, siteId: 'site-1', suggestedBridgeDeviceId: 'd7' } });
      if (url === '/devices/d7') return makeJsonResponse({ id: 'd7', displayName: 'Scanner', status: 'offline' });
      if (url.includes('search=')) return makeJsonResponse({ data: [agent('d7', 'Scanner')] });
      return makeJsonResponse({ data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } });
    });
    const result = await ready();
    expect(result.current.devices[0]).toMatchObject({ id: 'd7', online: false });
    await act(async () => { await result.current.moreAgents!.search('scan'); });
    expect(result.current.devices.map((d) => [d.id, d.online])).toEqual([['d7', true], ['d1', true]]);
  });

  it('says when more agents match than the answer of the search holds', async () => {
    const page = { data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 700 } };
    serve(page, { data: [agent('d9', 'Zulu')], pagination: { nextCursor: 'more', limit: 1 } });
    const result = await ready();
    let answer: string | undefined;
    await act(async () => { answer = await result.current.moreAgents!.search('z'); });
    expect(answer).toBe('more');
    serve(page, { data: [agent('d9', 'Zulu')], pagination: { nextCursor: null, limit: 1 } });
    await act(async () => { answer = await result.current.moreAgents!.search('zulu'); });
    expect(answer).toBe('all');
  });

  it('keeps a found agent when the list is read again, until the list holds every agent', async () => {
    serve({ data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } }, { data: [agent('d9', 'Zulu')] });
    const result = await ready();
    await act(async () => { await result.current.moreAgents!.search('zulu'); });
    await act(async () => { await result.current.fetchDevices(); });
    expect(result.current.devices.map((d) => d.id)).toEqual(['d1', 'd9']);
    serve({ data: [agent('d1', 'Beta')], pagination: { nextCursor: null, limit: 500, total: 1 } });
    await act(async () => { await result.current.fetchDevices(); });
    expect(result.current.devices.map((d) => d.id)).toEqual(['d1']);
  });

  it('keeps the answer of a search that was under way when the list was read again', async () => {
    serve({ data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } });
    const result = await ready();
    let answer!: (r: Response) => void;
    fetchWithAuthMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = result.current.moreAgents!.search('zulu');
    await act(async () => { await result.current.fetchDevices(); });
    await act(async () => { answer(makeJsonResponse({ data: [agent('d9', 'Zulu')] })); await pending; });
    expect(result.current.devices.map((d) => d.id)).toEqual(['d1', 'd9']);
  });

  it('drops the answer of a search that belongs to another asset', async () => {
    serve({ data: [agent('d1', 'Beta')], pagination: { nextCursor: 'c', limit: 1, total: 7 } });
    const view = renderHook(({ id }) => useNetworkAsset(id), { initialProps: { id: ASSET_ID } });
    await waitFor(() => expect(view.result.current.moreAgents).not.toBeNull());
    let answer!: (r: Response) => void;
    fetchWithAuthMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = view.result.current.moreAgents!.search('zulu');
    await act(async () => { view.rerender({ id: 'asset-2' }); });
    await act(async () => { answer(makeJsonResponse({ data: [agent('d9', 'Zulu')] })); await pending; });
    expect(view.result.current.devices.map((d) => d.id)).toEqual(['d1']);
  });

  it.each([['site-2', ['d1']], ['site-1', ['d7', 'd1']]])('lists the agent that discovered the asset only when it is of the same site (%s)', async (siteId, ids) => {
    fetchWithAuthMock.mockReset().mockImplementation(async (url) => {
      if (url.startsWith('/discovery/')) return makeJsonResponse({ data: { ...baseAsset, siteId: 'site-1', suggestedBridgeDeviceId: 'd7' } });
      if (url === '/devices/d7') return makeJsonResponse({ ...agent('d7', 'Scanner'), siteId });
      return makeJsonResponse({ data: [agent('d1', 'Beta')] });
    });
    const result = await ready();
    expect(result.current.devices.map((d) => d.id)).toEqual(ids);
  });
});

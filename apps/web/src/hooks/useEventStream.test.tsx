import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrgStore } from '../stores/orgStore';
import { useJwtClaims } from '../lib/authScope';
import { fetchWithAuth } from '../stores/auth';
import { useEventStream, useEventStreamScope } from './useEventStream';

vi.mock('../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../lib/authScope', () => ({ useJwtClaims: vi.fn() }));
vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const sockets: MockWebSocket[] = [];

class MockWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; this.onclose?.(); });
  constructor(public url: string) { sockets.push(this); }
  openTransport() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  acknowledge() { this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) }); }
  open() { this.openTransport(); this.acknowledge(); }
}

function response(ticket: string) {
  return { ok: true, json: async () => ({ ticket }) } as Response;
}

beforeEach(() => {
  vi.mocked(useJwtClaims).mockReturnValue({ status: 'resolved', claims: { scope: 'partner', partnerId: 'partner-a', orgId: null } });
  vi.mocked(useOrgStore).mockReturnValue(null);
  window.history.replaceState({}, '', '/');
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(response('ticket'));
  sockets.length = 0;
  vi.stubGlobal('WebSocket', MockWebSocket);
  useEventStreamScope.getState().setPartnerId(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useEventStream partner scope', () => {
  it.each(['notification.created', 'device.updated'])(
    'restores %s subscriptions only after the replacement stream is authenticated',
    async (type) => {
      useEventStreamScope.getState().setPartnerId('partner-a');
      const onEvent = vi.fn();
      const onConnected = vi.fn();
      const { result } = renderHook(() => useEventStream({ onEvent, onConnected }));
      act(() => result.current.subscribe([type]));
      await waitFor(() => expect(sockets).toHaveLength(1));
      const oldMessage = sockets[0]!.onmessage!;
      act(() => sockets[0]!.open());
      act(() => useEventStreamScope.getState().setPartnerId('partner-b'));
      await waitFor(() => expect(sockets).toHaveLength(2));
      act(() => {
        sockets[1]!.openTransport();
        oldMessage({ data: JSON.stringify({ type: 'connected' }) });
      });
      expect(result.current.connected).toBe(false);
      expect(sockets[1]!.send).not.toHaveBeenCalled();
      act(() => { sockets[1]!.acknowledge(); sockets[1]!.acknowledge(); });
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(sockets[1]!.send).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({ action: 'subscribe', types: [type] }),
      );
      const event = { type, orgId: 'org-b', payload: {}, metadata: {} };
      act(() => sockets[1]!.onmessage?.({ data: JSON.stringify({ type: 'event', data: event }) }));
      expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
      act(() => result.current.unsubscribe([type]));
      expect(sockets[1]!.send).toHaveBeenLastCalledWith(
        JSON.stringify({ action: 'unsubscribe', types: [type] }),
      );
    },
  );

  it('waits for server authentication before subscribing and declaring the stream live', async () => {
    const onConnected = vi.fn();
    const onEvent = vi.fn();
    const { result } = renderHook(() => useEventStream({ onEvent, onConnected }));
    act(() => result.current.subscribe(['elevation.requested']));
    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => sockets[0]!.openTransport());
    act(() => {
      result.current.subscribe(['elevation.approved']);
      result.current.unsubscribe(['elevation.approved']);
    });
    expect(result.current.connected).toBe(false);
    expect(onConnected).not.toHaveBeenCalled();
    expect(sockets[0]!.send).not.toHaveBeenCalled();

    act(() => sockets[0]!.acknowledge());
    expect(result.current.connected).toBe(true);
    expect(onConnected).toHaveBeenCalledOnce();
    expect(sockets[0]!.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ action: 'subscribe', types: ['elevation.requested'] }),
    );
    const event = { type: 'elevation.requested', orgId: 'org-a', payload: {}, metadata: {} };
    act(() => sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'event', data: event }) }));
    expect(onEvent).toHaveBeenCalledWith(event);
  });

  it('preserves the default ticket URL without a selected partner', async () => {
    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledWith('/events/ws-ticket', { method: 'POST' });
  });

  it('waits for a system session to select its partner before requesting a ticket', async () => {
    window.history.replaceState({}, '', '/organizations');
    vi.mocked(useJwtClaims).mockReturnValue({ status: 'unresolved' });
    const { rerender } = renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();

    vi.mocked(useJwtClaims).mockReturnValue({ status: 'resolved', claims: { scope: 'system', partnerId: null, orgId: null } });
    rerender();
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => useEventStreamScope.getState().setPartnerId('partner-a'));
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/events/ws-ticket?partnerId=partner-a', { method: 'POST', skipOrgIdInjection: true });
  });

  it('preserves ticket requests for system sessions with an explicitly selected organization', async () => {
    vi.mocked(useJwtClaims).mockReturnValue({ status: 'resolved', claims: { scope: 'system', partnerId: null, orgId: null } });
    vi.mocked(useOrgStore).mockReturnValue('selected-org');
    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/events/ws-ticket', { method: 'POST' });
  });

  it('sends the selected partner in the ticket request', async () => {
    useEventStreamScope.getState().setPartnerId('partner/a');
    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/events/ws-ticket?partnerId=partner%2Fa', { method: 'POST', skipOrgIdInjection: true },
    ));
  });

  it('closes the old socket and reconnects subscriptions for the new partner', async () => {
    useEventStreamScope.getState().setPartnerId('partner-a');
    const { result } = renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => { sockets[0]!.open(); result.current.subscribe(['organization.updated']); });
    act(() => useEventStreamScope.getState().setPartnerId('partner-b'));
    await waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets[0]!.close).toHaveBeenCalledOnce();
    expect(result.current.connected).toBe(false);
    expect(fetchMock).toHaveBeenLastCalledWith('/events/ws-ticket?partnerId=partner-b', { method: 'POST', skipOrgIdInjection: true });
    act(() => sockets[1]!.open());
    expect(sockets[1]!.send).toHaveBeenCalledWith(JSON.stringify({ action: 'subscribe', types: ['organization.updated'] }));
  });

  it('ignores a ticket resolving after the selected partner changes', async () => {
    let resolveOld!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveOld = resolve; }));
    fetchMock.mockResolvedValueOnce(response('new-ticket'));
    useEventStreamScope.getState().setPartnerId('partner-a');
    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    act(() => useEventStreamScope.getState().setPartnerId('partner-b'));
    await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => resolveOld(response('old-ticket')));
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain('ticket=new-ticket');
  });

  it('retries only the current partner and clears retry timers on unmount', async () => {
    vi.useFakeTimers();
    useEventStreamScope.getState().setPartnerId('partner-a');
    const { unmount } = renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    act(() => sockets[0]!.onclose?.());
    act(() => useEventStreamScope.getState().setPartnerId('partner-b'));
    await act(async () => {});
    act(() => sockets.at(-1)!.onclose?.());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(fetchMock).toHaveBeenLastCalledWith('/events/ws-ticket?partnerId=partner-b', { method: 'POST', skipOrgIdInjection: true });
    unmount();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('useEventStream ticket permission denial', () => {
  it('stops after a single 403 from the ticket endpoint (no retry loop, no reconnect timer)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) } as Response);

    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('useEventStream ticket failure handling', () => {
  const failure = (status: number) => ({ ok: false, status, json: async () => ({}) } as Response);

  it.each([503, 429, 500])(
    'keeps retrying with backoff after more than five consecutive %i ticket answers, then connects',
    async (status) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let i = 0; i < 7; i++) fetchMock.mockResolvedValueOnce(failure(status));

      renderHook(() => useEventStream({ onEvent: vi.fn() }));
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 7; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      }

      expect(fetchMock).toHaveBeenCalledTimes(8);
      expect(sockets).toHaveLength(1);
      expect(warn).not.toHaveBeenCalledWith('[useEventStream] Giving up after', expect.anything(), 'ticket failures');
      warn.mockRestore();
    },
  );

  it('does not count 503s toward the give-up limit alongside four 401s', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Four 401s plus three 503s: the 503s add nothing to the count (4 < 5), so retries continue.
    for (let i = 0; i < 4; i++) fetchMock.mockResolvedValueOnce(failure(401));
    for (let i = 0; i < 3; i++) fetchMock.mockResolvedValueOnce(failure(503));

    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    for (let i = 0; i < 7; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    }
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(sockets).toHaveLength(1);
    warn.mockRestore();
  });

  // Jitter at its top: each delay is the whole backoff step.
  it('backs off exponentially between 503 retries and caps the delay at 30 s', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    fetchMock.mockResolvedValue(failure(503));

    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    let calls = 1;
    let already = 100; // time elapsed since the last request
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay - 100 - already); });
      already = 0;
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      calls++;
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    }
    warn.mockRestore();
    random.mockRestore();
  });

  // Many hooks, on one page or many, failing at once must not retry in step.
  it('spreads each retry over the upper half of its backoff step', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValue(0);
    fetchMock.mockResolvedValue(failure(503));

    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Step 1 s, lowest draw: half of it.
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Step 2 s, middle draw: three quarters of it.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_499); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    warn.mockRestore();
    random.mockRestore();
  });

  it.each([401, 400, 404])('gives up after five consecutive %i ticket answers', async (status) => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(failure(status));

    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    for (let i = 0; i < 10; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    }

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    warn.mockRestore();
  });

  it('stops at once on a 403 without any retry timer', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(failure(403));
    renderHook(() => useEventStream({ onEvent: vi.fn() }));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, toastMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), toastMock: vi.fn() }));
vi.mock('../stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('../components/shared/Toast', () => ({ showToast: toastMock }));

import { discoverDeviceMoveSsoProviders, mintDeviceMoveSsoGrant } from './deviceMoveSsoStepUp';

const resource = { deviceId: 'device', targetOrgId: 'org', targetSiteId: 'site', acceptCurrencyMismatch: true };
const base = '/sso/step-up/device-move';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let popup: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn>; closed: boolean };

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  popup = { opener: {}, location: { href: 'about:blank' }, close: vi.fn(), closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('device move SSO step-up', () => {
  it('rejects malformed or unavailable discovery instead of silently assuming no IdP', async () => {
    fetchMock.mockResolvedValueOnce(json({ providers: [] }));
    await expect(discoverDeviceMoveSsoProviders()).resolves.toEqual([]);
    fetchMock.mockResolvedValueOnce(json({}));
    await expect(discoverDeviceMoveSsoProviders()).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(json({ providers: [] }, 503));
    await expect(discoverDeviceMoveSsoProviders()).rejects.toThrow();
  });

  it('opens before the first request, submits the exact resource, and hands the grant only to the dialog', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      expect(window.open).toHaveBeenCalledOnce();
      return path.endsWith('/start')
        ? json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll-handle' })
        : json({ stepUpGrantId: 'grant' });
    });
    await expect(mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: new AbortController().signal }))
      .resolves.toBe('grant');
    expect(fetchMock.mock.calls[0]).toEqual([`${base}/start`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ providerId: 'idp', resource }),
    })]);
    expect(fetchMock.mock.calls[1][0]).toBe(`${base}/result/poll-handle`);
    expect(popup.location.href).toBe('https://idp.example.com/auth');
    expect(popup.opener).toBeNull();
    expect(popup.close).toHaveBeenCalledOnce();
  });

  it('reports a blocked popup without starting a ceremony', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    await expect(mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: new AbortController().signal }))
      .rejects.toThrow(/pop-up/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for a pending result and closes the popup on rejection', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(json({ status: 'pending' }, 202))
      .mockResolvedValueOnce(json({ error: 'MFA missing' }, 400));
    const result = mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: new AbortController().signal });
    const rejected = expect(result).rejects.toThrow(/fresh MFA/i);
    await vi.advanceTimersByTimeAsync(1500);
    await rejected;
    expect(popup.close).toHaveBeenCalledOnce();
  });

  it('cancels pending polling on abort and never requests or returns a late grant', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(json({ status: 'pending' }, 202));
    const result = mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejected;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(popup.close).toHaveBeenCalled();
  });

  it('cancels during start without displaying an error toast', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_path: string, opts: RequestInit) =>
      new Promise((_resolve, reject) => {
        opts.signal!.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
      }));
    const result = mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(toastMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(popup.close).toHaveBeenCalled();
  });

  it.each([429, 503])('retries a transient HTTP %s poll without abandoning the verification', async status => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(new Response('Temporarily unavailable', { status }))
      .mockResolvedValueOnce(json({ stepUpGrantId: 'grant' }));
    const resolved = expect(mintDeviceMoveSsoGrant({
      providerId: 'idp', resource, signal: new AbortController().signal,
    })).resolves.toBe('grant');
    await vi.advanceTimersByTimeAsync(1500);
    await resolved;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a terminal unavailable verification result', async () => {
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(json({ code: 'SSO_DEVICE_MOVE_VERIFICATION_FAILED' }, 503));
    await expect(mintDeviceMoveSsoGrant({
      providerId: 'idp', resource, signal: new AbortController().signal,
    })).rejects.toThrow(/fresh MFA/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports server expiry explicitly rather than an invalid-factor failure', async () => {
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(json({ code: 'SSO_DEVICE_MOVE_EXPIRED' }, 410));
    await expect(mintDeviceMoveSsoGrant({
      providerId: 'idp', resource, signal: new AbortController().signal,
    })).rejects.toThrow(/expired/i);
  });

  it('limits pending polling to the server five-minute window', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (path: string) => path.endsWith('/start')
      ? json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' })
      : json({ status: 'pending' }, 202));
    const rejected = expect(mintDeviceMoveSsoGrant({
      providerId: 'idp', resource, signal: new AbortController().signal,
    })).rejects.toThrow(/expired/i);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await rejected;
    const calls = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(popup.close).toHaveBeenCalled();
  });

  it('treats a window closed before navigation as cancellation', async () => {
    popup.closed = true;
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockResolvedValueOnce(json({ status: 'pending' }, 202));
    await expect(mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: new AbortController().signal }))
      .rejects.toThrow(/cancelled/i);
    expect(popup.close).toHaveBeenCalled();
  });

  it('does not mistake an IdP COOP boundary for a cancelled verification', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(json({ authUrl: 'https://idp.example.com/auth', requestId: 'poll' }))
      .mockImplementationOnce(async () => {
        popup.closed = true;
        return json({ status: 'pending' }, 202);
      })
      .mockResolvedValueOnce(json({ stepUpGrantId: 'grant' }));
    const result = mintDeviceMoveSsoGrant({ providerId: 'idp', resource, signal: new AbortController().signal });
    const resolved = expect(result).resolves.toBe('grant');
    await vi.advanceTimersByTimeAsync(1500);
    await resolved;
  });
});

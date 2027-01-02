import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../stores/auth', () => ({ fetchWithAuth }));

import { getPartnerMe } from '../lib/api/sharedRead';
import { browserTimezone, getPartnerTimezone } from '../lib/defaultTimezone';
import { useDefaultTimezone } from './useDefaultTimezone';

const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 403, json: async () => body });
const browserSays = (timeZone: string | undefined) =>
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    .mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);

beforeEach(() => { fetchWithAuth.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('useDefaultTimezone', () => {
  it('is the partner zone once it is read, and the browser zone until then', async () => {
    browserSays('Europe/Paris');
    fetchWithAuth.mockResolvedValue(answer({ timezone: 'America/Denver' }));
    const { result } = renderHook(() => useDefaultTimezone());
    expect(result.current).toBe('Europe/Paris');
    await waitFor(() => expect(result.current).toBe('America/Denver'));
    expect(fetchWithAuth).toHaveBeenCalledWith('/partner/me');
  });

  it('takes UTC when the partner chose UTC', async () => {
    browserSays('Europe/Paris');
    fetchWithAuth.mockResolvedValue(answer({ timezone: 'UTC' }));
    const { result } = renderHook(() => useDefaultTimezone());
    await waitFor(() => expect(result.current).toBe('UTC'));
  });

  it.each([
    ['the partner has set none', () => fetchWithAuth.mockResolvedValue(answer({ timezone: null }))],
    ['the stored zone is not a zone', () => fetchWithAuth.mockResolvedValue(answer({ timezone: 'Mars/Base' }))],
    ['the read is refused', () => fetchWithAuth.mockResolvedValue(answer(null, false))],
    ['the read fails', () => { vi.spyOn(console, 'warn').mockImplementation(() => {}); fetchWithAuth.mockRejectedValue(new Error('offline')); }],
  ])('stays at the browser zone when %s', async (_name, arrange) => {
    browserSays('Europe/Paris');
    arrange();
    const { result } = renderHook(() => useDefaultTimezone());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await expect(getPartnerTimezone()).resolves.toBeNull();
    expect(result.current).toBe('Europe/Paris');
  });

  it('is UTC when the browser names no zone either', () => {
    browserSays(undefined);
    expect(browserTimezone()).toBe('UTC');
  });

  it('gives the name of today for a zone that the browser or the partner names as before', async () => {
    browserSays('Asia/Calcutta');
    expect(browserTimezone()).toBe('Asia/Kolkata');
    fetchWithAuth.mockResolvedValue(answer({ timezone: 'Europe/Kiev' }));
    await expect(getPartnerTimezone()).resolves.toBe('Europe/Kyiv');
  });

  it('reads nothing for a stored schedule', () => {
    renderHook(() => useDefaultTimezone(false));
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('shares a read in flight and reads again afterwards', async () => {
    fetchWithAuth.mockResolvedValue(answer({ timezone: 'America/Denver' }));
    await Promise.all([getPartnerTimezone(), getPartnerTimezone()]);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    await getPartnerTimezone();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('shares a read in flight with everyone else who asks for the partner', async () => {
    fetchWithAuth.mockResolvedValue(answer({ timezone: 'America/Denver' }));
    const [me, zone] = await Promise.all([getPartnerMe(), getPartnerTimezone()]);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect([me.ok, zone]).toEqual([true, 'America/Denver']);
  });
});

import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { fetchJson, retryAfterMs } from './cippClient';
import { safeFetch } from './urlSafety';

vi.mock('./urlSafety', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./urlSafety')>();
  return { ...actual, safeFetch: vi.fn() };
});

describe('retryAfterMs', () => {
  it('parses seconds', () => {
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs('0')).toBe(0);
  });

  it('returns null for missing or invalid values', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
    expect(retryAfterMs('-1')).toBeNull();
  });

  it('parses an HTTP-date in the future', () => {
    const future = new Date(Date.now() + 5000).toUTCString();
    const ms = retryAfterMs(future);
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThan(0);
    expect(ms!).toBeLessThanOrEqual(5000);
  });

  it('returns null for an HTTP-date in the past', () => {
    const past = new Date(Date.now() - 5000).toUTCString();
    expect(retryAfterMs(past)).toBeNull();
  });
});

describe('fetchJson 429 handling', () => {
  const mockedSafeFetch = vi.mocked(safeFetch);

  beforeEach(() => {
    mockedSafeFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const okResponse = (body: unknown) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => body,
  });

  const rateLimitedResponse = (retryAfter?: string) => ({
    ok: false,
    status: 429,
    headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}),
    json: async () => ({}),
  });

  it('retries on 429 and returns the eventual success', async () => {
    mockedSafeFetch
      .mockResolvedValueOnce(rateLimitedResponse() as never)
      .mockResolvedValueOnce(okResponse([{ id: '1' }]) as never);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as number;
    }) as never);

    const result = await fetchJson('https://example.test/api/ListTenants', 'tok', undefined, { deadlineMs: 5000 });
    expect(result).toEqual([{ id: '1' }]);
    expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
  });

  it('throws after the retry budget is exhausted', async () => {
    mockedSafeFetch.mockResolvedValue(rateLimitedResponse() as never);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as number;
    }) as never);

    await expect(fetchJson('https://example.test/api/ListTenants', 'tok', undefined, { deadlineMs: 5000 })).rejects.toThrow(
      'CIPP https://example.test/api/ListTenants -> 429',
    );
    expect(mockedSafeFetch).toHaveBeenCalledTimes(4); // initial + 3 retries
  });

  it('throws immediately on a non-429 failure', async () => {
    mockedSafeFetch.mockResolvedValue({
      ok: false,
      status: 500,
      headers: new Headers(),
      json: async () => ({}),
    } as never);

    await expect(fetchJson('https://example.test/api/ListTenants', 'tok', undefined, { deadlineMs: 5000 })).rejects.toThrow('-> 500');
    expect(mockedSafeFetch).toHaveBeenCalledTimes(1);
  });
});

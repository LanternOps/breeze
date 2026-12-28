import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchSystemTools, SYSTEM_TOOLS_TIMEOUT_MS, systemToolsTimeoutMs } from './systemToolsFetch';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
});
afterEach(() => vi.useRealTimers());

it('waits longer than the server does for the device, then gives up', async () => {
  const failed = fetchSystemTools('/system-tools/devices/d/processes').catch((error: unknown) => error);
  const signal = fetchMock.mock.calls[0]![1]!.signal!;
  await vi.advanceTimersByTimeAsync(31_000);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(SYSTEM_TOOLS_TIMEOUT_MS - 31_000);
  expect(await failed).toMatchObject({ name: 'TimeoutError' });
  expect(SYSTEM_TOOLS_TIMEOUT_MS).toBe(45_000);
});

it('leaves an answered request alone, and keeps what the caller sends', async () => {
  fetchMock.mockResolvedValue(new Response('{}'));
  await fetchSystemTools('/system-tools/x', { method: 'POST', body: '{}' });
  const init = fetchMock.mock.calls[0]![1]!;
  expect(init).toMatchObject({ method: 'POST', body: '{}' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(init.signal!.aborted).toBe(false);
});

it('uses the signal of a caller that has one', () => {
  const { signal } = new AbortController();
  void fetchSystemTools('/system-tools/x', { signal });
  expect(fetchMock.mock.calls[0]![1]!.signal).toBe(signal);
});

it('waits longer where the server waits longer, item by item', async () => {
  // A copy gives each item 60 seconds on the server, so three items may take three minutes.
  const failed = fetchSystemTools('/system-tools/devices/d/files/copy', { method: 'POST' }, systemToolsTimeoutMs(60, 3)).catch((error: unknown) => error);
  const signal = fetchMock.mock.calls[0]![1]!.signal!;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await failed).toMatchObject({ name: 'TimeoutError' });
  expect(systemToolsTimeoutMs(30)).toBe(SYSTEM_TOOLS_TIMEOUT_MS);
});

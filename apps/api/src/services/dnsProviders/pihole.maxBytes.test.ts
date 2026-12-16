import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requestJson: vi.fn() }));

vi.mock('./http', () => ({ requestJson: mocks.requestJson }));

import { PiHoleProvider, PIHOLE_V5_MAX_RESPONSE_BYTES } from './pihole';
import { ResponseTooLargeError } from '../urlSafety';

describe('PiHoleProvider reply cap', () => {
  beforeEach(() => {
    mocks.requestJson.mockReset();
    mocks.requestJson.mockResolvedValue({ data: [] });
  });

  it('allows the unpaged 24 h query log (128 MiB) on getAllQueries', async () => {
    const provider = new PiHoleProvider('key', { apiEndpoint: 'https://pihole.example.test' });
    await provider.syncEvents(new Date(0), new Date());
    expect(PIHOLE_V5_MAX_RESPONSE_BYTES).toBe(128 * 1024 * 1024);
    expect(mocks.requestJson.mock.calls[0]![1].maxBytes).toBe(128 * 1024 * 1024);
  });

  // #12823: without from/until, v5 returns the whole 24 h log on every sync.
  it('asks for only the sync window (from/until, whole unix seconds)', async () => {
    const provider = new PiHoleProvider('key', { apiEndpoint: 'https://pihole.example.test' });
    const since = new Date('2026-11-29T10:00:00.250Z');
    const until = new Date('2026-11-29T10:15:30.750Z');

    await provider.syncEvents(since, until);

    const url = mocks.requestJson.mock.calls[0]![0] as URL;
    expect(url.searchParams.get('getAllQueries')).toBe('true');
    // Floor the start and ceil the end so a sub-second edge row is never cut off.
    expect(url.searchParams.get('from')).toBe(String(Math.floor(since.getTime() / 1000)));
    expect(url.searchParams.get('until')).toBe(String(Math.ceil(until.getTime() / 1000)));
  });

  it('still drops rows outside [since, until] that the whole-second window lets through', async () => {
    const since = new Date('2026-11-29T10:00:00.250Z');
    const until = new Date('2026-11-29T10:15:30.750Z');
    const sinceSec = Math.floor(since.getTime() / 1000);
    const untilSec = Math.ceil(until.getTime() / 1000);
    mocks.requestJson.mockResolvedValue({
      data: [
        [sinceSec, 'A', 'before.example', '10.0.0.1', 'OK'], // floored start: 250 ms before `since`
        [sinceSec + 1, 'A', 'inside.example', '10.0.0.1', 'OK'],
        [untilSec, 'A', 'after.example', '10.0.0.1', 'OK'] // ceiled end: 250 ms after `until`
      ]
    });
    const provider = new PiHoleProvider('key', { apiEndpoint: 'https://pihole.example.test' });

    const events = await provider.syncEvents(since, until);

    expect(events.map((e) => e.domain)).toEqual(['inside.example']);
  });

  it('says the reply was too large when the query log exceeds the cap', async () => {
    mocks.requestJson.mockRejectedValue(new ResponseTooLargeError(PIHOLE_V5_MAX_RESPONSE_BYTES));
    const provider = new PiHoleProvider('key', { apiEndpoint: 'https://pihole.example.test' });

    const err = await provider.syncEvents(new Date(0), new Date()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/too large/i);
    expect((err as Error).message).toContain('128 MiB');
    expect((err as Error).cause).toBeInstanceOf(ResponseTooLargeError);
  });

  it('passes other request errors through unchanged', async () => {
    const boom = new Error('request timed out after 20000ms');
    mocks.requestJson.mockRejectedValue(boom);
    const provider = new PiHoleProvider('key', { apiEndpoint: 'https://pihole.example.test' });

    await expect(provider.syncEvents(new Date(0), new Date())).rejects.toBe(boom);
  });
});

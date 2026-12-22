import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import * as downloads from './publicDownloadResponses';
import { metricsRegistry } from './metricsRegistry';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type TestHooks = {
  _setPublicDownloadIdleTimeoutForTest?: (ms: number | null) => void;
  _setPublicDownloadProgressFloorForTest?: (floor: { windowMs: number; minBytes: number } | null) => void;
};
type Stats = ReturnType<typeof downloads.getPublicDownloadStats>;
const stats = (): Stats => downloads.getPublicDownloadStats();

/** A request as the download routes see it: method, no forwarded headers, a TCP peer. */
function requestFrom(ip: string, method = 'GET'): Context {
  return {
    req: { method, header: () => undefined },
    env: { incoming: { socket: { remoteAddress: ip } } },
    json: (body: unknown, status: number, headers?: Record<string, string>) =>
      new Response(JSON.stringify(body), { status, headers }),
  } as unknown as Context;
}

/** A body that never ends: one 64 KiB chunk per read. */
const endlessBody = () => {
  const chunk = new Uint8Array(64 * 1024);
  return new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(chunk); } }, { highWaterMark: 0 });
};

const hooks = downloads as unknown as TestHooks;

describe('public download slots', () => {
  afterEach(() => {
    vi.useRealTimers();
    hooks._setPublicDownloadIdleTimeoutForTest?.(null);
    hooks._setPublicDownloadProgressFloorForTest?.(null);
    delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
    delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE;
    delete process.env.PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE;
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('releases the slot of a reader that stops reading, and errors its body', async () => {
    expect(hooks._setPublicDownloadIdleTimeoutForTest).toBeTypeOf('function');
    hooks._setPublicDownloadIdleTimeoutForTest!(50);
    const before = downloads.getPublicDownloadStats().inFlight;

    const slot = downloads.tryAcquirePublicDownloadSlot();
    expect(slot).not.toBeNull();
    let sourceCancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    const body = downloads.holdSlotUntilDone(source, slot!);
    const reader = body.getReader();
    await reader.read(); // one read, then the reader stalls
    expect(downloads.getPublicDownloadStats().inFlight).toBe(before + 1);

    await sleep(150);
    expect(downloads.getPublicDownloadStats().inFlight).toBe(before);
    expect(sourceCancelled).toBe(true);
    await expect(reader.read()).rejects.toThrow(/idle/i);
    expect(downloads.getPublicDownloadStats().releasedIdle).toBeGreaterThanOrEqual(1);
  });

  it('keeps the slot of a reader that keeps reading', async () => {
    hooks._setPublicDownloadIdleTimeoutForTest?.(80);
    const before = downloads.getPublicDownloadStats().inFlight;
    const slot = downloads.tryAcquirePublicDownloadSlot()!;
    const body = downloads.holdSlotUntilDone(downloads.sharedBufferStream(new Uint8Array(64 * 1024 * 8), 64 * 1024), slot);
    const reader = body.getReader();
    for (let i = 0; i < 4; i++) {
      await reader.read();
      await sleep(40); // under the idle timeout between reads
    }
    expect(downloads.getPublicDownloadStats().inFlight).toBe(before + 1);
    await reader.cancel();
    expect(downloads.getPublicDownloadStats().inFlight).toBe(before);
  });
});

describe('public download slots per source', () => {
  afterEach(() => {
    delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
    delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE;
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('defaults to 64 downloads in flight per source, set by PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE', () => {
    const perSource = (downloads as unknown as { publicDownloadMaxInFlightPerSource?: () => number })
      .publicDownloadMaxInFlightPerSource;
    expect(perSource).toBeTypeOf('function');
    expect(perSource!()).toBe(64);
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE = '12';
    expect(perSource!()).toBe(12);
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE = 'nope';
    expect(perSource!()).toBe(64);
  });

  it('one source with slow readers cannot take every slot: a second source is still served', async () => {
    process.env.TRUST_PROXY_HEADERS = 'false';
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '8';
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE = '3';
    const refusedBefore = stats().refusedSourceBusy ?? 0;

    const fromOne = Array.from({ length: 6 }, () =>
      downloads.publicDownloadResponse(requestFrom('203.0.113.7'), endlessBody, { headers: {} }));
    // Each held response is a slow reader: one chunk read, then nothing.
    for (const r of fromOne) if (r.status === 200) await r.body!.getReader().read();

    expect(fromOne.map((r) => r.status)).toEqual([200, 200, 200, 503, 503, 503]);
    expect(fromOne[3]!.headers.get('Retry-After')).toBe('10');
    expect((stats().refusedSourceBusy ?? 0) - refusedBefore).toBe(3);

    const fromTwo = downloads.publicDownloadResponse(requestFrom('198.51.100.9'), endlessBody, { headers: {} });
    expect(fromTwo.status).toBe(200);

    for (const r of [...fromOne, fromTwo]) await r.body?.cancel().catch(() => undefined);
  });

  it('counts addresses in one IPv6 /64 as one source, the rule the route limiters use', async () => {
    process.env.TRUST_PROXY_HEADERS = 'false';
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE = '2';
    const a = downloads.publicDownloadResponse(requestFrom('2001:db8:1:2::1'), endlessBody, { headers: {} });
    const b = downloads.publicDownloadResponse(requestFrom('2001:db8:1:2::ffff'), endlessBody, { headers: {} });
    const c = downloads.publicDownloadResponse(requestFrom('2001:db8:1:2:abcd::9'), endlessBody, { headers: {} });
    expect([a.status, b.status, c.status]).toEqual([200, 200, 503]);
    await a.body!.cancel();
    // A released slot is free for the same source again.
    const d = downloads.publicDownloadResponse(requestFrom('2001:db8:1:2::1'), endlessBody, { headers: {} });
    expect(d.status).toBe(200);
    for (const r of [b, c, d]) await r.body?.cancel().catch(() => undefined);
  });
});

describe('public download progress floor', () => {
  afterEach(() => {
    vi.useRealTimers();
    hooks._setPublicDownloadIdleTimeoutForTest?.(null);
    hooks._setPublicDownloadProgressFloorForTest?.(null);
    delete process.env.PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE;
  });

  it('defaults to 1 MiB per minute, set by PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE (0 turns it off)', () => {
    const floor = (downloads as unknown as { publicDownloadMinBytesPerMinute?: () => number })
      .publicDownloadMinBytesPerMinute;
    expect(floor).toBeTypeOf('function');
    expect(floor!()).toBe(1024 * 1024);
    process.env.PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE = '0';
    expect(floor!()).toBe(0);
    process.env.PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE = '-5';
    expect(floor!()).toBe(1024 * 1024);
  });

  it('ends a response that delivers less than the floor in a window, and releases its slot', async () => {
    expect(hooks._setPublicDownloadProgressFloorForTest).toBeTypeOf('function');
    vi.useFakeTimers();
    // The idle cut-off is far away: only the floor can end this response.
    hooks._setPublicDownloadIdleTimeoutForTest!(60_000);
    hooks._setPublicDownloadProgressFloorForTest!({ windowMs: 1_000, minBytes: 256 * 1024 });
    const before = stats();

    const slot = downloads.tryAcquirePublicDownloadSlot()!;
    const reader = downloads.holdSlotUntilDone(endlessBody(), slot).getReader();
    // 64 KiB every 400 ms: well under 256 KiB per second, but never idle.
    for (let i = 0; i < 2; i++) {
      await reader.read();
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(stats().inFlight).toBe(before.inFlight + 1);
    await vi.advanceTimersByTimeAsync(400);

    expect(stats().inFlight).toBe(before.inFlight);
    expect(stats().releasedSlow - (before.releasedSlow ?? 0)).toBe(1);
    await expect(reader.read()).rejects.toThrow(/too slow/i);
  });

  it('keeps a response that stays above the floor', async () => {
    vi.useFakeTimers();
    hooks._setPublicDownloadIdleTimeoutForTest!(60_000);
    hooks._setPublicDownloadProgressFloorForTest!({ windowMs: 1_000, minBytes: 256 * 1024 });
    const before = stats();

    const slot = downloads.tryAcquirePublicDownloadSlot()!;
    const reader = downloads.holdSlotUntilDone(endlessBody(), slot).getReader();
    // 5 x 64 KiB every 500 ms: 640 KiB per second, for five windows.
    for (let tick = 0; tick < 10; tick++) {
      for (let i = 0; i < 5; i++) await reader.read();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(stats().inFlight).toBe(before.inFlight + 1);
    expect(stats().releasedSlow).toBe(before.releasedSlow);
    await reader.cancel();
    expect(stats().inFlight).toBe(before.inFlight);
  });
});

describe('public download errors and metrics', () => {
  it('releases the slot and counts it when the source errors in the middle of the body', async () => {
    const before = stats();
    const slot = downloads.tryAcquirePublicDownloadSlot()!;
    let reads = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads > 2) {
          controller.error(new Error('object storage connection reset'));
          return;
        }
        controller.enqueue(new Uint8Array(1024));
      },
    }, { highWaterMark: 0 });
    const reader = downloads.holdSlotUntilDone(source, slot).getReader();
    await reader.read();
    await reader.read();
    expect(stats().inFlight).toBe(before.inFlight + 1);

    await expect(reader.read()).rejects.toThrow(/connection reset/);
    expect(stats().inFlight).toBe(before.inFlight);
    expect(stats().releasedError - (before.releasedError ?? 0)).toBe(1);
  });

  it('publishes its counters on the service metrics registry', async () => {
    const text = await metricsRegistry.metrics();
    expect(text).toMatch(/^breeze_public_download_in_flight \d+$/m);
    expect(text).toMatch(/^breeze_public_download_served_total \d+$/m);
    for (const reason of ['process_cap', 'source_cap']) {
      expect(text).toMatch(new RegExp(`^breeze_public_download_refused_total\\{reason="${reason}"\\} \\d+$`, 'm'));
    }
    for (const reason of ['idle', 'slow', 'error', 'collector']) {
      expect(text).toMatch(new RegExp(`^breeze_public_download_released_total\\{reason="${reason}"\\} \\d+$`, 'm'));
    }
  });
});

describe('a response ended for being slow or idle closes its connection', () => {
  afterEach(() => {
    vi.useRealTimers();
    hooks._setPublicDownloadIdleTimeoutForTest?.(null);
    hooks._setPublicDownloadProgressFloorForTest?.(null);
    delete process.env.TRUST_PROXY_HEADERS;
  });

  // The server writes the body only as fast as the socket drains, so while a
  // slow client's socket is full nothing is reading the body: ending the body
  // alone would leave the connection open until the client drained it.
  function requestWithConnection(ip: string) {
    const destroy = vi.fn();
    const c = requestFrom(ip) as unknown as { env: Record<string, unknown> };
    c.env.outgoing = { destroy };
    return { c: c as unknown as Context, destroy };
  }

  it('destroys the connection when the progress floor ends the response', async () => {
    vi.useFakeTimers();
    process.env.TRUST_PROXY_HEADERS = 'false';
    hooks._setPublicDownloadIdleTimeoutForTest!(60_000);
    hooks._setPublicDownloadProgressFloorForTest!({ windowMs: 1_000, minBytes: 256 * 1024 });
    const { c, destroy } = requestWithConnection('203.0.113.40');
    const res = downloads.publicDownloadResponse(c, endlessBody, { headers: {} });
    await res.body!.getReader().read();
    // No further read: the adapter is waiting for the socket to drain.
    await vi.advanceTimersByTimeAsync(1_100);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(String(destroy.mock.calls[0]![0])).toMatch(/too slow/i);
  });

  it('destroys the connection when the idle cut-off ends the response', async () => {
    vi.useFakeTimers();
    process.env.TRUST_PROXY_HEADERS = 'false';
    hooks._setPublicDownloadIdleTimeoutForTest!(500);
    hooks._setPublicDownloadProgressFloorForTest!({ windowMs: 60_000, minBytes: 0 });
    const { c, destroy } = requestWithConnection('203.0.113.41');
    const res = downloads.publicDownloadResponse(c, endlessBody, { headers: {} });
    await res.body!.getReader().read();
    await vi.advanceTimersByTimeAsync(600);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(String(destroy.mock.calls[0]![0])).toMatch(/idle/i);
  });

  it('does not destroy the connection of a response read to the end', async () => {
    process.env.TRUST_PROXY_HEADERS = 'false';
    const { c, destroy } = requestWithConnection('203.0.113.42');
    const res = downloads.publicDownloadResponse(c, () => downloads.sharedBufferStream(new Uint8Array(1024)), { headers: {} });
    await res.arrayBuffer();
    expect(destroy).not.toHaveBeenCalled();
  });
});

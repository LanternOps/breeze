/**
 * Shared send path for the public (no-credential) installer and binary
 * downloads: agent/watchdog/backup/helper binaries, the MSI, the macOS
 * package, the Helper installer, the Quick Support client and the Viewer.
 *
 * - A cached installer (one shared, process-lifetime Buffer) is sent as a
 *   stream of views into that buffer: no per-response copy.
 * - A file or object-storage stream is bridged with back-pressure, so a slow
 *   reader holds a bounded window of the file, not all of it.
 * - At most `PUBLIC_DOWNLOAD_MAX_IN_FLIGHT` (default 256) such responses are in
 *   flight at once across the process, and at most
 *   `PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE` (default 64) for one source
 *   (client address, an IPv6 /64 counted as one, the rule the route limiters
 *   use). Past either a request is refused with 503 and Retry-After, and the
 *   refusal is counted.
 * - A response that delivers less than `PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE`
 *   (default 1 MiB) in any one-minute window is ended and its slot released,
 *   so a reader that drains just enough to dodge the idle cut-off still cannot
 *   hold a slot for long. 1 MiB a minute is about 140 kbit/s; a 256 MiB
 *   installer completes at that rate in about 4 h 16 min.
 *
 * A slot is held from the moment a response body is created until it is read
 * to the end, cancelled (client went away) or errors. A reader that takes no
 * chunk for PUBLIC_DOWNLOAD_IDLE_TIMEOUT_MS (the client stopped draining the
 * socket, or the body was dropped unread) has its body ended with an error and
 * its slot released; a body garbage-collected unreleased releases its slot
 * too. A slot cannot leak for good, and a stalled reader cannot hold one.
 */
import type { Context } from 'hono';
import { Readable } from 'node:stream';
import { Counter, Gauge } from 'prom-client';
import { getTrustedClientIp, rateLimitIpKey } from './clientIp';
import { metricsRegistry } from './metricsRegistry';

export const PUBLIC_DOWNLOAD_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = 256;
/**
 * A quarter of the process cap: one source can never hold more than a quarter
 * of the slots, and an office rolling out many machines behind one address
 * still downloads 64 at a time (more than that share one uplink and gain
 * nothing; the rest wait out the 503 and retry).
 */
export const DEFAULT_PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE = 64;
/** Progress floor: bytes a response must deliver in each window. */
export const DEFAULT_PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE = 1024 * 1024;
export const PUBLIC_DOWNLOAD_PROGRESS_WINDOW_MS = 60_000;
export const PUBLIC_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS = 10;
/**
 * A reader that takes no chunk for this long has stalled: one 64 KiB chunk in
 * two minutes is about 0.5 KiB/s.
 */
export const PUBLIC_DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;

let inFlight = 0;
const inFlightBySource = new Map<string, number>();
let idleTimeoutMs = PUBLIC_DOWNLOAD_IDLE_TIMEOUT_MS;
let progressFloorOverride: { windowMs: number; minBytes: number } | null = null;
const stats = {
  /** Refused at the process cap. */
  refusedBusy: 0,
  /** Refused at the per-source cap. */
  refusedSourceBusy: 0,
  served: 0,
  releasedByCollector: 0,
  releasedIdle: 0,
  /** Ended for delivering less than the progress floor in a window. */
  releasedSlow: 0,
  /** Ended because the source (file, object storage, upstream) errored. */
  releasedError: 0,
};

/** Test-only: shorten the idle timeout (null restores the default). */
export function _setPublicDownloadIdleTimeoutForTest(ms: number | null): void {
  idleTimeoutMs = ms ?? PUBLIC_DOWNLOAD_IDLE_TIMEOUT_MS;
}

/** Test-only: set the progress floor's window and minimum (null restores the default). */
export function _setPublicDownloadProgressFloorForTest(floor: { windowMs: number; minBytes: number } | null): void {
  progressFloorOverride = floor;
}

/** Read per request so an operator change applies without a restart in tests. */
export function publicDownloadMaxInFlight(): number {
  const raw = process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT?.trim();
  if (!raw) return DEFAULT_PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
}

function positiveIntegerEnv(name: string, fallback: number, allowZero = false): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  if (parsed > 0 || (allowZero && parsed === 0)) return parsed;
  return fallback;
}

/** Read per request, like the process cap. */
export function publicDownloadMaxInFlightPerSource(): number {
  return positiveIntegerEnv('PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE', DEFAULT_PUBLIC_DOWNLOAD_MAX_IN_FLIGHT_PER_SOURCE);
}

/** Bytes a response must deliver per minute; 0 turns the floor off. */
export function publicDownloadMinBytesPerMinute(): number {
  return positiveIntegerEnv('PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE', DEFAULT_PUBLIC_DOWNLOAD_MIN_BYTES_PER_MINUTE, true);
}

function progressFloor(): { windowMs: number; minBytes: number } {
  return progressFloorOverride ?? {
    windowMs: PUBLIC_DOWNLOAD_PROGRESS_WINDOW_MS,
    minBytes: publicDownloadMinBytesPerMinute(),
  };
}

/** The source a download is counted against: the client address, as the route limiters key it. */
export function publicDownloadSourceKey(c: Context): string {
  return rateLimitIpKey(getTrustedClientIp(c, 'unknown'));
}

export interface PublicDownloadSlot {
  /** Idempotent. */
  release(): void;
}

interface SlotState {
  released: boolean;
  source: string | null;
}

function releaseState(state: SlotState): void {
  if (state.released) return;
  state.released = true;
  inFlight--;
  if (state.source !== null) {
    const held = (inFlightBySource.get(state.source) ?? 1) - 1;
    if (held > 0) inFlightBySource.set(state.source, held);
    else inFlightBySource.delete(state.source);
  }
}

const collector = new FinalizationRegistry<SlotState>((state) => {
  if (!state.released) stats.releasedByCollector++;
  releaseState(state);
});

type AcquireResult = { slot: PublicDownloadSlot } | { refused: 'process' | 'source' };

function acquire(source: string | null): AcquireResult {
  if (inFlight >= publicDownloadMaxInFlight()) return { refused: 'process' };
  if (source !== null && (inFlightBySource.get(source) ?? 0) >= publicDownloadMaxInFlightPerSource()) {
    return { refused: 'source' };
  }
  inFlight++;
  if (source !== null) inFlightBySource.set(source, (inFlightBySource.get(source) ?? 0) + 1);
  stats.served++;
  const state: SlotState = { released: false, source };
  return { slot: { state, release: () => releaseState(state) } as PublicDownloadSlot };
}

/**
 * Take one in-flight slot, or null when the process (or, given a source key,
 * that source) is at its cap.
 */
export function tryAcquirePublicDownloadSlot(source: string | null = null): PublicDownloadSlot | null {
  const result = acquire(source);
  return 'slot' in result ? result.slot : null;
}

/**
 * Take the slot for request `c` before any upstream work. Returns the busy
 * refusal past either cap, `slot: null` for a HEAD (which takes no slot), or
 * the slot to hand to `publicDownloadResponse`. The caller releases the slot
 * on any path that does not reach `publicDownloadResponse`.
 *
 * `headTakesSlot`: a route whose HEAD still opens the upstream read (it needs
 * the upstream headers) reserves a slot for HEAD too, so a HEAD is capped like
 * a GET; `publicDownloadResponse` gives it back once the headers are built.
 */
export function reservePublicDownloadSlot(
  c: Context,
  opts: { headTakesSlot?: boolean } = {},
): { busy: Response; slot?: undefined } | { busy?: undefined; slot: PublicDownloadSlot | null } {
  if (c.req.method === 'HEAD' && !opts.headTakesSlot) return { slot: null };
  const result = acquire(publicDownloadSourceKey(c));
  if ('slot' in result) return { slot: result.slot };
  return { busy: publicDownloadBusyResponse(c, result.refused) };
}

/** How long a download may wait for its upstream (object storage, release host) to respond. */
export const PUBLIC_DOWNLOAD_UPSTREAM_DEADLINE_MS = 30_000;

/**
 * An abort signal for the upstream call a download makes while it holds a
 * slot but has no response yet. It aborts when the client goes away or the
 * deadline passes, so a stalled upstream cannot keep the slot. Call `done()`
 * as soon as the upstream has answered: the upstream body is read under the
 * same signal, and from then on the body's own idle and progress limits
 * govern it, so the deadline must not cut a download already streaming.
 */
export function upstreamResponseDeadline(
  c: Context,
  ms: number = PUBLIC_DOWNLOAD_UPSTREAM_DEADLINE_MS,
): { signal: AbortSignal; done(): void } {
  const controller = new AbortController();
  const clientSignal = c.req.raw.signal as AbortSignal | undefined;
  const onClientAbort = () => controller.abort(clientSignal?.reason);
  if (clientSignal?.aborted) onClientAbort();
  else clientSignal?.addEventListener('abort', onClientAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The download upstream did not respond in time', 'TimeoutError'));
  }, ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      clientSignal?.removeEventListener('abort', onClientAbort);
    },
  };
}

/** The refusal sent past a cap: 503 with a retry hint. Counted by cap. */
export function publicDownloadBusyResponse(c: Context, cap: 'process' | 'source' = 'process'): Response {
  if (cap === 'source') stats.refusedSourceBusy++;
  else stats.refusedBusy++;
  return c.json(
    { error: 'Server busy', message: 'Too many downloads are in progress. Retry shortly.' },
    503,
    { 'Retry-After': String(PUBLIC_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS) },
  );
}

/**
 * Stream a shared buffer as views into it, one bounded chunk per read, so
 * nothing is copied and nothing is read ahead of the consumer.
 */
export function sharedBufferStream(
  buffer: Uint8Array,
  chunkBytes: number = PUBLIC_DOWNLOAD_CHUNK_BYTES,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= buffer.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkBytes, buffer.byteLength);
        controller.enqueue(buffer.subarray(offset, end));
        offset = end;
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Bridge a Node stream (file, object storage) to a web stream with
 * back-pressure: the source is paused while the consumer is not reading.
 */
export function nodeReadableStream(stream: Readable): ReadableStream<Uint8Array> {
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}

/**
 * Wrap `body` so `slot` is released exactly once when it is read to the end,
 * cancelled or errors, when the reader stalls past the idle timeout, when it
 * delivers less than the progress floor in a window, or when the wrapper is
 * garbage-collected unreleased. `onCutOff` runs when the idle timeout or the
 * floor ends the body (publicDownloadResponse closes the connection there).
 */
export function holdSlotUntilDone(
  body: ReadableStream<Uint8Array>,
  slot: PublicDownloadSlot,
  onCutOff?: (err: Error) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let floorTimer: ReturnType<typeof setInterval> | null = null;
  let bytesThisWindow = 0;
  let finished = false;
  const finish = () => {
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (floorTimer) clearInterval(floorTimer);
    floorTimer = null;
    slot.release();
  };
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  // Ends the body for being idle or too slow. The server writes the body only
  // as fast as the socket drains, so a slow client's full socket means nobody
  // is reading the body to see the error: `onCutOff` closes the connection.
  const endWith = (err: Error) => {
    finish();
    void reader.cancel(err).catch(() => undefined);
    try {
      controllerRef?.error(err);
    } catch {
      // already closed
    }
    try {
      onCutOff?.(err);
    } catch {
      // the connection is already gone
    }
  };
  // Checked at the end of every window: a response that handed the client
  // less than the floor in that window is too slow to keep its slot.
  const armFloorTimer = () => {
    const floor = progressFloor();
    if (floor.minBytes <= 0) return;
    floorTimer = setInterval(() => {
      if (finished) return;
      if (bytesThisWindow < floor.minBytes) {
        stats.releasedSlow++;
        endWith(new Error('Download too slow: less than the minimum transfer rate'));
        return;
      }
      bytesThisWindow = 0;
    }, floor.windowMs);
    floorTimer.unref?.();
  };
  // (Re)armed on every chunk handed to the reader. With highWaterMark 0 a
  // chunk is only pulled when the reader asks for one, so the timer measures
  // how long the client has gone without draining.
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (finished) return;
      stats.releasedIdle++;
      endWith(new Error('Download idle timeout: the client stopped reading'));
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const wrapped = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        armIdleTimer();
        armFloorTimer();
      },
      async pull(controller) {
        if (finished) return;
        try {
          const { done, value } = await reader.read();
          if (finished) return;
          if (done) {
            finish();
            controller.close();
            return;
          }
          bytesThisWindow += value.byteLength;
          controller.enqueue(value);
          armIdleTimer();
        } catch (err) {
          if (finished) return;
          stats.releasedError++;
          finish();
          controller.error(err);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const state = (slot as { state?: SlotState }).state;
  if (state) collector.register(wrapped, state);
  return wrapped;
}

/**
 * Build a public download response. Takes a slot for the request's source (or
 * answers 503 past a cap), opens the body only once a slot is held, and
 * releases the slot if the body cannot be opened. A slot already taken with
 * `reservePublicDownloadSlot` may be passed in `init.slot`. A HEAD request gets
 * the headers with no body and no slot. `openBody` may throw; the slot is
 * released and the error rethrown.
 */
export function publicDownloadResponse(
  c: Context,
  openBody: () => ReadableStream<Uint8Array>,
  init: { headers: Record<string, string>; status?: number; slot?: PublicDownloadSlot | null },
): Response {
  const status = init.status ?? 200;
  if (c.req.method === 'HEAD') {
    init.slot?.release();
    return new Response(null, { status, headers: init.headers });
  }
  let slot: PublicDownloadSlot;
  if (init.slot) {
    slot = init.slot;
  } else {
    const reserved = reservePublicDownloadSlot(c);
    if (reserved.busy) return reserved.busy;
    slot = reserved.slot!;
  }
  let body: ReadableStream<Uint8Array>;
  try {
    body = openBody();
  } catch (err) {
    slot.release();
    throw err;
  }
  const outgoing = (c.env as { outgoing?: { destroy?: (err?: Error) => void } } | undefined)?.outgoing;
  const closeConnection = typeof outgoing?.destroy === 'function'
    ? (err: Error) => outgoing.destroy!(err)
    : undefined;
  return new Response(holdSlotUntilDone(body, slot, closeConnection), { status, headers: init.headers });
}

/** Health-check / metrics view. */
export function getPublicDownloadStats(): {
  inFlight: number;
  maxInFlight: number;
  maxInFlightPerSource: number;
  sources: number;
  served: number;
  refusedBusy: number;
  refusedSourceBusy: number;
  releasedByCollector: number;
  releasedIdle: number;
  releasedSlow: number;
  releasedError: number;
} {
  return {
    inFlight,
    maxInFlight: publicDownloadMaxInFlight(),
    maxInFlightPerSource: publicDownloadMaxInFlightPerSource(),
    sources: inFlightBySource.size,
    ...stats,
  };
}

// Published on the shared registry the API's /metrics scrape renders. Read at
// scrape time from the counters above; nothing here runs on a request path.
if (!metricsRegistry.getSingleMetric('breeze_public_download_in_flight')) {
  new Gauge({
    name: 'breeze_public_download_in_flight',
    help: 'Public installer and binary download responses this process is sending now',
    registers: [metricsRegistry],
    collect() {
      this.set(inFlight);
    },
  });
  new Counter({
    name: 'breeze_public_download_served_total',
    help: 'Public download responses this process started sending; monotonic',
    registers: [metricsRegistry],
    collect() {
      this.reset();
      this.inc(stats.served);
    },
  });
  new Counter({
    name: 'breeze_public_download_refused_total',
    help: 'Public downloads refused with 503, by the cap that refused them (process_cap, source_cap); monotonic',
    labelNames: ['reason'] as const,
    registers: [metricsRegistry],
    collect() {
      this.reset();
      this.inc({ reason: 'process_cap' }, stats.refusedBusy);
      this.inc({ reason: 'source_cap' }, stats.refusedSourceBusy);
    },
  });
  new Counter({
    name: 'breeze_public_download_released_total',
    help: 'Public download responses ended before the client read them to the end, by cause (idle, slow, error, collector); monotonic',
    labelNames: ['reason'] as const,
    registers: [metricsRegistry],
    collect() {
      this.reset();
      this.inc({ reason: 'idle' }, stats.releasedIdle);
      this.inc({ reason: 'slow' }, stats.releasedSlow);
      this.inc({ reason: 'error' }, stats.releasedError);
      this.inc({ reason: 'collector' }, stats.releasedByCollector);
    },
  });
}

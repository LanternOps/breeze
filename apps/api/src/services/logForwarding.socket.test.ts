/**
 * bulkIndexToEndpoint over the real safeFetch against a local server, so what
 * is read from the socket is measured rather than what a mocked Response
 * hands back. The address policy sees a public test record; only the final TCP
 * dial is redirected to the loopback server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo, LookupFunction } from 'net';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  assertOutsideHeldDbContext: vi.fn(),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { bulkIndexToEndpoint, LOG_FORWARDING_MAX_RESPONSE_BYTES } from './logForwarding';
import { __setLookupForTests } from './urlSafety';

const realRequest = http.request;
const CHUNK = Buffer.alloc(64 * 1024, 'x');

function dialLoopback(): void {
  vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
    const pinned = options.lookup!;
    const toLoopback: LookupFunction = (host, opts, done) => {
      const callback = (typeof opts === 'function' ? opts : done) as (...a: unknown[]) => void;
      pinned(host, { all: true }, (err) => {
        if (err) return callback(err);
        if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
          callback(null, [{ address: '127.0.0.1', family: 4 }]);
          return;
        }
        callback(null, '127.0.0.1', 4);
      });
    };
    return realRequest({ ...options, lookup: toLoopback }, cb);
  }) as never);
}

interface Sink {
  port: number;
  /** Body bytes the server handed to the socket before it finished or the peer left. */
  sent: () => number;
  /** True once the whole body was written and ended. */
  completed: () => boolean;
  /** Resolves when the response is over, either way. */
  done: () => Promise<void>;
  close: () => Promise<void>;
}

/** A server that answers `status` and streams `total` bytes, honouring backpressure. */
async function streamingSink(status: number, total: number, contentType = 'text/plain'): Promise<Sink> {
  let sent = 0;
  let completed = false;
  let resolveDone!: () => void;
  const finished = new Promise<void>((resolve) => { resolveDone = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(status, { 'content-type': contentType });
      res.on('close', () => resolveDone());
      while (sent < total && !res.destroyed) {
        const piece = CHUNK.subarray(0, Math.min(CHUNK.length, total - sent));
        const more = res.write(piece);
        sent += piece.length;
        if (!more) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
        }
      }
      if (!res.destroyed) {
        res.end(() => { completed = true; });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sent: () => sent,
    completed: () => completed,
    done: () => finished,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function oneShot(status: number, body: string): Promise<Sink> {
  let completed = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body, () => { completed = true; });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sent: () => Buffer.byteLength(body),
    completed: () => completed,
    done: async () => {},
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const event = {
  deviceId: 'd1',
  orgId: 'o1',
  hostname: 'host-1',
  category: 'system',
  level: 'info',
  source: 'agent',
  message: 'hello',
  timestamp: '2026-03-31T12:00:00.000Z',
};

const configFor = (port: number) => ({
  enabled: true,
  elasticsearchUrl: `http://logs.test:${port}`,
  indexPrefix: 'breeze-logs',
});

describe('bulkIndexToEndpoint over a real socket', () => {
  let sink: Sink | undefined;

  beforeEach(() => {
    __setLookupForTests(async () => [{ address: '8.8.4.4', family: 4 }]);
    dialLoopback();
  });

  afterEach(async () => {
    __setLookupForTests(null);
    vi.restoreAllMocks();
    await sink?.close();
    sink = undefined;
  });

  it('stops reading a long refusal body near its start and drops the connection', async () => {
    const total = 6 * 1024 * 1024;
    sink = await streamingSink(400, total);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await bulkIndexToEndpoint(configFor(sink.port), [event])).toEqual({ indexed: 0, errors: 1 });
    await sink.done();

    expect(sink.completed()).toBe(false);
    // The client reads 4 KiB; what the server got onto the socket before the
    // drop is that read plus the loopback buffers (under 1 MiB where this was
    // written), far below the body's size. Half the body leaves room for
    // larger kernel buffers elsewhere.
    expect(sink.sent()).toBeLessThan(total / 2);
    expect(errors.mock.calls.flat().join(' ')).toMatch(/HTTP 400/);
  });

  it('keeps the message of a short refusal', async () => {
    sink = await oneShot(400, '{"error":"index_closed_exception"}');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await bulkIndexToEndpoint(configFor(sink.port), [event, event])).toEqual({ indexed: 0, errors: 2 });

    expect(errors.mock.calls.flat().join(' ')).toMatch(/HTTP 400.*index_closed_exception/);
  });

  it('indexes a batch the receiver acknowledges', async () => {
    sink = await oneShot(200, JSON.stringify({ errors: false, items: [{ index: { status: 201 } }] }));

    expect(await bulkIndexToEndpoint(configFor(sink.port), [event])).toEqual({ indexed: 1, errors: 0 });
    expect(sink.completed()).toBe(true);
  });

  it('still assumes indexed for a success reply that is not JSON', async () => {
    sink = await oneShot(200, 'ok');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await bulkIndexToEndpoint(configFor(sink.port), [event])).toEqual({ indexed: 1, errors: 0 });
  });

  it('drops the batch when a success reply runs past the response cap, and does not assume it indexed', async () => {
    sink = await streamingSink(200, LOG_FORWARDING_MAX_RESPONSE_BYTES + CHUNK.length, 'application/json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await bulkIndexToEndpoint(configFor(sink.port), [event, event])).toEqual({ indexed: 0, errors: 2 });

    expect(errors.mock.calls.flat().join(' ')).toMatch(/exceeded/);
    expect(warns.mock.calls.flat().join(' ')).not.toMatch(/assuming indexed/);
  });
});

/**
 * A connection attempt that fails at once is reported to the caller as that
 * connect error, and no error escapes the request.
 *
 * A connect can fail inside the connect call itself, before any packet is
 * sent. The tests produce that shape deterministically on any host: the
 * pinned lookup still runs, and its answer is handed to the socket as an
 * address the socket cannot use, so the TCP handle rejects the connect
 * synchronously (EINVAL). The substitute answers synchronously, as the pinned
 * lookup does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import https from 'https';
import net from 'net';
import type { AddressInfo, LookupFunction } from 'net';
import type { LookupAddress } from 'dns';
import {
  safeFetch,
  SsrfBlockedError,
  __setLookupForTests,
} from './urlSafety';

const realHttpRequest = http.request;
const realHttpsRequest = https.request;

type Route = 'fails-at-once' | { port: number };

const cleanups: Array<() => void | Promise<void>> = [];
/** Every socket a routed request was given, in order. */
let sockets: net.Socket[] = [];
let processErrors: unknown[] = [];
const trap = (err: unknown): void => {
  processErrors.push(err);
};

beforeEach(() => {
  processErrors = [];
  sockets = [];
  process.on('uncaughtException', trap);
  process.on('unhandledRejection', trap);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  process.off('uncaughtException', trap);
  process.off('unhandledRejection', trap);
  __setLookupForTests(null);
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

/** Let queued socket events (next ticks, immediates, a short real wait) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function resolvesTo(...ips: string[]): void {
  __setLookupForTests(async () =>
    ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
  );
}

async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function httpServer(): Promise<{ port: number; requests: () => number }> {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { port: (server.address() as AddressInfo).port, requests: () => requests };
}

/**
 * Wrap each request's own lookup. The pinned lookup still decides the address;
 * `routes` then decides what the socket is told, synchronously: an address it
 * cannot connect to at all, or loopback (the request's port is rewritten to
 * the local server's). Returns the addresses dialed, in order.
 */
function routeDials(routes: Record<string, Route>): string[] {
  const dialed: string[] = [];
  const install = (mod: typeof http | typeof https, real: typeof http.request) => {
    vi.spyOn(mod, 'request').mockImplementation(((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
      const pinned = options.lookup!;
      let route: Route | undefined;
      pinned(String(options.host), { all: true }, (err, addrs) => {
        if (err) throw err;
        const address = (addrs as unknown as LookupAddress[])[0]!.address;
        dialed.push(address);
        route = routes[address];
      });
      if (!route) throw new Error(`dialed an address with no route: ${dialed.at(-1)}`);
      const answer = route === 'fails-at-once'
        ? { address: '::1', family: 4 } // an IPv6 string as IPv4: the connect fails before any I/O
        : { address: '127.0.0.1', family: 4 };
      const lookup: LookupFunction = (_host, opts, done) => {
        const callback = (typeof opts === 'function' ? opts : done) as (...a: unknown[]) => void;
        if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
          callback(null, [answer]);
          return;
        }
        callback(null, answer.address, answer.family);
      };
      const port = route === 'fails-at-once' ? options.port : route.port;
      const req = real({ ...options, port, lookup }, cb);
      req.on('socket', (socket) => sockets.push(socket));
      return req;
    }) as never);
  };
  install(http, realHttpRequest);
  install(https, realHttpsRequest);
  return dialed;
}

async function failureOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the request to fail');
}

describe('safeFetch — a connect that fails at once', () => {
  for (const scheme of ['https', 'http'] as const) {
    it(`${scheme}: the caller gets the connect error and no error escapes the request`, async () => {
      routeDials({ '8.8.8.8': 'fails-at-once' });
      resolvesTo('8.8.8.8');

      const err = await failureOf(safeFetch(`${scheme}://connect-fails.example.test:8443/x`));
      await settle();

      expect(processErrors).toEqual([]);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TypeError);
      expect((err as NodeJS.ErrnoException).code).toBe('EINVAL');
      expect((err as Error).message).toMatch(/^connect EINVAL/);
    });
  }

  it('https: the next validated address is tried after one that fails at once', async () => {
    const refused = await closedPort();
    const dialed = routeDials({ '8.8.8.8': 'fails-at-once', '8.8.4.4': { port: refused } });
    resolvesTo('8.8.8.8', '8.8.4.4');

    const err = await failureOf(safeFetch('https://connect-fails.example.test/x'));
    await settle();

    expect(processErrors).toEqual([]);
    expect(dialed).toEqual(['8.8.8.8', '8.8.4.4']);
    expect((err as NodeJS.ErrnoException).code).toBe('ECONNREFUSED');
  });

  it('http: the next validated address answers after one that fails at once', async () => {
    const srv = await httpServer();
    const dialed = routeDials({ '8.8.8.8': 'fails-at-once', '8.8.4.4': { port: srv.port } });
    resolvesTo('8.8.8.8', '8.8.4.4');

    const res = await safeFetch('http://connect-fails.example.test/x');
    await settle();

    expect(processErrors).toEqual([]);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(dialed).toEqual(['8.8.8.8', '8.8.4.4']);
    expect(srv.requests()).toBe(1);
  });

  it('a socket error after the request ended is logged and handled', async () => {
    const warn = vi.mocked(console.warn);
    const srv = await httpServer();
    routeDials({ '8.8.8.8': { port: srv.port } });
    resolvesTo('8.8.8.8');

    const res = await safeFetch('http://late-error.example.test/x');
    expect(res.status).toBe(200);
    await settle();
    expect(sockets).toHaveLength(1);
    // Whatever Node does with the socket once the request is over (its own
    // forwarding listener is detached here), the socket keeps an error
    // listener of its own for its whole life.
    const socket = sockets[0]!;
    for (const listener of socket.listeners('error')) {
      if (listener.name === 'socketErrorListener') socket.off('error', listener as (err: Error) => void);
    }
    expect(socket.listenerCount('error')).toBeGreaterThan(0);

    socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await settle();

    expect(processErrors).toEqual([]);
    expect(warn.mock.calls.some(([line]) =>
      /connection error from late-error\.example\.test at 8\.8\.8\.8 after the request ended \(ECONNRESET/.test(String(line)),
    )).toBe(true);
  });

  it('a request aborted before its connection is opened dials nothing', async () => {
    let connections = 0;
    const server = net.createServer((sock) => {
      connections++;
      sock.on('error', () => {});
      sock.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    resolvesTo('8.8.8.8');
    const controller = new AbortController();
    // Abort in the same tick the request is created: before the socket is
    // handed its address.
    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
      const pinned = options.lookup!;
      const lookup: LookupFunction = (host, opts, done) =>
        pinned(host, opts as never, () => {
          const callback = (typeof opts === 'function' ? opts : done) as (...a: unknown[]) => void;
          if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
            return;
          }
          callback(null, '127.0.0.1', 4);
        });
      const req = realHttpRequest({ ...options, port, lookup }, cb);
      controller.abort();
      return req;
    }) as never);

    // A socket emits 'lookup' with an address at the moment it starts the connect.
    const emit = vi.spyOn(net.Socket.prototype, 'emit');

    const err = await failureOf(safeFetch('http://abort-early.example.test/x', { signal: controller.signal }));
    await settle();
    await new Promise((r) => setTimeout(r, 200)); // time for an accept, had a connect started

    expect(processErrors).toEqual([]);
    expect((err as Error).message).toBe('aborted');
    const dialedAddresses = emit.mock.calls
      .filter(([event, , address]) => event === 'lookup' && typeof address === 'string');
    expect(dialedAddresses).toEqual([]);
    expect(connections).toBe(0);
  });

  it('a blocked address is still refused before any dial', async () => {
    const dialed = routeDials({});
    resolvesTo('10.0.0.5');

    const err = await failureOf(safeFetch('https://connect-fails.example.test/x'));

    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect(dialed).toEqual([]);
  });
});

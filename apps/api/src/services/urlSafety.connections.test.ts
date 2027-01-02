/**
 * Which address a connection may be opened to, asserted on real sockets: for
 * every `safeFetch` request, and for the agents `createGuardedHttpAgents` hands
 * to clients that bring their own HTTP stack.
 *
 * Every safeFetch request must dial through its own pinned lookup and address
 * policy. A pooled keep-alive socket keyed only by host:port would let a later
 * request ride a connection that was opened (and approved) for an earlier
 * request under a different policy, to an address the later request never
 * checked.
 *
 * The policy sees test records (10.0.0.5 / 8.8.4.4); only the final TCP dial is
 * redirected to a local server, and every dial is recorded.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import http from 'http';
import https from 'https';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo, LookupFunction } from 'net';
import type { TLSSocket } from 'tls';
import { recordSocketDials } from '../__tests__/helpers/socketDials';
import {
  createGuardedHttpAgents,
  safeFetch,
  safeFetchFollowingRedirects,
  SsrfBlockedError,
  __setLookupForTests,
  type SsrfGuardOptions,
} from './urlSafety';

const realRequest = http.request;

/** Records the address each request's own lookup pinned, then dials loopback. */
function recordDials(): string[] {
  const dialed: string[] = [];
  vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
    const pinned = options.lookup!;
    const toLoopback: LookupFunction = (host, opts, done) => {
      const callback = (typeof opts === 'function' ? opts : done) as (...a: unknown[]) => void;
      pinned(host, { all: true }, (err, addrs) => {
        if (err) return callback(err);
        dialed.push((addrs as Array<{ address: string }>)[0]!.address);
        if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
          callback(null, [{ address: '127.0.0.1', family: 4 }]);
          return;
        }
        callback(null, '127.0.0.1', 4);
      });
    };
    return realRequest({ ...options, lookup: toLoopback }, cb);
  }) as never);
  return dialed;
}

async function keepAliveServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end('ok')
): Promise<{ port: number; connections: () => number; requests: () => number; close: () => Promise<void> }> {
  let connections = 0;
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    handler(req, res);
  });
  server.keepAliveTimeout = 30_000;
  server.on('connection', () => {
    connections++;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

describe('safeFetch — every request dials through its own pinned lookup', () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    __setLookupForTests(null);
    vi.restoreAllMocks();
    await close?.();
    close = undefined;
  });

  it('does not reuse a connection opened under a different address policy', async () => {
    const srv = await keepAliveServer();
    close = srv.close;
    const dialed = recordDials();
    const url = `http://pool.test:${srv.port}/x`;

    // Request 1: private-network opt-in, host resolves to an RFC1918 address.
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);
    const first = await safeFetch(url, { allowPrivateNetwork: true });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('ok');

    // Request 2: strict policy, host now resolves to a public address. It must
    // open its own connection to the address IT approved.
    __setLookupForTests(async () => [{ address: '8.8.4.4', family: 4 }]);
    const second = await safeFetch(url);
    expect(second.status).toBe(200);
    await second.text();

    expect(dialed).toEqual(['10.0.0.5', '8.8.4.4']);
    expect(srv.connections()).toBe(2);
    expect(srv.requests()).toBe(2);
  });

  it('a strict request refused by policy never reaches the server over an earlier connection', async () => {
    const srv = await keepAliveServer();
    close = srv.close;
    recordDials();
    const url = `http://pool.test:${srv.port}/x`;

    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);
    await (await safeFetch(url, { allowPrivateNetwork: true })).text();

    await expect(safeFetch(url)).rejects.toThrow(/resolved IPs for pool.test are private/);
    expect(srv.requests()).toBe(1);
  });

  it('each redirect hop dials through its own pinned lookup', async () => {
    const srv = await keepAliveServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/end' });
        res.end();
        return;
      }
      res.end('done');
    });
    close = srv.close;
    const dialed = recordDials();

    __setLookupForTests(async () => [{ address: '8.8.4.4', family: 4 }]);
    const res = await safeFetchFollowingRedirects(`http://pool.test:${srv.port}/start`);
    expect(await res.text()).toBe('done');

    expect(dialed).toEqual(['8.8.4.4', '8.8.4.4']);
    expect(srv.connections()).toBe(2);
  });
});

const STORAGE_HOST = 'storage.example.test';

/**
 * These cases go through real agents, sockets and servers, for every way in
 * which a host can be written.
 */
describe.each(['http', 'https'] as const)('createGuardedHttpAgents — %s connections', (scheme) => {
  const isHttps = scheme === 'https';
  let tls: { key: Buffer; cert: Buffer };
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'breeze-guarded-agents-'));
    try {
      const keyPath = join(dir, 'key.pem');
      const certPath = join(dir, 'cert.pem');
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
        '-subj', `/CN=${STORAGE_HOST}`,
        '-addext', `subjectAltName=DNS:${STORAGE_HOST},IP:10.0.0.5,IP:fd12::5,IP:::ffff:10.0.0.5,IP:8.8.8.8`,
        '-keyout', keyPath, '-out', certPath,
      ], { stdio: 'ignore' });
      tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    __setLookupForTests(null);
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function localServer() {
    const seen = { connections: 0, requests: 0, serverNames: [] as unknown[] };
    const onRequest: http.RequestListener = (req, res) => {
      seen.requests++;
      seen.serverNames.push((req.socket as TLSSocket).servername);
      res.end('ok');
    };
    const server = isHttps ? https.createServer(tls, onRequest) : http.createServer(onRequest);
    server.keepAliveTimeout = 30_000;
    server.on('connection', () => { seen.connections++; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    return { seen, port: (server.address() as AddressInfo).port };
  }

  /** The agent under test, plus the `host` of every connection it was asked to open. */
  function guardedAgent(opts?: SsrfGuardOptions): { agent: http.Agent; asked: unknown[] } {
    const pair = createGuardedHttpAgents(opts);
    const agent: http.Agent = isHttps ? pair.httpsAgent : pair.httpAgent;
    cleanups.push(async () => agent.destroy());
    const asked: unknown[] = [];
    const createConnection = agent.createConnection.bind(agent);
    agent.createConnection = (options, callback) => {
      asked.push(options.host);
      return createConnection(options, callback);
    };
    return { agent, asked };
  }

  /** One GET. `target` is a URL, or the bare `host` option some clients pass. */
  function get(
    agent: http.Agent,
    target: { url: string } | { host: string; port: number },
    extra: https.RequestOptions = {},
  ): Promise<{ status?: number; body: string }> {
    return new Promise((resolve, reject) => {
      const done = (res: http.IncomingMessage): void => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', reject);
      };
      const mod = isHttps ? https : http;
      const options: https.RequestOptions = { agent, ca: tls.cert, ...extra };
      const req = 'url' in target
        ? mod.get(new URL(target.url), options, done)
        : mod.get({ ...options, ...target }, done);
      req.on('error', reject);
    });
  }

  const target = (as: 'url' | 'host', written: string, port: number) =>
    as === 'url' ? { url: `${scheme}://${written}:${port}/bucket` } : { host: written, port };

  it('reports a refusal as the error event of the request, not as a throw', async () => {
    const { agent } = guardedAgent();
    // Outside a Promise executor: a synchronous throw would fail the test here.
    const req = (isHttps ? https : http).get({ host: '10.0.0.5', port: 443, agent });
    const closed = new Promise<void>((resolve) => { req.on('close', resolve); });
    const err = await new Promise<Error>((resolve) => { req.on('error', resolve); });
    expect(err).toBeInstanceOf(SsrfBlockedError);
    await closed;
  });

  // [passed as, written, `host` the agent is asked to connect to, address dialed when allowed]
  const PRIVATE_FORMS: Array<['url' | 'host', string, string, string]> = [
    ['url', '10.0.0.5', '10.0.0.5', '10.0.0.5'],
    ['url', '10.0.0.5.', '10.0.0.5', '10.0.0.5'],
    ['url', '167772165', '10.0.0.5', '10.0.0.5'],
    ['url', '0x0a000005', '10.0.0.5', '10.0.0.5'],
    ['url', '012.0.0.05', '10.0.0.5', '10.0.0.5'],
    ['url', '10.5', '10.0.0.5', '10.0.0.5'],
    ['url', '[fd12:0:0::5]', 'fd12::5', 'fd12::5'],
    ['url', '[::ffff:10.0.0.5]', '::ffff:a00:5', '::ffff:a00:5'],
    ['url', '[0:0:0:0:0:ffff:a00:5]', '::ffff:a00:5', '::ffff:a00:5'],
    // As a `host` option nothing rewrites the text.
    ['host', '10.0.0.5', '10.0.0.5', '10.0.0.5'],
    ['host', '167772165', '167772165', '10.0.0.5'],
    ['host', '0x0a000005', '0x0a000005', '10.0.0.5'],
    ['host', '012.0.0.05', '012.0.0.05', '10.0.0.5'],
    ['host', '10.5', '10.5', '10.0.0.5'],
    ['host', 'fd12::5', 'fd12::5', 'fd12::5'],
    ['host', '[fd12::5]', '[fd12::5]', 'fd12::5'],
    ['host', '::ffff:10.0.0.5', '::ffff:10.0.0.5', '::ffff:10.0.0.5'],
    ['host', '::ffff:a00:5', '::ffff:a00:5', '::ffff:a00:5'],
    ['host', '[::ffff:10.0.0.5]', '[::ffff:10.0.0.5]', '::ffff:10.0.0.5'],
  ];

  it.each(PRIVATE_FORMS)('refuses a private address given as %s %s', async (as, written, reaches) => {
    const { seen, port } = await localServer();
    const dialed = recordSocketDials();
    const { agent, asked } = guardedAgent();

    const err = await get(agent, target(as, written, port)).then(() => null, (e: unknown) => e);

    expect(dialed).toEqual([]);
    expect(seen).toMatchObject({ connections: 0, requests: 0 });
    expect(asked).toEqual([reaches]);
    expect(err).toBeInstanceOf(SsrfBlockedError);
    const bare = reaches.replace(/^\[|\]$/g, '');
    expect(err).toMatchObject({ message: `URL points to blocked address: ${bare}`, hostname: bare });
  });

  it.each(PRIVATE_FORMS)('connects to the same address given as %s %s when private networking is allowed', async (as, written, reaches, address) => {
    const { port } = await localServer();
    const dialed = recordSocketDials();
    const { agent, asked } = guardedAgent({ allowPrivateNetwork: true });

    const res = await get(agent, target(as, written, port), {
      // A certificate can only name the address itself, not its other spellings.
      ...(as === 'host' ? { checkServerIdentity: () => undefined } : {}),
    });

    expect(res).toEqual({ status: 200, body: 'ok' });
    expect(asked).toEqual([reaches]);
    expect(dialed).toEqual([address]);
  });

  it.each([
    ['url', '127.0.0.1'],
    ['url', '2130706433'],
    ['url', '0.0.0.0'],
    ['url', '169.254.169.254'],
    ['url', '0xa9fea9fe'],
    ['url', '100.64.0.1'],
    ['url', '[::]'],
    ['url', '[::1]'],
    ['url', '[fe80::1]'],
    ['url', '[::ffff:127.0.0.1]'],
    ['url', '[::ffff:169.254.169.254]'],
    ['url', '[64:ff9b::10.0.0.5]'],
    ['host', '127.1'],
    ['host', 'fe80::1%lo0'],
    ['host', '::ffff:7f00:1'],
  ] as const)('refuses %s %s with and without private networking', async (as, written) => {
    const { seen, port } = await localServer();
    const dialed = recordSocketDials();

    for (const opts of [undefined, { allowPrivateNetwork: true }]) {
      const { agent } = guardedAgent(opts);
      const err = await get(agent, target(as, written, port)).then(() => null, (e: unknown) => e);
      expect(dialed).toEqual([]);
      expect(err).toBeInstanceOf(SsrfBlockedError);
    }
    expect(seen).toMatchObject({ connections: 0, requests: 0 });
  });

  it.each(['127.0.0.1', '[::ffff:127.0.0.1]'])('never reaches a server listening on loopback at %s', async (written) => {
    // No stand-in for the network here: the server really is at this address.
    const { seen, port } = await localServer();
    const { agent } = guardedAgent({ allowPrivateNetwork: true });

    await expect(get(agent, target('url', written, port))).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(seen).toMatchObject({ connections: 0, requests: 0 });
  });

  it('connects to a public address and to a name that resolves to one', async () => {
    const { seen, port } = await localServer();
    const dialed = recordSocketDials();
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }, { address: '8.8.4.4', family: 4 }]);
    const { agent } = guardedAgent();

    await expect(get(agent, target('url', '8.8.8.8', port))).resolves.toEqual({ status: 200, body: 'ok' });
    await expect(get(agent, target('url', STORAGE_HOST, port))).resolves.toEqual({ status: 200, body: 'ok' });

    expect(dialed).toEqual(['8.8.8.8', '8.8.4.4']);
    // SNI carries the name, and stays absent for an address.
    expect(seen.serverNames).toEqual(isHttps ? [false, STORAGE_HOST] : [undefined, undefined]);
  });

  it('reuses an open connection for the same host', async () => {
    const { seen, port } = await localServer();
    const dialed = recordSocketDials();
    __setLookupForTests(async () => [{ address: '8.8.4.4', family: 4 }]);
    const { agent } = guardedAgent();

    for (const host of ['8.8.8.8', STORAGE_HOST]) {
      for (let i = 0; i < 2; i++) {
        await expect(get(agent, target('url', host, port))).resolves.toMatchObject({ status: 200 });
        await new Promise((r) => setImmediate(r)); // the socket goes back to the pool
      }
    }

    expect(dialed).toEqual(['8.8.8.8', '8.8.4.4']);
    expect(seen).toMatchObject({ connections: 2, requests: 4 });
  });

  it.runIf(isHttps)('still checks the certificate against the host name', async () => {
    const { seen, port } = await localServer();
    recordSocketDials();
    __setLookupForTests(async () => [{ address: '8.8.4.4', family: 4 }]);
    const { agent } = guardedAgent();

    await expect(get(agent, target('url', 'other.example.test', port)))
      .rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    await expect(get(agent, target('url', '8.8.4.4', port)))
      .rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    expect(seen.requests).toBe(0);
  });
});

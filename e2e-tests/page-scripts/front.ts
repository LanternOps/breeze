// What stands in front of the built web application here: HTTP/2 with compressed files, as in production, the made-up
// API of ../narrow-windows, and a line of a chosen speed. Playwright's own `route` would switch the cache of the browser
// off, and the second page is measured with it.
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
// @ts-expect-error: plain JavaScript
import { startWeb } from './server.mjs';
// @ts-expect-error: plain JavaScript
import { closure, entriesOf, readGraph } from './graph.mjs';

export type Line = { name: string; /** Mbit/s */ mbit: number; /** ms, there and back */ rtt: number };
export const LINES: Line[] = [
  { name: 'free', mbit: Infinity, rtt: 0 },
  { name: '10 Mbit/s, 40 ms', mbit: 10, rtt: 40 },
  { name: '1.6 Mbit/s, 150 ms', mbit: 1.6, rtt: 150 },
];

/** Answers one request to `/api/v1`. */
export type Api = (method: string, url: string) => Promise<{ status: number; body: string }>;

const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json' };

/** One way of the line: every piece arrives after half the way there and back, in order, and all connections together are no faster than the line is. */
function oneWay(from: Socket, to: Socket, line: Line, way: { free: number }): void {
  const waiting: { at: number; piece?: Buffer }[] = [];
  let timer: NodeJS.Timeout | undefined;
  const pass = () => {
    timer = undefined;
    while (waiting[0] && waiting[0].at <= performance.now()) {
      const { piece } = waiting.shift()!;
      if (!piece) to.end();
      else if (to.writable) to.write(piece);
    }
    if (waiting[0]) timer = setTimeout(pass, Math.max(1, waiting[0].at - performance.now()));
  };
  const send = (piece?: Buffer) => {
    way.free = Math.max(way.free, performance.now()) + ((piece?.length ?? 0) * 8) / (line.mbit * 1000);
    waiting.push({ at: way.free + line.rtt / 2, piece });
    timer ??= setTimeout(pass, 1);
  };
  // In small pieces, or a large one would arrive at once instead of bit by bit.
  from.on('data', (piece: Buffer) => { for (let at = 0; at < piece.length; at += 4096) send(piece.subarray(at, at + 4096)); });
  from.on('end', () => send());
  from.on('error', () => to.destroy());
  to.on('error', () => from.destroy());
}

const listen = (server: Server): Promise<number> => new Promise((done) => server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port)));

export type Front = { origin: (line: Line) => string; setApi: (api: Api) => void; spki: string; stop: () => void };

/** Tries on the finished page what has not been built: `named` names its whole chain of scripts in the head, `idle` lets the notices of the frame come alive when the browser has time. */
export type Trial = 'named' | 'idle';
const NOTICES = ['TrustProbationBanner', 'MfaEnrollmentGraceBanner', 'MfaPolicyOffBanner', 'MigrationRequiredBanner', 'WhatsNewSplash'];

export async function startFront(dist: string, webPort: number, trials: Trial[] = []): Promise<Front> {
  const web = await startWeb(dist, webPort);
  const folder = mkdtempSync(join(tmpdir(), 'page-scripts-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(folder, 'key.pem'), '-out', join(folder, 'cert.pem')], { stdio: 'ignore' });
  const key = readFileSync(join(folder, 'key.pem')), cert = readFileSync(join(folder, 'cert.pem'));
  rmSync(folder, { recursive: true });
  // The browser does not keep what comes over a connection with a fault in its certificate, so it is told to trust this key.
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

  const assets = join(dist, 'client/_astro');
  const files = new Map(readdirSync(assets).map((name) => {
    const body = readFileSync(join(assets, name)), type = TYPES[extname(name)] ?? 'application/octet-stream';
    const packed = type.startsWith('font') ? undefined : zstdCompressSync(body);
    return [`/_astro/${name}`, { body: packed ?? body, type, packed: packed !== undefined }];
  }));

  const graph = readGraph(dist);
  const changed = (html: string): string => {
    let page = html;
    if (trials.includes('named')) {
      const names: string[] = [...closure(graph, entriesOf(html)).keys()];
      page = page.replace('</title>', `</title>${names.map((name) => `<link rel="modulepreload" href="/_astro/${name}">`).join('')}`);
    }
    if (trials.includes('idle')) page = page.replace(/<astro-island[^>]*>/g, (tag) => (NOTICES.some((name) => tag.includes(`/_astro/${name}.`)) ? tag.replace('client="load"', 'client="idle"') : tag));
    return page;
  };

  let api: Api = async () => ({ status: 503, body: '{}' });
  async function answer(request: Http2ServerRequest, response: Http2ServerResponse): Promise<void> {
    const url = request.url ?? '/';
    const file = files.get(url);
    if (file) {
      response.writeHead(200, { 'content-type': file.type, 'cache-control': 'public, max-age=31536000, immutable', ...(file.packed ? { 'content-encoding': 'zstd' } : {}) });
      response.end(file.body);
      return;
    }
    if (url.startsWith('/api/v1/')) {
      const { status, body } = await api(request.method ?? 'GET', `https://127.0.0.1${url}`);
      response.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'zstd' });
      response.end(zstdCompressSync(Buffer.from(body)));
      return;
    }
    const from = await fetch(web.origin + url, { redirect: 'manual', headers: { cookie: request.headers.cookie ?? '', 'accept-language': request.headers['accept-language'] ?? '' } });
    const headers: Record<string, string> = { 'content-encoding': 'zstd' };
    for (const name of ['content-type', 'content-security-policy', 'location', 'cache-control', 'link']) { const value = from.headers.get(name); if (value) headers[name] = value; }
    response.writeHead(from.status, headers);
    const body = Buffer.from(await from.arrayBuffer());
    response.end(zstdCompressSync(headers['content-type']?.startsWith('text/html') ? Buffer.from(changed(body.toString())) : body));
  }
  const inner = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    answer(request, response).catch(() => { if (!response.headersSent) response.writeHead(502); response.end(); });
  });
  const innerPort = await listen(inner as unknown as Server);
  const relays = new Map<string, { server: Server; port: number }>();
  for (const line of LINES.filter(({ mbit }) => mbit !== Infinity)) {
    const up = { free: 0 }, down = { free: 0 };
    const server = createServer((browser) => {
      const there = connect(innerPort, '127.0.0.1');
      for (const socket of [browser, there]) socket.setNoDelay(true);
      oneWay(browser, there, line, up);
      oneWay(there, browser, line, down);
    });
    relays.set(line.name, { server, port: await listen(server) });
  }
  return {
    origin: (line) => `https://127.0.0.1:${relays.get(line.name)?.port ?? innerPort}`,
    setApi: (next) => { api = next; },
    spki,
    stop: () => { web.stop(); inner.close(); for (const { server } of relays.values()) server.close(); },
  };
}

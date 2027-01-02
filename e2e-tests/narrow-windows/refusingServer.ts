import { createServer, request as ask } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { bodyFor, EMPTY } from './stage';

/** How a read is refused. `html` is the page of a proxy in front of the API: 200, and not JSON. */
export type Way = '500' | 'html' | '403' | 'hang';

export type Refusal = { read: Read; way: Way };

/** Where the built web application listens (refused-reads.config.ts). */
const APPLICATION = { host: '127.0.0.1', port: 14398 };

/**
 * The whole question, the same at each load: ids are `:id`, and the organization of the switcher, which the
 * application adds to most of them, is left out.
 */
function addressOf(method: string, url: URL): string {
  const query = new URLSearchParams(url.search);
  query.delete('orgId');
  const asked = `${method} ${url.pathname.replace('/api/v1', '')}${query.size > 0 ? `?${decodeURIComponent(query.toString())}` : ''}`;
  return asked.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id');
}
const pathOf = (address: string): string => address.split('?')[0]!;

/** One read of a page: its name in every list, and what has to be refused for it. */
export type Read = { name: string; addresses: readonly string[] };

/** A read has the name of its path. Where a page asks one path in several ways, each is a read of its own, and the name says what differs. */
export function readsIn(addresses: Iterable<string>): Read[] {
  const all = [...new Set(addresses)].sort();
  return all.map((address) => {
    const others = all.filter((other) => other !== address && pathOf(other) === pathOf(address)).map((other) => new URLSearchParams(other.split('?')[1]));
    if (others.length === 0) return { name: pathOf(address), addresses: [address] };
    const own = [...new URLSearchParams(address.split('?')[1])].filter(([key, value]) => others.some((other) => other.get(key) !== value));
    return { name: `${pathOf(address)}?${own.map((pair) => pair.join('=')).join('&')}`, addresses: [address] };
  });
}

/** What a page sends by itself and reads nothing with: the ticket of the live events, and that a reply was seen. */
const WRITES = ['POST /events/ws-ticket', 'POST /tickets/:id/reply-notifications/read'];
/** Without the sign-in there is no page to look at. What a page reads about it, as the passkeys of a person, is a read. */
const isRead = (address: string): boolean => !address.startsWith('POST /auth/') && !WRITES.includes(address);

/**
 * A small server in front of the built application, one for each worker. It answers `/api/v1/**` with the
 * made-up answers of stage.ts and refuses the one read it is told to. Everything else comes from the application.
 * Playwright's `route` could do the same, and switches the cache of the browser off: see docs/agents/testing.md.
 */
export class RefusingServer {
  private readonly server: Server = createServer((request, response) => this.answer(request, response));
  private refused: Refusal | null = null;
  private waiting = new Set<ServerResponse>();
  /** The addresses that the page read since `begin`. */
  addresses = new Set<string>();
  /** How many requests were made since `begin`. */
  asked = 0;
  /** How many of them were refused. */
  refusals = 0;

  async start(): Promise<string> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  /** Before each load, when the page before it is gone. */
  begin(refused: Refusal | null): void {
    this.refused = refused;
    this.addresses = new Set();
    this.waiting = new Set();
    this.asked = 0;
    this.refusals = 0;
  }

  /** Requests that still get their answer, also for a script of the page. One that is left to hang is not among them. */
  get pending(): number {
    return this.waiting.size;
  }

  private answer(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1'), waiting = this.waiting;
    waiting.add(response);
    // Also when the page is left while it waits.
    response.on('close', () => waiting.delete(response));
    if (!url.pathname.startsWith('/api/v1/')) return this.passOn(request, response);
    const address = addressOf(request.method ?? 'GET', url);
    this.asked += 1;
    if (isRead(address)) this.addresses.add(address);
    request.resume();
    request.on('end', () => {
      const send = (status: number, type: string, body: string) => response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
      if (!this.refused?.read.addresses.includes(address)) {
        const body = bodyFor(`${request.method} ${url.pathname.replace('/api/v1', '')}`, url);
        send(200, 'application/json', JSON.stringify(body === undefined ? EMPTY : body));
        return;
      }
      this.refusals += 1;
      switch (this.refused.way) {
        // No sentence of the server: what the page says is then its own.
        case '500': return void send(500, 'application/json', '{}');
        case 'html': return void send(200, 'text/html', '<!doctype html><html><head><title>Gateway</title></head><body>Gateway</body></html>');
        case '403': return void send(403, 'application/json', '{"error":"Permission denied","message":"Permission denied"}');
        case 'hang': waiting.delete(response);
      }
    });
  }

  private passOn(request: IncomingMessage, response: ServerResponse): void {
    const onward = ask({ ...APPLICATION, path: request.url, method: request.method, headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    onward.on('error', () => response.destroy());
    response.on('close', () => onward.destroy());
    request.pipe(onward);
  }
}

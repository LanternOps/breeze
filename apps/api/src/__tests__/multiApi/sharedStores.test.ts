/**
 * Short-lived stores on two real API processes (#13656 W4e): an event stream
 * ticket minted by one process opens the stream on the other, once; and the
 * deprecated MCP HTTP+SSE transport, whose stream lives in one process, is
 * refused by name on the other instead of answering where nobody listens.
 */
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, openRedis, stackSettled } from './stack';

const DIRECTIONS = [
  { name: 'api-1 to api-2', from: API_1, to: API_2 },
  { name: 'api-2 to api-1', from: API_2, to: API_1 },
];

let admin: Admin;
let orgId: string;
beforeAll(async () => {
  await stackSettled();
  admin = await Admin.login(API_1);
  const { data } = await admin.call<{ data: Array<{ orgId: string }> }>(API_1, 'GET', '/orgs/sites');
  orgId = data[0]!.orgId;
}, 300_000);

/** The status that answers a WebSocket upgrade: 101 when it is accepted. */
function upgradeStatus(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      headers: {
        connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
      },
      timeout: 15_000,
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('timeout', () => req.destroy(new Error('no answer to the upgrade')));
    req.on('error', reject);
    req.end();
  });
}

describe.each(DIRECTIONS)('event stream tickets, $name', ({ from, to }) => {
  it('a ticket minted on one process opens the stream on the other, once', async () => {
    const { ticket } = await admin.call<{ ticket: string }>(from, 'POST', `/events/ws-ticket?orgId=${orgId}`);
    const path = `/api/v1/events/ws?ticket=${encodeURIComponent(ticket)}`;
    expect(await upgradeStatus(to, path)).toBe(101);
    expect(await upgradeStatus(to, path)).toBe(401);
    expect(await upgradeStatus(from, path)).toBe(401);
  });
});

/** Opens the SSE stream and returns the session id of its `endpoint` event. */
async function openMcpStream(base: string, key: string): Promise<{ sessionId: string; next: () => Promise<string>; close: () => void }> {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/v1/mcp/sse`, {
    headers: { 'x-api-key': key, accept: 'text/event-stream' }, signal: abort.signal,
  });
  if (res.status !== 200 || !res.body) throw new Error(`GET /mcp/sse: HTTP ${res.status}: ${await res.text()}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const next = async (): Promise<string> => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!event.includes('event: ping')) return event;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('the MCP stream ended');
      buffer += value;
    }
  };
  const sessionId = /sessionId=([0-9a-f-]+)/.exec(await next())?.[1];
  if (!sessionId) throw new Error('no sessionId in the endpoint event');
  return { sessionId, next, close: () => abort.abort() };
}

const post = (base: string, key: string, sessionId: string) => fetch(`${base}/api/v1/mcp/message?sessionId=${sessionId}`, {
  method: 'POST',
  headers: { 'x-api-key': key, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }),
});

describe.each(DIRECTIONS)('the deprecated MCP HTTP+SSE transport, $name', ({ from, to }) => {
  it('answers on the process that holds the stream and is refused on the other', async () => {
    const { key } = await admin.call<{ key: string }>(API_1, 'POST', '/api-keys', {
      orgId, name: `multi-api ${randomUUID().slice(0, 8)}`, scopes: ['ai:read'],
    }, [200, 201]);
    const stream = await openMcpStream(from, key);
    try {
      const refused = await post(to, key, stream.sessionId);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ id: 7, error: { code: -32000 } });

      const accepted = await post(from, key, stream.sessionId);
      expect(accepted.status).toBe(202);
      expect(await stream.next()).toContain('"id":7');

      // A session nobody holds is answered inline, as with one process.
      expect((await post(to, key, randomUUID())).status).toBe(200);
    } finally {
      stream.close();
    }
  });
});

/**
 * #14376 item 1: the record naming the process that holds a legacy stream is
 * renewed by the stream's keep-alive (every 30 s), so a stream that outlives the
 * record's TTL is still refused by name on the other process.
 */
describe.each(DIRECTIONS)('the legacy MCP stream owner record, $name', ({ from, to }) => {
  it('is renewed by the open stream\'s keep-alive after it lapses', async () => {
    const { key } = await admin.call<{ key: string }>(API_1, 'POST', '/api-keys', {
      orgId, name: `multi-api ${randomUUID().slice(0, 8)}`, scopes: ['ai:read'],
    }, [200, 201]);
    const redis = openRedis();
    const stream = await openMcpStream(from, key);
    const ownerKey = `mcp:sse-owner:${stream.sessionId}`;
    try {
      expect(await redis.pttl(ownerKey)).toBeLessThanOrEqual(90_000);
      // As if the TTL ran out while the stream stayed open.
      await redis.del(ownerKey);
      expect((await post(to, key, stream.sessionId)).status).toBe(200);

      await eventually('the keep-alive to renew the owner record', 45_000, async () => ((await redis.exists(ownerKey)) === 1 ? true : undefined));
      const refused = await post(to, key, stream.sessionId);
      expect(refused.status).toBe(409);
      expect((await post(from, key, stream.sessionId)).status).toBe(202);
    } finally {
      stream.close();
      redis.disconnect();
    }
  }, 90_000);
});

/**
 * An admitted agent WS upgrade whose handshake the ws library aborts (bad
 * Sec-WebSocket-Key or Version) never reaches onOpen, onClose or onError. Its
 * setup slot is returned when the upgrade socket closes, on the real server.
 * A request the server answers as plain HTTP (an Upgrade header without
 * Connection: Upgrade) opens no socket: its slot returns with the answer.
 */
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { SetupSlots } from '../services/admission/wsUpgradeGate';
import { agentAdmission } from './agentAdmission';

const AGENT = 'a'.repeat(64);
const AGENT_BEARER = `Bearer brz_${'0123456789abcdef'.repeat(4)}`;
let server: ServerType | null = null;

afterEach(() => {
  server?.close();
  server = null;
});

let serverSockets: Socket[] = [];

async function start(slots: SetupSlots, onOpen: () => void) {
  serverSockets = [];
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.use('*', agentAdmission(() => ({
    mode: 'enforce',
    decide: () => {
      const slot = slots.tryAcquire();
      return slot ? { action: 'admit', wsSlot: slot } : { action: 'shed', reason: 'ws_setups', retryAfterSec: 5 };
    },
  })));
  app.get('/api/v1/agent-ws/:id/ws', upgradeWebSocket(() => ({ onOpen })));
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve(info.port));
  });
  injectWebSocket(server!);
  server!.on('connection', (socket: Socket) => serverSockets.push(socket));
  return port;
}

function send(port: number, lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let raw = '';
    socket.on('data', (chunk) => { raw += chunk.toString('latin1'); });
    socket.on('error', reject);
    socket.on('close', () => resolve(raw));
    socket.write([...lines, '', ''].join('\r\n'));
  });
}

describe('aborted agent WS upgrade', () => {
  it.each([
    ['missing Sec-WebSocket-Key', ['Sec-WebSocket-Version: 13']],
    ['unsupported Sec-WebSocket-Version', ['Sec-WebSocket-Version: 7', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==']],
  ])('returns its setup slot within one admission tick (%s)', async (_label, extra) => {
    const slots = new SetupSlots(1);
    const onOpen = vi.fn();
    const port = await start(slots, onOpen);
    const raw = await send(port, [
      `GET /api/v1/agent-ws/${AGENT}/ws HTTP/1.1`,
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Authorization: ${AGENT_BEARER}`,
      ...extra,
    ]);
    expect(raw).not.toMatch(/101 Switching Protocols/);
    expect(onOpen).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(slots.inFlight).toBe(0), { timeout: 1_000, interval: 10 });
  });
});

/** Send `count` requests one after another over one keep-alive connection; resolve with each status. */
function sendKeepAlive(port: number, request: string, count: number): Promise<{ statuses: number[]; end: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const statuses: number[] = [];
    let raw = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      raw += chunk.toString('latin1');
      for (;;) {
        const head = raw.indexOf('\r\n\r\n');
        if (head === -1) return;
        const header = raw.slice(0, head);
        let end = head + 4 + Number(/content-length:\s*(\d+)/i.exec(header)?.[1] ?? 0);
        if (/transfer-encoding:\s*chunked/i.test(header)) {
          const last = raw.indexOf('0\r\n\r\n', head + 4);
          if (last === -1) return;
          end = last + 5;
        }
        if (raw.length < end) return;
        statuses.push(Number(header.slice(9, 12)));
        raw = raw.slice(end);
        if (statuses.length === count) resolve({ statuses, end: () => socket.destroy() });
        else socket.write(request);
      }
    });
    socket.write(request);
  });
}

describe('completed agent WS upgrade', () => {
  it('still holds its setup slot when onOpen runs, and returns it when the socket closes', async () => {
    const slots = new SetupSlots(1);
    const heldAtOpen: number[] = [];
    const port = await start(slots, () => { heldAtOpen.push(slots.inFlight); });
    const socket = connect(port, '127.0.0.1');
    const head = await new Promise<string>((resolve, reject) => {
      let raw = '';
      socket.on('error', reject);
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) resolve(raw);
      });
      socket.write([
        `GET /api/v1/agent-ws/${AGENT}/ws HTTP/1.1`,
        'Host: 127.0.0.1',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        `Authorization: ${AGENT_BEARER}`,
        '',
        '',
      ].join('\r\n'));
    });
    expect(head).toMatch(/^HTTP\/1\.1 101 /);
    await vi.waitFor(() => expect(heldAtOpen).toEqual([1]), { timeout: 1_000, interval: 10 });
    socket.destroy();
    await vi.waitFor(() => expect(slots.inFlight).toBe(0), { timeout: 1_000, interval: 10 });
  });
});

describe('agent WS upgrade request answered as plain HTTP', () => {
  it('returns its setup slot with the answer and leaves no close listener on the keep-alive socket', async () => {
    const slots = new SetupSlots(10);
    const onOpen = vi.fn();
    const port = await start(slots, onOpen);
    const request = [
      `GET /api/v1/agent-ws/${AGENT}/ws HTTP/1.1`,
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: keep-alive',
      `Authorization: ${AGENT_BEARER}`,
      '',
      '',
    ].join('\r\n');

    const first = await sendKeepAlive(port, request, 1);
    expect(serverSockets).toHaveLength(1);
    const listenersAfterOne = serverSockets[0]!.listenerCount('close');
    first.end();

    const { statuses, end } = await sendKeepAlive(port, request, 4);
    try {
      expect(statuses).toEqual([200, 200, 200, 200]);
      expect(serverSockets).toHaveLength(2);
      const kept = serverSockets[1]!;
      expect(kept.destroyed).toBe(false);
      // Same listener count after four answers as after one (nothing piles up
      // per request), and no slot held while the connection stays open.
      expect({ closeListeners: kept.listenerCount('close'), heldSlots: slots.inFlight })
        .toEqual({ closeListeners: listenersAfterOne, heldSlots: 0 });
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      end();
    }
  });
});

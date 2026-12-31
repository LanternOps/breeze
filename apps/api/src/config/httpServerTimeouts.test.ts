import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEEP_ALIVE_TIMEOUT_MS, applyHttpServerTimeouts } from './httpServerTimeouts';

/**
 * #13765: the API must keep an idle connection open for longer than the proxy
 * in front of it does. Otherwise the API closes a connection the proxy still
 * holds in its pool, and a POST sent on it at that moment is answered 502 (a
 * proxy cannot replay a request body on a connection that died under it).
 */

// apps/api/src/config -> repo root is 4 levels up.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const caddyfile = readFileSync(path.join(REPO_ROOT, 'docker/Caddyfile.prod'), 'utf8')
  .replace(/#[^\n]*/g, '');
const indexSource = readFileSync(path.join(REPO_ROOT, 'apps/api/src/index.ts'), 'utf8');
const workerSource = readFileSync(path.join(REPO_ROOT, 'apps/api/src/worker.ts'), 'utf8');

/** Caddy's default for `reverse_proxy` → `transport http` → `keepalive`. */
const CADDY_DEFAULT_UPSTREAM_IDLE_MS = 2 * 60_000;

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** Go duration (`90s`, `1m30s`, `2m`) to milliseconds; NaN when unparseable. */
function goDurationMs(text: string): number {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join('') !== text) return Number.NaN;
  return parts.reduce((sum, p) => sum + Number(p[1]) * UNIT_MS[p[2]!]!, 0);
}

/** Every upstream idle timeout the proxy config can apply, in milliseconds. */
function proxyUpstreamIdleMs(config: string): number[] {
  const explicit = [...config.matchAll(/^\s*keepalive\s+(\S+)\s*$/gm)]
    .map((m) => m[1]!)
    .filter((value) => value !== 'off')
    .map(goDurationMs);
  return [CADDY_DEFAULT_UPSTREAM_IDLE_MS, ...explicit];
}

const servers: Array<{ close(done: () => void): unknown }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
});

describe('API HTTP keep-alive vs the proxy upstream idle timeout (#13765)', () => {
  it('parses Go durations the way Caddy reads them', () => {
    expect(goDurationMs('2m')).toBe(120_000);
    expect(goDurationMs('1m30s')).toBe(90_000);
    expect(goDurationMs('500ms')).toBe(500);
    expect(goDurationMs('soon')).toBeNaN();
  });

  it('reads an explicit proxy keepalive, and ignores `keepalive off`', () => {
    expect(proxyUpstreamIdleMs('  keepalive 5m\n  keepalive off\n')).toEqual([120_000, 300_000]);
  });

  it('keeps idle connections open longer than every proxy upstream idle timeout', () => {
    const idle = proxyUpstreamIdleMs(caddyfile);
    for (const ms of idle) expect(ms, 'unparseable `keepalive` in docker/Caddyfile.prod').not.toBeNaN();
    // 5 s of margin: the two timers start at different ends of the connection.
    expect(API_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThanOrEqual(Math.max(...idle) + 5_000);
  });

  it('sets the timeout on a Node HTTP server', () => {
    const server = http.createServer();
    expect(server.keepAliveTimeout).toBe(5_000); // Node's default, the cause of the 502
    applyHttpServerTimeouts(server);
    expect(server.keepAliveTimeout).toBe(API_KEEP_ALIVE_TIMEOUT_MS);
  });

  it('says so when the server has no keep-alive timeout to set (HTTP/2)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = {};
    applyHttpServerTimeouts(server);
    expect(server).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('keep-alive timeout not set');
  });

  it('does not warn for a server it can configure', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    applyHttpServerTimeouts(http.createServer());
    expect(warn).not.toHaveBeenCalled();
  });

  // Through serve(), the call the API makes: a server from another factory
  // would not prove the timeout reaches the listener the API really starts.
  it('a server started with serve() advertises the longer timeout to its client', async () => {
    const port = await new Promise<number>((ready) => {
      const server = serve(
        { fetch: () => new Response('ok'), port: 0, hostname: '127.0.0.1' },
        (info: AddressInfo) => ready(info.port)
      );
      servers.push(server);
      applyHttpServerTimeouts(server);
    });

    const agent = new http.Agent({ keepAlive: true });
    const header = await new Promise<string | string[] | undefined>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, agent }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.headers['keep-alive']));
        })
        .on('error', reject);
    });
    agent.destroy();

    expect(header).toBe(`timeout=${API_KEEP_ALIVE_TIMEOUT_MS / 1_000}`);
  });

  it('the API applies it to the server it starts', () => {
    const start = indexSource.indexOf('server = serve({');
    expect(start).toBeGreaterThanOrEqual(0);
    // Applied right after the listener is created, before anything else uses it.
    const after = indexSource.slice(start, start + 400);
    expect(after).toMatch(/\n\s*applyHttpServerTimeouts\(server\);/);
    expect(indexSource).toMatch(/import \{ applyHttpServerTimeouts \} from '\.\/config\/httpServerTimeouts';/);
  });

  // The worker has its own listener, and the proxy reaches it at /metrics/worker.
  it('the worker applies it to its health server', () => {
    const start = workerSource.indexOf('function startHealthServer(');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = workerSource.indexOf('\n}\n', start);
    expect(workerSource.slice(start, end)).toMatch(/\n\s*applyHttpServerTimeouts\(server\);/);
    expect(workerSource).toMatch(/import \{ applyHttpServerTimeouts \} from '\.\/config\/httpServerTimeouts';/);
  });
});

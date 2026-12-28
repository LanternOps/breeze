import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { breezeAiSlot, ROUTED_SLOT_MAX_LENGTH, splitApiSlots, isRoutableSlot, trimSlotValue } from './env';
import { AI_PINNED_PATHS, AI_PINNED_STREAMING_PATHS } from '../services/apiSlots';

/**
 * docker/render-caddy-api-slots.sh (#13656 W3a2): the proxy file it prints for
 * no slots and for two. What real Caddy then does with a request is
 * scripts/check-api-slot-routing.sh.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const RENDERER = path.join(REPO_ROOT, 'docker/render-caddy-api-slots.sh');
const PROD = path.join(REPO_ROOT, 'docker/Caddyfile.prod');

const tmp = mkdtempSync(path.join(tmpdir(), 'caddy-api-slots-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const env = (slots?: string, aiSlot?: string) => ({
  PATH: process.env.PATH ?? '',
  ...(slots === undefined ? {} : { BREEZE_API_SLOTS: slots }),
  ...(aiSlot === undefined ? {} : { BREEZE_AI_SLOT: aiSlot }),
});
const render = (slots?: string, file = PROD, aiSlot?: string) =>
  execFileSync('sh', [RENDERER, file], { encoding: 'utf8', env: env(slots, aiSlot) });
function refusal(slots: string, file = PROD, aiSlot?: string) {
  const { status, stdout, stderr } = spawnSync('sh', [RENDERER, file], { encoding: 'utf8', env: env(slots, aiSlot) });
  return { failed: status !== 0, stdout, stderr };
}

/** The directives of a rendered file, comments and blank lines dropped. */
const directives = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
/** The directives inside the block that `opener` opens. */
function handler(lines: string[], opener: string): string[] {
  const start = lines.indexOf(opener);
  expect(start, `no \`${opener}\``).toBeGreaterThanOrEqual(0);
  let depth = 1;
  let end = start;
  while (depth > 0) { end += 1; depth += lines[end]!.endsWith('{') ? 1 : lines[end] === '}' ? -1 : 0; }
  return lines.slice(start + 1, end);
}
/** A pinned handle read back as the route it copies: the AI slot's upstream named as that route's. */
const asShipped = (lines: string[], upstream: string, shipped: string) =>
  lines.map((l) => (l === `reverse_proxy ${upstream}:3001 {` ? shipped : l));

/**
 * The shipped file as it reads with its API upstream balanced (#14260): each
 * `reverse_proxy api:3001 {` becomes `reverse_proxy {` plus `import api_pool`,
 * nothing else.
 */
const pooledInput = (text: string) => text.replace(/^([ \t]*)reverse_proxy api:3001 \{$/gm,
  (_m, indent: string) => `${indent}reverse_proxy {\n${indent}${indent.startsWith('\t') ? '\t' : '  '}import api_pool`);

/** The rendered lines that are not in the (pooled) input; every input line must still be there, in order. */
function added(rendered: string, file = PROD): string {
  const out: string[] = [];
  const input = pooledInput(readFileSync(file, 'utf8')).split('\n');
  // From the end, so an added block is not split by a line it shares with the input.
  let i = input.length - 1;
  for (const line of rendered.split('\n').reverse()) {
    if (i >= 0 && line === input[i]) i -= 1;
    else out.unshift(line);
  }
  expect(i, `input line ${i + 1} is missing from the rendered file`).toBe(-1);
  return out.join('\n');
}

describe('the proxy file rendered from BREEZE_API_SLOTS', () => {
  it.each([undefined, '', '  ', ' , '])('with no slots configured the proxy file renders exactly as today (%j)', (slots) => {
    expect(render(slots)).toBe(readFileSync(PROD, 'utf8'));
    // BREEZE_AI_SLOT names nothing without slots, whatever it says (#13656 W4d).
    expect(render(slots, PROD, 'api-2')).toBe(readFileSync(PROD, 'utf8'));
    expect(render(slots, PROD, 'NOT A SLOT')).toBe(readFileSync(PROD, 'utf8'));
  });

  it('the shipped proxy file itself routes no slot and balances nothing', () => {
    const text = readFileSync(PROD, 'utf8');
    expect(text).not.toMatch(/apiSlot|X-Breeze-Api-Slot/);
    // One API upstream, as on main: the pool exists only in a rendered file (#14260).
    expect(text).not.toMatch(/api_pool|apiUpgrade|lb_policy|health_uri|stream_close_delay/);
  });

  it('two slots add one route each and the refusal of any other, and change nothing else', () => {
    const rendered = render('api-1,api-2');
    expect(added(rendered)).toMatchSnapshot();
    expect(render(' api-1  api-2 ')).toBe(rendered);
  });

  it('a slot route is the shipped API route, its upstream and the slot assertion apart', () => {
    const lines = directives(render('api-1'));
    const slot = handler(lines, 'handle @apiSlot_api-1 {');
    expect(slot[0]).toBe('uri strip_prefix /i/api-1');
    expect(handler(slot, 'handle @remoteAccessClosed {')).toEqual(handler(lines, 'handle @remoteAccessClosed {'));
    expect(handler(slot, 'handle {')
      .filter((l) => l !== 'header_up X-Breeze-Api-Slot api-1')
      .map((l) => (l === 'reverse_proxy api-1:3001 {' ? 'reverse_proxy {' : l))).toEqual(handler(lines, 'handle @api {').filter((l) => l !== 'import api_pool'));
  });

  it('routes the remote-session families and the live session list, and no agent route', () => {
    const matcher = render('api-1').split('\n').find((l) => l.startsWith('  @apiSlot_api-1 path '))!;
    expect(matcher.trim().split(' ').slice(2).map((p) => p.replace('/i/api-1/api/v1', ''))).toEqual([
      '/remote/sessions', '/remote/sessions/*', '/desktop-ws/*', '/tunnels', '/tunnels/*', '/tunnel-ws/*', '/tunnel-http/*',
      '/vnc-viewer/*', '/devices/*/sessions/live',
    ]);
  });

  it('accepts and refuses the same slot names as the API', () => {
    const long = 'a'.repeat(ROUTED_SLOT_MAX_LENGTH);
    for (const slots of ['api-1', 'a', long, `${long}a`, 'API-1', 'api_1', '-a', 'a-', 'a.b', 'a/b', 'a{b', '$a', '"a"', 'a;b', 'a:3001', 'a\\nb', 'api-\\061', 'a\\', 'api-1,api-1']) {
      const names = splitApiSlots(slots);
      const valid = names.every(isRoutableSlot) && new Set(names).size === names.length;
      const { failed, stdout } = refusal(slots);
      expect({ failed, printed: stdout !== '' }, slots).toEqual({ failed: !valid, printed: valid });
    }
  });

  // #14260 (review of #14432): the renderer separates slots only by commas,
  // spaces, tabs, CRs and LFs. Any other whitespace, which JavaScript's `\s`
  // and `trim()` also match, is part of a name there and makes it invalid; the
  // API must refuse the same values, and with the renderer's byte check the
  // answer does not depend on which awk runs it (the proxy image has BusyBox).
  const UNUSUAL_WHITESPACE = ['\u000b', '\u000c', '\u00a0', '\u2028', '\u3000', '\ufeff'];

  it.each(UNUSUAL_WHITESPACE)('refuses a slot list separated or padded by %j, as the API does', (ws) => {
    for (const slots of [`api-1${ws}api-2`, `api-1,${ws}api-2`, `${ws}api-1`, ws]) {
      const names = splitApiSlots(slots);
      expect(names.length > 0 && !names.every(isRoutableSlot), `API: ${JSON.stringify(slots)}`).toBe(true);
      expect(refusal(slots), `renderer: ${JSON.stringify(slots)}`).toMatchObject({ failed: true, stdout: '' });
    }
  });

  it.each(UNUSUAL_WHITESPACE)('refuses BREEZE_AI_SLOT padded by %j, as the API does', (ws) => {
    const names = splitApiSlots('api-1,api-2');
    for (const aiSlot of [`${ws}api-2`, `api-2${ws}`]) {
      expect(names.includes(trimSlotValue(aiSlot)), `API: ${JSON.stringify(aiSlot)}`).toBe(false);
      expect(refusal('api-1,api-2', PROD, aiSlot), `renderer: ${JSON.stringify(aiSlot)}`).toMatchObject({ failed: true, stdout: '' });
    }
  });

  it('both accept the separators they share: commas, spaces, tabs, CRs and LFs', () => {
    for (const slots of ['api-1,api-2', ' api-1 \t api-2 ', 'api-1\r\napi-2', ',api-1,,api-2,']) {
      expect(splitApiSlots(slots), JSON.stringify(slots)).toEqual(['api-1', 'api-2']);
      expect(refusal(slots).failed, JSON.stringify(slots)).toBe(false);
    }
    expect(trimSlotValue(' \t api-2\r\n')).toBe('api-2');
  });

  it.each([
    ['the API route', '  handle @api {'], ['the remote-access barrier', '  handle @remoteAccessClosed {'], ['the tunnel site', '{$TUNNEL_SITE_ADDRESS'],
    ['the streaming route', '  handle @streaming {'], ['the streaming matcher', '  @streaming {'],
  ])('refuses a file in which it cannot find %s', (_name, line) => {
    const file = path.join(tmp, 'Caddyfile');
    const text = readFileSync(PROD, 'utf8');
    expect(text.split(line).length).toBeGreaterThan(1);
    writeFileSync(file, text.split(`\n${line}`).join('\n  moved '));
    expect(refusal('api-1', file)).toMatchObject({ failed: true, stdout: '' });
    expect(refusal('', file).failed, 'with no slots there is nothing to find').toBe(false);
  });

  // #14260 (W5a): the shipped multi-API proxy. Every route that reached `api`
  // reaches every slot's process through one health-checked pool, as #14533
  // settled it in the two-process suite (proxyUpstreams.test.ts holds the
  // behaviour; the suite runs this rendered file).
  describe('the upstream pool with slots (#14260)', () => {
    const POOLED = ['handle @streaming {', 'handle @oauth {', 'handle @oauthWellKnown {', 'handle @apiUpgrade {', 'handle @api {'];

    it('no route of the rendered file names the one-process upstream; each API route imports the pool once', () => {
      const rendered = render('api-1,api-2');
      expect(rendered).not.toMatch(/reverse_proxy api:3001/);
      const lines = directives(rendered);
      for (const opener of POOLED) expect(handler(lines, opener).filter((l) => l === 'import api_pool'), opener).toHaveLength(1);
      const tunnel = rendered.split('\n').slice(rendered.split('\n').findIndex((l) => l.startsWith('{$TUNNEL_SITE_ADDRESS')));
      expect(handler(directives(tunnel.join('\n')), 'handle {').filter((l) => l === 'import api_pool')).toHaveLength(1);
      // Exactly those six; the slot and AI routes stay on their one process.
      expect(lines.filter((l) => l === 'import api_pool')).toHaveLength(POOLED.length + 1);
      for (const opener of ['handle @apiSlot_api-1 {', 'handle @apiSlot_api-2 {', 'handle @aiPinned {', 'handle @aiPinnedStreaming {']) {
        expect(handler(lines, opener), opener).not.toContain('import api_pool');
      }
    });

    it('the pool lists every slot on port 3001 and carries the settled balancing and health check', () => {
      expect(handler(directives(render(' api-1 , api-2  api-3 ')), '(api_pool) {')).toEqual([
        'to api-1:3001 api-2:3001 api-3:3001',
        // #14533: round robin, not least_conn (it counts held agent sockets).
        'lb_policy round_robin',
        // Process-local probe, never /ready (a fault every process shares emptied the pool).
        'health_uri /health/serving',
        'health_interval 2s',
        'health_timeout 2s',
        // The decision on #14260: two failures eject, two passes return.
        'health_fails 2',
        'health_passes 2',
        // A `caddy reload` leaves proxied sockets open up to 5 minutes instead of closing them all at once.
        'stream_close_delay 5m',
        // #14260: a request whose connection to a process failed is sent to
        // another one; a request that reached a process is never sent again.
        // #14740: a retry is a fresh round-robin pick that does not skip the
        // process that just refused it, so with requests in parallel each
        // retry can land on the dead process again. 2 retries returned 555 of
        // 4432 requests as 502 after a kill in the two-process suite.
        'lb_retries 24',
        // Paces those retries: a request that finds no process available
        // waits up to 240 ms instead of running through them all at once.
        'lb_try_interval 10ms',
        // A dial that times out (3 s) instead of being refused: no request
        // retries for longer than 2 retries could take before.
        'lb_try_duration 5s',
        'lb_retry_match {',
        'expression false',
        '}',
        // A connection is never reused, so Go's transport never re-sends a GET
        // on a new connection after a kept one closed (that re-send is what a
        // dial-only retry replayed with keep-alive on, #14545).
        'transport http {',
        'keepalive off',
        '}',
      ]);
    });

    it('retries only a request that never reached a process, and ejects on nothing but its own check', () => {
      const rendered = render('api-1,api-2');
      // No passive health check (#14740): Caddy counts every failed round trip
      // against it, not only failed dials; uploads that a client cut short
      // took every healthy process out of the pool.
      expect(rendered).not.toMatch(/fail_duration|max_fails|unhealthy_/);
      for (const directive of ['lb_retries', 'lb_try_interval', 'lb_try_duration']) {
        expect(rendered.match(new RegExp(`^ *${directive} `, 'gm')), directive).toHaveLength(1);
      }
      expect(rendered.match(/^ *keepalive off$/gm)).toHaveLength(1);
    });

    it('the snippet is defined before the site that imports it, at the top level', () => {
      const raw = render('api-1,api-2').split('\n');
      const at = raw.indexOf('(api_pool) {');
      expect(at).toBeGreaterThan(raw.findIndex((l) => l === '}')); // after the global options block
      expect(at).toBeLessThan(raw.findIndex((l) => l.startsWith('{$CADDY_SITE_ADDRESS')));
    });

    it('WebSocket upgrades on the API route take a rotation of their own, through the API route\'s exact handler', () => {
      const rendered = render('api-1,api-2');
      const lines = directives(rendered);
      const apiPaths = lines.find((l) => l.startsWith('@api path '))!.slice('@api path '.length);
      // Both headers, as Node and Caddy's own proxy require for an upgrade.
      expect(handler(lines, '@apiUpgrade {')).toEqual([
        `path ${apiPaths}`,
        'header_regexp Upgrade (?i)^websocket$',
        'header_regexp Connection (?i)(^|,)\\s*upgrade\\s*(,|$)',
      ]);
      expect(handler(lines, 'handle @apiUpgrade {')).toEqual(handler(lines, 'handle @api {'));
      // After the slot and AI routes (they win and stay on one process), before the API route.
      const raw = rendered.split('\n');
      const at = (line: string) => raw.indexOf(line);
      expect(at('  @apiUpgrade {')).toBeGreaterThan(at('  handle @apiSlotUnknown {'));
      expect(at('  @apiUpgrade {')).toBeGreaterThan(at('  handle @aiPinned {'));
      expect(at('  @apiUpgrade {')).toBeGreaterThan(at(`  @api path ${apiPaths}`));
      expect(at('  handle @apiUpgrade {')).toBeLessThan(at('  handle @api {'));
    });

    it('a pooled route is the shipped route with only the upstream swapped for the pool', () => {
      const shipped = directives(readFileSync(PROD, 'utf8'));
      const lines = directives(render('api-1,api-2'));
      for (const opener of ['handle @streaming {', 'handle @oauth {', 'handle @oauthWellKnown {', 'handle @api {']) {
        expect(handler(lines, opener)
          .map((l) => (l === 'reverse_proxy {' ? 'reverse_proxy api:3001 {' : l))
          .filter((l) => l !== 'import api_pool'), opener).toEqual(handler(shipped, opener));
      }
    });

    it.each([
      ['an inline upstream', '    reverse_proxy api:3001\n'],
      ['a scheme', '    reverse_proxy http://api:3001 {\n    }\n'],
      ['a `to` line', '    reverse_proxy {\n      to api:3001\n    }\n'],
    ])('refuses a file with an API upstream it cannot pool: %s', (_name, extra) => {
      const file = path.join(tmp, 'Caddyfile.inline');
      const anchor = '    reverse_proxy api:3001 {\n      # I6: reaches the API origin';
      writeFileSync(file, readFileSync(PROD, 'utf8').replace(anchor, `${extra}${anchor}`));
      expect(refusal('api-1', file)).toMatchObject({ failed: true, stdout: '' });
      expect(refusal('', file).failed, 'with no slots there is nothing to pool').toBe(false);
    });

    it('refuses a file with no API upstream to pool', () => {
      const file = path.join(tmp, 'Caddyfile.noupstream');
      writeFileSync(file, readFileSync(PROD, 'utf8').replaceAll('reverse_proxy api:3001 {', 'reverse_proxy web:4321 {'));
      expect(refusal('api-1', file)).toMatchObject({ failed: true, stdout: '' });
    });

    it('an input that defines its own pool keeps it: no second pool, no upgrade route, no upstream rewritten', () => {
      const file = path.join(tmp, 'Caddyfile.ownpool');
      const text = readFileSync(PROD, 'utf8').replace('{$CADDY_SITE_ADDRESS::80} {', '(api_pool) {\n  to api:3001\n}\n\n{$CADDY_SITE_ADDRESS::80} {');
      writeFileSync(file, text);
      const rendered = execFileSync('sh', [RENDERER, file], { encoding: 'utf8', env: env('api-1,api-2') });
      expect(rendered.match(/^\(api_pool\) \{$/gm)).toHaveLength(1);
      expect(rendered).not.toMatch(/@apiUpgrade|lb_retries/);
      expect(rendered.match(/^ *reverse_proxy api:3001 \{$/gm)?.length).toBe(text.match(/^ *reverse_proxy api:3001 \{$/gm)?.length);
    });

    it('the tunnel site is the shipped tunnel site with only the upstream swapped for the pool', () => {
      const tunnelSite = (text: string) => {
        const lines = directives(text);
        return handler(lines, lines.find((l) => l.startsWith('{$TUNNEL_SITE_ADDRESS'))!);
      };
      const catchAll = (text: string) => handler(tunnelSite(text), 'handle {');
      expect(catchAll(render('api-1,api-2'))
        .map((l) => (l === 'reverse_proxy {' ? 'reverse_proxy api:3001 {' : l))
        .filter((l) => l !== 'import api_pool'))
        .toEqual(catchAll(readFileSync(PROD, 'utf8')));
      expect(catchAll(render('api-1,api-2'))).toContain('import api_pool');
    });
  });

  describe('AI sessions on one process (#13656 W4d)', () => {
    const matcherPaths = (rendered: string, name: string) =>
      rendered.split('\n').find((l) => l.startsWith(`  @${name} path `))!.trim().split(' ').slice(2);

    it('two slots: the AI families go to the first slot, from the API and the streaming route', () => {
      const rendered = render('api-1,api-2');
      expect(matcherPaths(rendered, 'aiPinned')).toEqual([...AI_PINNED_PATHS]);
      expect(matcherPaths(rendered, 'aiPinnedStreaming')).toEqual([...AI_PINNED_STREAMING_PATHS]);
      const lines = directives(rendered);
      const shippedUpstream = (opener: string) => handler(lines, opener).find((l) => l.startsWith('reverse_proxy '))!;
      // Each pinned route is the route it stands for with one upstream: the
      // same compression, client-certificate stages and streaming settings.
      const api = handler(lines, 'handle @api {');
      expect(asShipped(handler(lines, 'handle @aiPinned {'), 'api-1', shippedUpstream('handle @api {')).filter((l) => l !== 'import api_pool'))
        .toEqual(api.filter((l) => l !== 'import api_pool'));
      const streaming = handler(lines, 'handle @streaming {');
      expect(asShipped(handler(lines, 'handle @aiPinnedStreaming {'), 'api-1', shippedUpstream('handle @streaming {')).filter((l) => l !== 'import api_pool'))
        .toEqual(streaming.filter((l) => l !== 'import api_pool'));
      expect(handler(lines, 'handle @aiPinnedStreaming {')).toContain('flush_interval -1');
      // No slot is asserted: a pinned request is not a slot route.
      expect(handler(lines, 'handle @aiPinned {').join('\n')).not.toMatch(/X-Breeze-Api-Slot/);
      expect(handler(lines, 'handle @aiPinnedStreaming {').join('\n')).not.toMatch(/X-Breeze-Api-Slot/);
    });

    it('each pinned route sits just before the route it stands for, so every earlier route still wins', () => {
      const lines = render('api-1,api-2').split('\n');
      const at = (line: string) => lines.indexOf(line);
      expect(at('  handle @aiPinnedStreaming {')).toBeLessThan(at('  @streaming {'));
      expect(lines.slice(at('  handle @aiPinnedStreaming {'), at('  @streaming {')).filter((l) => /^  (handle|@)/.test(l)))
        .toEqual(['  handle @aiPinnedStreaming {']);
      expect(at('  handle @aiPinned {')).toBeLessThan(at('  @api path /api/* /s/* /health /health/* /ready /metrics/* /i/* /activate/*'));
      expect(at('  handle @aiPinned {')).toBeGreaterThan(at('  handle @workerMetrics {'));
      expect(at('  handle @aiPinned {')).toBeLessThan(at('  handle @apiSlot_api-1 {'));
    });

    it.each([
      ['api-1,api-2', undefined], ['api-1,api-2', ''], ['api-1,api-2', '  '], ['api-1,api-2', 'api-2'], ['api-1,api-2', ' api-2 '],
      ['api-1,api-2', '\tapi-2\n'], ['api-2 api-1', undefined], [' api-3 , api-1 ', 'api-1'],
    ])('the proxy and the API choose the same AI slot from %j and BREEZE_AI_SLOT %j', (slots, aiSlot) => {
      vi.stubEnv('BREEZE_API_SLOTS', slots);
      vi.stubEnv('BREEZE_AI_SLOT', aiSlot);
      try {
        const upstream = handler(directives(render(slots, PROD, aiSlot)), 'handle @aiPinned {').find((l) => l.startsWith('reverse_proxy '));
        expect(upstream).toBe(`reverse_proxy ${breezeAiSlot()}:3001 {`);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('BREEZE_AI_SLOT names the AI slot', () => {
      const lines = directives(render('api-1,api-2', PROD, ' api-2 '));
      expect(handler(lines, 'handle @aiPinned {')).toContain('reverse_proxy api-2:3001 {');
      expect(handler(lines, 'handle @aiPinnedStreaming {')).toContain('reverse_proxy api-2:3001 {');
      expect(render('api-1,api-2', PROD, '')).toBe(render('api-1,api-2'));
    });

    it.each(['api-3', 'API-2', 'api-1,api-2', 'api-2:3001'])('refuses BREEZE_AI_SLOT %j, which is not a listed slot, and prints nothing', (aiSlot) => {
      expect(refusal('api-1,api-2', PROD, aiSlot)).toMatchObject({ failed: true, stdout: '' });
    });

    it('every streaming path is pinned, or is legacy MCP SSE, which #14366 handled', () => {
      const prod = directives(readFileSync(PROD, 'utf8'));
      const streaming = handler(prod, '@streaming {').map((l) => l.replace(/^path /, ''));
      expect(streaming.filter((p) => p !== '/api/v1/mcp/sse').sort()).toEqual([...AI_PINNED_STREAMING_PATHS].sort());
    });

    it('refuses a file whose streaming route lacks a pinned streaming path', () => {
      const file = path.join(tmp, 'Caddyfile.nostream');
      writeFileSync(file, readFileSync(PROD, 'utf8').replace('    path /api/v1/ai/sessions/*/stream\n', ''));
      expect(refusal('api-1', file)).toMatchObject({ failed: true, stdout: '' });
      expect(refusal('', file).failed, 'with no slots there is nothing to find').toBe(false);
    });
  });
});

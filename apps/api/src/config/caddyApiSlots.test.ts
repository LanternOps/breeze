import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { breezeAiSlot, ROUTED_SLOT_MAX_LENGTH, splitApiSlots, isRoutableSlot } from './env';
import { AI_PINNED_PATHS, AI_PINNED_STREAMING_PATHS } from '../services/apiSlots';

/**
 * docker/render-caddy-api-slots.sh (#13656 W3a2): the proxy file it prints for
 * no slots and for two. What real Caddy then does with a request is
 * scripts/check-api-slot-routing.sh.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const RENDERER = path.join(REPO_ROOT, 'docker/render-caddy-api-slots.sh');
const PROD = path.join(REPO_ROOT, 'docker/Caddyfile.prod');
const TEST_STACK = path.join(REPO_ROOT, 'docker/Caddyfile.multi-api.test');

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

/** The rendered lines that are not in the input; every input line must still be there, in order. */
function added(rendered: string, file = PROD): string {
  const out: string[] = [];
  const input = readFileSync(file, 'utf8').split('\n');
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
    expect(render(slots, TEST_STACK, 'api-2')).toBe(readFileSync(TEST_STACK, 'utf8'));
  });

  it('the shipped proxy file itself routes no slot', () => {
    expect(readFileSync(PROD, 'utf8')).not.toMatch(/apiSlot|X-Breeze-Api-Slot/);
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
      .map((l) => (l === 'reverse_proxy api-1:3001 {' ? 'reverse_proxy api:3001 {' : l))).toEqual(handler(lines, 'handle @api {'));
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

  it('the test stack gets the same routes', () => {
    expect(added(render('api-1,api-2', TEST_STACK), TEST_STACK)).toBe(added(render('api-1,api-2')));
  });

  // #14533: what the test stack's proxy runs with, after rendering.
  it('the test stack keeps its health thresholds and separate upgrade rotation; slot routes stay on one process', () => {
    const rendered = render('api-1,api-2', TEST_STACK);
    const lines = directives(rendered);
    const pool = handler(lines, '(api_pool) {');
    expect(pool).toContain('health_fails 2');
    expect(pool).toContain('health_passes 2');
    expect(pool).toContain('health_uri /health/serving');
    for (const opener of ['handle @apiSlot_api-1 {', 'handle @apiSlot_api-2 {', 'handle @aiPinned {', 'handle @aiPinnedStreaming {']) {
      expect(handler(lines, opener), opener).not.toContain('import api_pool');
    }
    const raw = rendered.split('\n');
    const at = (line: string) => raw.indexOf(line);
    expect(at('  @apiUpgrade {')).toBeGreaterThan(at('  handle @apiSlotUnknown {'));
    expect(at('  @apiUpgrade {')).toBeGreaterThan(at('  handle @aiPinned {'));
    expect(at('  handle @apiUpgrade {')).toBeLessThan(at('  handle @api {'));
  });

  describe('AI sessions on one process (#13656 W4d)', () => {
    const matcherPaths = (rendered: string, name: string) =>
      rendered.split('\n').find((l) => l.startsWith(`  @${name} path `))!.trim().split(' ').slice(2);

    it.each([[PROD], [TEST_STACK]])('two slots: the AI families go to the first slot, from the API and the streaming route (%s)', (file) => {
      const rendered = render('api-1,api-2', file);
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

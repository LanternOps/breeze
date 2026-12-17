import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ROUTED_SLOT_MAX_LENGTH, splitApiSlots, isRoutableSlot } from './env';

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

const env = (slots?: string) => ({ PATH: process.env.PATH ?? '', ...(slots === undefined ? {} : { BREEZE_API_SLOTS: slots }) });
const render = (slots?: string, file = PROD) => execFileSync('sh', [RENDERER, file], { encoding: 'utf8', env: env(slots) });
function refusal(slots: string, file = PROD) {
  const { status, stdout, stderr } = spawnSync('sh', [RENDERER, file], { encoding: 'utf8', env: env(slots) });
  return { failed: status !== 0, stdout, stderr };
}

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
    const directives = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const handler = (lines: string[], opener: string) => {
      const start = lines.indexOf(opener);
      let depth = 1;
      let end = start;
      while (depth > 0) { end += 1; depth += lines[end]!.endsWith('{') ? 1 : lines[end] === '}' ? -1 : 0; }
      return lines.slice(start + 1, end);
    };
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
});

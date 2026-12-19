import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { API_2_CONTAINER } from '../__tests__/multiApi/stack';

/**
 * The TEST-ONLY two-process API topology (#13656 W5a0): what the overlay
 * renders to, and that its proxy file treats client-supplied headers exactly
 * as the shipped docker/Caddyfile.prod does. The topology's behaviour is
 * covered against a running stack by src/__tests__/multiApi (the `multi-api`
 * workflow), which does not run on most PRs; this file does.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const OVERLAY = 'docker/docker-compose.multi-api.test.yml';
const ENV_FILE = 'docker/multi-api.test.env';
const CADDYFILE = 'docker/Caddyfile.multi-api.test';

// Same allowance as requestDatabaseCompose.test.ts: a cold docker CLI spawn is
// slow on a loaded runner.
const DOCKER_SPAWN_TIMEOUT_MS = 60_000;

interface RenderedService {
  container_name?: string;
  image?: string;
  profiles?: string[];
  command?: string[];
  environment?: Record<string, string | null>;
  ports?: Array<{ host_ip?: string; published?: string; target: number }>;
  volumes?: Array<{ type: string; source: string; target: string }>;
  depends_on?: Record<string, { condition: string }>;
  networks?: Record<string, { aliases?: string[] } | null>;
}

interface RenderedProject {
  name: string;
  services: Record<string, RenderedService>;
  networks: Record<string, { name: string }>;
}

function render(): RenderedProject {
  // A shell variable outranks --env-file, so nothing but PATH/HOME may leak in.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  return JSON.parse(execFileSync('docker', [
    'compose', '--project-directory', REPO_ROOT,
    '--env-file', path.join(REPO_ROOT, ENV_FILE),
    '-f', path.join(REPO_ROOT, 'docker-compose.yml'),
    '-f', path.join(REPO_ROOT, OVERLAY),
    // Profiled services too: a name clash with one of them is still a clash.
    '--profile', '*',
    'config', '--format', 'json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', env })) as RenderedProject;
}

describe('two-process API test topology (#13656 W5a0)', () => {
  let project: RenderedProject;
  const byRole = (role: string) => Object.entries(project.services)
    .filter(([, service]) => service.environment?.BREEZE_ROLE === role)
    .map(([name]) => name)
    .sort();

  beforeAll(() => {
    project = render();
  }, DOCKER_SPAWN_TIMEOUT_MS);

  it('renders two api-role services with distinct container names, one worker and no `all` process', () => {
    expect(byRole('api')).toEqual(['api', 'api-2']);
    expect(byRole('worker')).toEqual(['worker']);
    expect(byRole('all')).toEqual([]);

    const { api, 'api-2': api2, worker } = project.services;
    expect(api!.container_name).toBeTruthy();
    expect(api2!.container_name).toBeTruthy();
    expect(api!.container_name).not.toBe(api2!.container_name);
    expect(api2!.container_name, 'the container the suite kills').toBe(API_2_CONTAINER);
    expect(api2!.image).toBe(api!.image);
    expect(worker!.image).toBe(api!.image);
    // Opt-in in the shipped file, always on here: an `api` process starts no
    // global workers, so without it nothing would.
    expect(worker!.profiles ?? []).toEqual([]);
  });

  it('gives both API processes the same environment but for their slot', () => {
    const { BREEZE_INSTANCE_SLOT: slot1, ...env1 } = project.services.api!.environment!;
    const { BREEZE_INSTANCE_SLOT: slot2, ...env2 } = project.services['api-2']!.environment!;
    expect([slot1, slot2]).toEqual(['api-1', 'api-2']);
    expect(env2).toEqual(env1);
    // On here before any release turns it on (plan, W3a1).
    expect(env1.BREEZE_REMOTE_TICKET_V3).toBe('true');
    // The slots the proxy routes are the slots the processes hold, and each name
    // resolves to its process (#13656 W3a2).
    expect(env1.BREEZE_API_SLOTS).toBe(`${slot1},${slot2}`);
    const reachable = (name: string) => [name, ...(project.services[name]!.networks?.breeze?.aliases ?? [])];
    expect(reachable('api')).toContain(slot1);
    expect(reachable('api-2')).toContain(slot2);
    // The worker owns no agent socket, so it has no slot to route to.
    expect(project.services.worker!.environment).not.toHaveProperty('BREEZE_INSTANCE_SLOT');
  });

  it('cannot collide with, or be mistaken for, a shipped stack on the same host', () => {
    const shipped = new Set(
      [...readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8').matchAll(/^\s+container_name:\s*(\S+)/gm)]
        .map((m) => m[1]!),
    );
    expect(shipped.size).toBeGreaterThan(3);
    const names = Object.values(project.services).map((s) => s.container_name).filter((n): n is string => !!n);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => shipped.has(n))).toEqual([]);
    expect(project.name).toBe('breeze-multi-api');
    expect(project.networks.breeze!.name).not.toBe('breeze');
  });

  it('publishes every port on loopback by default', () => {
    const ports = Object.entries(project.services)
      .flatMap(([name, service]) => (service.ports ?? []).map((p) => ({ name, ...p })))
      .filter((p) => p.name !== 'coturn'); // profile `turn`, never part of this topology
    expect(ports.map((p) => p.name).sort()).toEqual(['api', 'api-2', 'caddy', 'redis']);
    for (const port of ports) expect(port.host_ip, `${port.name}:${port.target}`).toBe('127.0.0.1');
  });

  it('keeps the connection budget of the plan: two 15-permit API pools, one worker, 200 connections', () => {
    const max = Number(/max_connections=(\d+)/.exec(project.services.postgres!.command!.join(' '))?.[1]);
    expect(max).toBe(200);
    const pool = (service: string) => Number(project.services[service]!.environment!.DB_POOL_MAX || 30);
    expect([pool('api'), pool('api-2')]).toEqual([15, 15]);
    // Side connections: 4 per process (plan, "The budget rule").
    const used = ['api', 'api-2', 'worker'].reduce((sum, service) => sum + pool(service) + 4, 0);
    expect(used).toBeLessThanOrEqual(0.8 * max);
  });

  it('puts the two-upstream proxy file in front and waits for both processes', () => {
    const caddy = project.services.caddy!;
    const mounts = caddy.volumes!.filter((v) => v.target === '/etc/caddy/Caddyfile');
    expect(mounts.map((m) => m.source)).toEqual([path.join(REPO_ROOT, CADDYFILE)]);
    expect(existsSync(mounts[0]!.source)).toBe(true);
    // Rendered at start, from the list the API processes get (#13656 W3a2).
    expect(caddy.volumes!.filter((v) => v.target === '/etc/caddy/render-caddy-api-slots.sh').map((v) => v.source))
      .toEqual([path.join(REPO_ROOT, 'docker/render-caddy-api-slots.sh')]);
    expect(caddy.command!.join('\n')).toContain('render-caddy-api-slots.sh /etc/caddy/Caddyfile > /tmp/Caddyfile');
    expect(caddy.environment!.BREEZE_API_SLOTS).toBe(project.services.api!.environment!.BREEZE_API_SLOTS);
    expect(Object.keys(caddy.depends_on!).sort()).toEqual(['api', 'api-2']);
    // Never empty: Caddy would then start with no upstream and no error.
    expect(caddy.environment!.MULTI_API_UPSTREAMS).toBe('api:3001 api-2:3001');
  });
  it('gives every process the shared upload, screenshot and transcript directories (#14253)', () => {
    const shared = '/var/lib/breeze-shared';
    for (const name of ['api', 'api-2', 'worker']) {
      const service = project.services[name]!;
      expect(service.volumes, name).toContainEqual(expect.objectContaining({ source: 'api_shared', target: shared }));
      expect(service.environment, name).toMatchObject({
        SOFTWARE_UPLOAD_DIR: `${shared}/uploads`,
        SOFTWARE_UPLOAD_DIR_SHARED: 'true',
        SCREENSHOT_STORAGE_DIR: `${shared}/screenshots`,
        CLAUDE_CONFIG_DIR: `${shared}/claude`,
        AI_TRANSCRIPT_DIR_SHARED: 'true',
      });
    }
  });

  it('keeps slots out of the shipped compose files until the multi-API topology ships (#13656 W5a)', () => {
    for (const file of ['docker-compose.yml', 'deploy/docker-compose.prod.yml']) {
      expect(readFileSync(path.join(REPO_ROOT, file), 'utf8'), file).not.toMatch(/BREEZE_API_SLOTS|BREEZE_INSTANCE_SLOT|render-caddy-api-slots/);
    }
  });

  it('keeps shared storage out of the shipped compose files (#14253)', () => {
    for (const file of ['docker-compose.yml', 'deploy/docker-compose.prod.yml']) {
      const text = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(text, file).not.toMatch(/api_shared|SOFTWARE_UPLOAD_DIR|AI_TRANSCRIPT_DIR_SHARED|SCREENSHOT_STORAGE_DIR/);
    }
  });
});

/** Directives of a Caddyfile, one per line: comments gone, whitespace collapsed. */
function directives(rel: string): string[] {
  return readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '').trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

/** The lines of the first block opened by exactly `opener`, inner lines only. */
function block(lines: string[], opener: string): string[] {
  const start = lines.indexOf(opener);
  if (start === -1) throw new Error(`no \`${opener}\` block`);
  let depth = 1;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i]!.endsWith('{')) depth += 1;
    else if (lines[i] === '}') depth -= 1;
    if (depth === 0) return lines.slice(start + 1, i);
  }
  throw new Error(`unclosed \`${opener}\` block`);
}

describe('docker/Caddyfile.multi-api.test against docker/Caddyfile.prod', () => {
  const MIRROR = 'change docker/Caddyfile.prod first, then mirror it in docker/Caddyfile.multi-api.test';
  const SITE = '{$CADDY_SITE_ADDRESS::80} {';
  let prod: string[];
  let test: string[];

  beforeAll(() => {
    prod = directives('docker/Caddyfile.prod');
    test = directives(CADDYFILE);
  });

  it('trusts the same proxies for the client address', () => {
    expect(block(test, 'servers {'), MIRROR).toEqual(block(prod, 'servers {'));
  });

  it('strips the same client-supplied headers before any route', () => {
    const stripped = (lines: string[]) => block(lines, SITE).filter((l) => l.startsWith('request_header '));
    expect(stripped(test), MIRROR).toEqual(stripped(prod));
    expect(stripped(test)).toContain('request_header -X-Breeze-Client-Cert-Verified');
    const site = block(test, SITE);
    const lastStrip = site.map((l) => l.startsWith('request_header ')).lastIndexOf(true);
    expect(lastStrip).toBeLessThan(site.findIndex((l) => l.startsWith('handle ')));
  });

  // Each API route must be the shipped route with only the upstream swapped for
  // the pool, so the client-certificate headers cannot differ.
  it.each(['@streaming', '@oauth', '@oauthWellKnown', '@api'])('%s matches the shipped route', (matcher) => {
    const route = (lines: string[]) => {
      const site = block(lines, SITE);
      const inline = site.filter((l) => l.startsWith(`${matcher} path `));
      return {
        matcher: inline.length > 0 ? inline : block(site, `${matcher} {`),
        handler: block(site, `handle ${matcher} {`),
      };
    };
    const swapped = route(test);
    expect(swapped.handler.filter((l) => l === 'import api_pool')).toHaveLength(1);
    swapped.handler = swapped.handler
      .map((l) => (l === 'reverse_proxy {' ? 'reverse_proxy api:3001 {' : l))
      .filter((l) => l !== 'import api_pool');
    expect(swapped, MIRROR).toEqual(route(prod));
  });

  it('has the shipped remote-access barrier and tunnel site, the upstream apart', () => {
    for (const opener of ['@remoteAccessClosed {', 'handle @remoteAccessClosed {']) {
      expect(block(block(test, SITE), opener), MIRROR).toEqual(block(block(prod, SITE), opener));
    }
    const tunnelSite = (lines: string[]) => block(lines, '{$TUNNEL_SITE_ADDRESS:http://tunnel-disabled.invalid} {');
    expect(tunnelSite(test)
      .map((l) => (l === 'reverse_proxy {' ? 'reverse_proxy api:3001 {' : l))
      .filter((l) => l !== 'import api_pool'), MIRROR).toEqual(tunnelSite(prod));
  });

  // #14533: the default install has one upstream and must stay exactly as on
  // main. The shipped multi-upstream block is W5a's (#14260), not this file's.
  it('leaves the shipped proxy file with one API upstream and no balancing or health check', () => {
    expect(prod.filter((l) => l.startsWith('reverse_proxy ') && /\bapi(-\d+)?:/.test(l)).every((l) => l === 'reverse_proxy api:3001 {'))
      .toBe(true);
    expect(prod.filter((l) => /^reverse_proxy api:3001 \{$/.test(l)).length).toBeGreaterThan(3);
    expect(prod.filter((l) => /^(lb_|health_|fail_duration|max_fails|unhealthy_|to )/.test(l))).toEqual([]);
    expect(prod.some((l) => l.includes('api_pool') || l.includes('MULTI_API_UPSTREAMS'))).toBe(false);
  });

  it('reaches the worker metrics as the shipped file does', () => {
    const handler = (lines: string[]) => block(block(lines, SITE), 'handle @workerMetrics {');
    expect(handler(test), MIRROR).toEqual(handler(prod));
  });

  it('sends API traffic only through the health-checked two-upstream pool', () => {
    const pool = block(test, '(api_pool) {');
    expect(pool).toContain('to {$MULTI_API_UPSTREAMS:api:3001 api-2:3001}');
    expect(test.filter((l) => /^reverse_proxy .*\bapi(-2)?:/.test(l))).toEqual([]);
  });

  // #14533 (lab gate L2): what takes a process out of the rotation, and how
  // requests are spread. src/__tests__/multiApi/proxyUpstreams.test.ts holds
  // the behaviour against two real processes.
  it('takes a process out only for a fault of its own, and spreads requests without counting held sockets', () => {
    const pool = block(test, '(api_pool) {');
    // Process-local: alive and not shutting down. `/ready` checks the database,
    // Redis and the queues every process shares, so one shared fault emptied
    // the pool and the proxy answered 503 itself.
    expect(pool).toContain('health_uri /health/serving');
    expect(pool.filter((l) => l.startsWith('health_uri '))).toHaveLength(1);
    // `least_conn` counts every proxied agent socket, so the process holding
    // more sockets got almost no requests and every new socket.
    expect(pool.filter((l) => l.startsWith('lb_policy '))).toEqual(['lb_policy round_robin']);
    // No retry and no passive ejection. A request that may have reached a
    // process is never replayed: even a dial-failures-only retry replays a GET
    // that a process held when it died (proxyUpstreams.test.ts measures it).
    expect(pool.filter((l) => /^(lb_retr|lb_try_|fail_duration|max_fails|unhealthy_)/.test(l))).toEqual([]);
    // proxyUpstreams.test.ts waits interval + timeout for a check to fail.
    expect(pool).toContain('health_interval 2s');
    expect(pool).toContain('health_timeout 2s');
    // The decision on #14260: two failed checks take a process out, two passed
    // checks bring it back (Caddy's defaults are one each).
    expect(pool.filter((l) => l.startsWith('health_fails '))).toEqual(['health_fails 2']);
    expect(pool.filter((l) => l.startsWith('health_passes '))).toEqual(['health_passes 2']);
  });

  // #14533 review: one rotation for plain requests and WebSocket upgrades let
  // alternating enrolment and socket requests put every socket on one process.
  // Upgrades get their own `reverse_proxy` (its own round robin), identical to
  // the API route in everything else.
  it('balances WebSocket upgrades in a rotation of their own, through the API route\'s exact handler', () => {
    const site = block(test, SITE);
    const apiPaths = site.find((l) => l.startsWith('@api path '))!.slice('@api path '.length);
    // Both headers, as Node and Caddy's own proxy require for an upgrade
    // (round 3): `Upgrade: websocket` alone is a plain request.
    expect(block(site, '@apiUpgrade {')).toEqual([
      `path ${apiPaths}`,
      'header_regexp Upgrade (?i)^websocket$',
      'header_regexp Connection (?i)(^|,)\\s*upgrade\\s*(,|$)',
    ]);
    expect(block(site, 'handle @apiUpgrade {')).toEqual(block(site, 'handle @api {'));
    expect(block(site, 'handle @apiUpgrade {').filter((l) => l === 'import api_pool')).toHaveLength(1);
    // Tried before the API route (named matchers keep file order), after its
    // matcher line: render-caddy-api-slots.sh puts the slot and AI routes
    // before that line, so they still win and stay on their one process.
    const at = (line: string) => site.indexOf(line);
    expect(at('@api path ' + apiPaths)).toBeLessThan(at('@apiUpgrade {'));
    expect(at('handle @apiUpgrade {')).toBeLessThan(at('handle @api {'));
  });

});

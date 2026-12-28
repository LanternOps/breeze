import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { API_2_CONTAINER } from '../__tests__/multiApi/stack';

/**
 * The TEST-ONLY two-process API stack (#13656 W5a0, W5a): the shipped override
 * deploy/docker-compose.multi-api.yml with the test layer on top, and that the
 * layer changes nothing the suite is meant to test (the proxy file, its
 * rendering, the processes' settings). The topology's behaviour is covered
 * against a running stack by src/__tests__/multiApi (the `multi-api`
 * workflow), which does not run on most PRs; this file does. The shipped
 * override alone: multiApiShippedTopology.test.ts.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SHIPPED = 'deploy/docker-compose.multi-api.yml';
const OVERLAY = 'docker/docker-compose.multi-api.test.yml';
const ENV_FILE = 'docker/multi-api.test.env';
/** What the test layer adds to each API process. */
const TEST_ONLY_API_ENV = ['REQUIRE_REDIS_ON_STARTUP', 'BINARY_SOURCE', 'TUNNEL_ORIGIN_TEMPLATE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'];

// Same allowance as requestDatabaseCompose.test.ts: a cold docker CLI spawn is
// slow on a loaded runner.
const DOCKER_SPAWN_TIMEOUT_MS = 60_000;

interface RenderedService {
  container_name?: string;
  image?: string;
  profiles?: string[];
  command?: string[];
  entrypoint?: string[];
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

function render({ layers = [SHIPPED, OVERLAY], profiles = [] as string[] } = {}): RenderedProject {
  // A shell variable outranks --env-file, so nothing but PATH/HOME may leak in.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  return JSON.parse(execFileSync('docker', [
    'compose', '--project-directory', REPO_ROOT,
    '--env-file', path.join(REPO_ROOT, ENV_FILE),
    '-f', path.join(REPO_ROOT, 'docker-compose.yml'),
    ...layers.flatMap((layer) => ['-f', path.join(REPO_ROOT, layer)]),
    ...profiles.flatMap((profile) => ['--profile', profile]),
    'config', '--format', 'json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', env })) as RenderedProject;
}

describe('two-process API test topology (#13656 W5a0)', () => {
  let project: RenderedProject;
  let everything: RenderedProject;
  let shipped: RenderedProject;
  const byRole = (role: string) => Object.entries(project.services)
    .filter(([, service]) => service.environment?.BREEZE_ROLE === role)
    .map(([name]) => name)
    .sort();

  beforeAll(() => {
    project = render();
    // Profiled services too: a name clash with one of them is still a clash.
    everything = render({ profiles: ['*'] });
    shipped = render({ layers: [SHIPPED] });
  }, 3 * DOCKER_SPAWN_TIMEOUT_MS);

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
    const names = Object.values(everything.services).map((s) => s.container_name).filter((n): n is string => !!n);
    expect(names.length).toBeGreaterThanOrEqual(Object.keys(everything.services).length - 1); // the worker has none in the base
    expect(names.filter((n) => !n.startsWith('breeze-multi-api'))).toEqual([]);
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

  it('puts the shipped proxy file, rendered as a shipped install renders it, in front and waits for both processes', () => {
    const caddy = project.services.caddy!;
    const mounts = caddy.volumes!.filter((v) => v.target === '/etc/caddy/Caddyfile');
    expect(mounts.map((m) => m.source)).toEqual([path.join(REPO_ROOT, 'docker/Caddyfile.prod')]);
    expect(existsSync(mounts[0]!.source)).toBe(true);
    // Rendered at start, from the list the API processes get (#13656 W3a2, W5a).
    expect(caddy.volumes!.filter((v) => v.target === '/etc/caddy/render-caddy-api-slots.sh').map((v) => v.source))
      .toEqual([path.join(REPO_ROOT, 'docker/render-caddy-api-slots.sh')]);
    expect(caddy.command!.join('\n')).toContain('render-caddy-api-slots.sh /etc/caddy/Caddyfile > /tmp/Caddyfile');
    expect(caddy.environment!.BREEZE_API_SLOTS).toBe(project.services.api!.environment!.BREEZE_API_SLOTS);
    expect(Object.keys(caddy.depends_on!).sort()).toEqual(['api', 'api-2']);
  });

  // What the suite tests is the shipped topology: the layer may add ports,
  // names, a model stub and restart policies, and nothing the proxy or the
  // processes decide with.
  it('the test layer leaves the shipped proxy and API settings as they are', () => {
    const { caddy } = project.services;
    expect(caddy!.entrypoint).toEqual(shipped.services.caddy!.entrypoint);
    expect(caddy!.command).toEqual(shipped.services.caddy!.command);
    expect(caddy!.volumes).toEqual(shipped.services.caddy!.volumes);
    const siteOnly = new Set(['CADDY_SITE_ADDRESS', 'TUNNEL_SITE_ADDRESS', 'TUNNEL_HOST_SUFFIX']);
    for (const [key, value] of Object.entries(shipped.services.caddy!.environment!)) {
      if (!siteOnly.has(key)) expect(caddy!.environment![key], `caddy.${key}`).toBe(value);
    }
    const added = (layered: object, base: object) => Object.keys(layered).filter((k) => !Object.hasOwn(base, k)).sort();
    expect(added(caddy!.environment!, shipped.services.caddy!.environment!)).toEqual([]);
    for (const name of ['api', 'api-2']) {
      const env = project.services[name]!.environment!;
      for (const [key, value] of Object.entries(shipped.services[name]!.environment!)) {
        if (!TEST_ONLY_API_ENV.includes(key)) expect(env[key], `${name}.${key}`).toBe(value);
      }
      // Exactly the test-only keys are new; nothing the processes decide with.
      expect(added(env, shipped.services[name]!.environment!), name).toEqual(
        TEST_ONLY_API_ENV.filter((k) => !Object.hasOwn(shipped.services[name]!.environment!, k)).sort());
      for (const key of ['image', 'command', 'healthcheck', 'stop_grace_period', 'cap_drop', 'security_opt', 'user'] as const) {
        expect((project.services[name] as Record<string, unknown>)[key], `${name}.${key}`)
          .toEqual((shipped.services[name] as Record<string, unknown>)[key]);
      }
      expect(project.services[name]!.volumes, name).toEqual(shipped.services[name]!.volumes);
      expect(project.services[name]!.networks, name).toEqual(shipped.services[name]!.networks);
    }
    expect(project.services.postgres!.command).toEqual(shipped.services.postgres!.command);
    expect(project.services.worker!.environment).toEqual(shipped.services.worker!.environment);
    expect(project.services.worker!.volumes).toEqual(shipped.services.worker!.volumes);
    expect(project.services.worker!.depends_on).toEqual(shipped.services.worker!.depends_on);
    expect(project.services['api-shared-init']!.command).toEqual(shipped.services['api-shared-init']!.command);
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

  it('keeps slots out of the shipped base compose files: only the opt-in override has them (#13656 W5a)', () => {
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

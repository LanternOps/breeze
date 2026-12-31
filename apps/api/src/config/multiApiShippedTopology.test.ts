import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SHUTDOWN_TAKERS_READ_TIMEOUT_MS } from '../services/apiProcessDrain';
import { DEFAULT_PHASE_TIMEOUT_MS, WORKERS_PHASE_TIMEOUT_MS } from '../services/shutdownPhases';

/**
 * The shipped multi-API topology (#13656 W5a, #14260): the opt-in override
 * deploy/docker-compose.multi-api.yml on top of the root docker-compose.yml, and
 * what a default install renders without it. The two-process suite
 * (src/__tests__/multiApi, the `multi-api` workflow) runs this override with a
 * test layer on top; this file runs on every PR (Test API).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const OVERRIDE = 'deploy/docker-compose.multi-api.yml';
const ENV_FILE = '.env.example';
const DOCKER_SPAWN_TIMEOUT_MS = 60_000;

/** What the override adds to a process and a default install never has. */
const OVERRIDE_ONLY_ENV = [
  'BREEZE_API_SLOTS', 'BREEZE_INSTANCE_SLOT', 'BREEZE_AI_SLOT', 'BREEZE_REMOTE_TICKET_V3',
  'SOFTWARE_UPLOAD_DIR', 'SOFTWARE_UPLOAD_DIR_SHARED', 'SCREENSHOT_STORAGE_DIR', 'AI_TRANSCRIPT_DIR_SHARED',
  'BREEZE_API_DRAIN_TOKEN',
];

interface RenderedService {
  container_name?: string;
  image?: string;
  profiles?: string[];
  entrypoint?: string[] | null;
  command?: string[] | null;
  user?: string;
  restart?: string;
  environment?: Record<string, string | null>;
  ports?: unknown[];
  volumes?: Array<{ type: string; source: string; target: string; read_only?: boolean }>;
  depends_on?: Record<string, { condition: string }>;
  networks?: Record<string, { aliases?: string[]; ipv4_address?: string } | null>;
  healthcheck?: unknown;
  cap_drop?: string[];
  security_opt?: string[];
  tmpfs?: string[];
  secrets?: unknown[];
  stop_grace_period?: string;
}

interface RenderedProject {
  services: Record<string, RenderedService>;
  volumes?: Record<string, unknown>;
}

const tmp = mkdtempSync(path.join(tmpdir(), 'multi-api-shipped-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function render(files: string[], extraEnv: Record<string, string> = {}, profiles: string[] = []): RenderedProject {
  // A shell variable outranks --env-file, so nothing but PATH/HOME may leak in.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...extraEnv };
  return JSON.parse(execFileSync('docker', [
    'compose', '--project-directory', REPO_ROOT,
    '--env-file', path.join(REPO_ROOT, ENV_FILE),
    ...files.flatMap((f) => ['-f', path.isAbsolute(f) ? f : path.join(REPO_ROOT, f)]),
    ...profiles.flatMap((p) => ['--profile', p]),
    'config', '--format', 'json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', env })) as RenderedProject;
}

const maxConnections = (project: RenderedProject) =>
  Number(/max_connections=(\d+)/.exec((project.services.postgres!.command ?? []).join(' '))?.[1]);
const apiProcesses = (project: RenderedProject) => Object.entries(project.services)
  .filter(([, s]) => s.environment?.BREEZE_ROLE === 'api')
  .map(([name]) => name)
  .sort();

/** Runs the W5p budget script in --enforce on a rendered project. */
async function budget(project: RenderedProject): Promise<{ code: number; out: string }> {
  const { main } = await import(path.join(REPO_ROOT, 'scripts/check-db-connection-budget.mjs')) as {
    main: (argv: string[], io: Record<string, unknown>) => Promise<number>;
  };
  const lines: string[] = [];
  const code = await main(['--enforce', '--config-json', 'rendered.json'], {
    stdout: (t: string) => lines.push(t),
    stderr: (t: string) => lines.push(t),
    readConfig: async () => JSON.stringify(project),
  });
  return { code, out: lines.join('\n') };
}

/** One more API process at the override's pool size, beyond the four it ships (budget only). */
function fifthProcessFile(): string {
  const file = path.join(tmp, 'api-5.yml');
  writeFileSync(file, [
    'services:',
    '  api-5:',
    '    extends:',
    '      file: docker-compose.yml',
    '      service: api',
    '    container_name: breeze-api-5',
    '    environment:',
    '      BREEZE_ROLE: api',
    '      DB_POOL_MAX: 15',
    '',
  ].join('\n'));
  return file;
}

describe('a default install renders as today: no slots, one API process (#14260)', () => {
  let project: RenderedProject;
  beforeAll(() => {
    project = render(['docker-compose.yml']);
  }, DOCKER_SPAWN_TIMEOUT_MS);

  it('one `all` process and the worker behind its opt-in profile', () => {
    expect(Object.entries(project.services).filter(([, s]) => s.environment?.BREEZE_ROLE).map(([n, s]) => `${n}:${s.environment!.BREEZE_ROLE}`))
      .toEqual(['api:all']);
    expect(Object.keys(project.services)).not.toContain('api-2');
    expect(Object.keys(project.services)).not.toContain('api-shared-init');
    expect(render(['docker-compose.yml'], {}, ['worker-split']).services.worker!.environment!.BREEZE_ROLE).toBe('worker');
  });

  it('no service gets a slot, V3 tickets or a shared directory', () => {
    for (const [name, service] of Object.entries(project.services)) {
      for (const key of OVERRIDE_ONLY_ENV) expect(service.environment ?? {}, `${name}.${key}`).not.toHaveProperty(key);
      expect((service.volumes ?? []).map((v) => v.source), name).not.toContain('api_shared');
    }
  });

  it('the proxy runs the shipped file as it is: no renderer, no entrypoint', () => {
    const caddy = project.services.caddy!;
    expect(caddy.entrypoint ?? null).toBeNull();
    expect(caddy.command ?? null).toBeNull();
    expect(caddy.volumes!.filter((v) => v.target.startsWith('/etc/caddy/')).map((v) => [v.source, v.target]))
      .toEqual([[path.join(REPO_ROOT, 'docker/Caddyfile.prod'), '/etc/caddy/Caddyfile']]);
  });

  it('the database keeps the Postgres default of 100 connections and passes the budget', async () => {
    expect(maxConnections(project)).toBe(100);
    expect((await budget(project)).code).toBe(0);
  });
});

describe('deploy/docker-compose.multi-api.yml (#14260)', () => {
  let project: RenderedProject;
  let base: RenderedProject;
  beforeAll(() => {
    base = render(['docker-compose.yml']);
    project = render(['docker-compose.yml', OVERRIDE]);
  }, 2 * DOCKER_SPAWN_TIMEOUT_MS);

  it('runs `api` as slot api-1 and api-2 beside it, both `api`-role, and one worker', () => {
    expect(apiProcesses(project)).toEqual(['api', 'api-2']);
    const { api, 'api-2': api2, worker } = project.services;
    expect([api!.environment!.BREEZE_INSTANCE_SLOT, api2!.environment!.BREEZE_INSTANCE_SLOT]).toEqual(['api-1', 'api-2']);
    // Slot 1 keeps the service and container of a one-process install: web,
    // portal and the proxy depend on it, and web SSR addresses it.
    expect(api!.container_name).toBe(base.services.api!.container_name);
    expect(api2!.container_name).toBe('breeze-api-2');
    expect(api2!.image).toBe(api!.image);
    // An `api` process starts no global workers, so the worker must run.
    expect(worker!.profiles ?? []).toEqual([]);
    expect(worker!.environment!.BREEZE_ROLE).toBe('worker');
    expect(worker!.environment).not.toHaveProperty('BREEZE_INSTANCE_SLOT');
  });

  it('gives every API process the same environment but for its slot', () => {
    const { BREEZE_INSTANCE_SLOT: _s1, ...env1 } = project.services.api!.environment!;
    const { BREEZE_INSTANCE_SLOT: _s2, ...env2 } = project.services['api-2']!.environment!;
    expect(env2).toEqual(env1);
    expect(env1).toMatchObject({
      BREEZE_ROLE: 'api',
      BREEZE_API_SLOTS: 'api-1,api-2',
      BREEZE_AI_SLOT: '',
      BREEZE_REMOTE_TICKET_V3: 'true',
      DB_POOL_MAX: '15',
    });
    // The rest is the shipped `api` service's, unchanged (INTERNAL_API_HOSTS: next case).
    const { BREEZE_ROLE: _r, DB_POOL_MAX: _p, CLAUDE_CONFIG_DIR: _c, INTERNAL_API_HOSTS: _h, ...shipped } = base.services.api!.environment!;
    for (const [key, value] of Object.entries(shipped)) expect(env1[key], key).toBe(value);
  });

  // #13656 W5b. The trusted-proxy list is not written in the override: it is the
  // shipped one, derived from the address the shipped file pins for the proxy, so
  // it follows BREEZE_CADDY_IP (unless .env sets a list of its own, which the boot check then judges). The API processes
  // check it at boot (config/proxyTrustBootCheck.ts) and refuse to start when it
  // is wrong.
  it('every API process trusts exactly the proxy address the shipped file pins, and follows a change of it', () => {
    const pinned = (p: RenderedProject) => p.services.caddy!.networks!.breeze!.ipv4_address!;
    expect(pinned(project)).toBe(pinned(base));
    for (const name of apiProcesses(project)) {
      expect(project.services[name]!.environment, name).toMatchObject({
        TRUST_PROXY_HEADERS: base.services.api!.environment!.TRUST_PROXY_HEADERS,
        TRUSTED_PROXY_CIDRS: `${pinned(project)}/32`,
      });
    }
    // .env.example sets TRUSTED_PROXY_CIDRS itself (an operator's own list wins); unset, it follows the pin.
    const moved = render(['docker-compose.yml', OVERRIDE], { BREEZE_CADDY_IP: '172.31.0.77', TRUSTED_PROXY_CIDRS: '' });
    expect(pinned(moved)).toBe('172.31.0.77');
    for (const name of apiProcesses(moved)) expect(moved.services[name]!.environment!.TRUSTED_PROXY_CIDRS, name).toBe('172.31.0.77/32');
  });

  it('a one-process install gets the same list from the same pin and no slot to refuse on', () => {
    expect(base.services.api!.environment!.TRUSTED_PROXY_CIDRS).toBe(`${base.services.caddy!.networks!.breeze!.ipv4_address}/32`);
    expect(base.services.api!.environment).not.toHaveProperty('BREEZE_API_SLOTS');
  });

  it('each slot name resolves to its process; the proxy gets the same slots and AI slot', () => {
    const reachable = (name: string) => [name, ...(project.services[name]!.networks?.breeze?.aliases ?? [])];
    expect(reachable('api')).toContain('api-1');
    expect(reachable('api-2')).toContain('api-2');
    const caddy = project.services.caddy!;
    expect(caddy.environment!.BREEZE_API_SLOTS).toBe(project.services.api!.environment!.BREEZE_API_SLOTS);
    expect(caddy.environment!.BREEZE_AI_SLOT).toBe(project.services.api!.environment!.BREEZE_AI_SLOT);
    const slots = (project.services.api!.environment!.BREEZE_API_SLOTS ?? '').split(',');
    expect(slots.map((slot) => apiProcesses(project).find((name) => reachable(name).includes(slot)))).toEqual(['api', 'api-2']);
  });

  it('one value of BREEZE_API_SLOTS and BREEZE_AI_SLOT reaches the proxy and every API process', () => {
    const custom = render(['docker-compose.yml', OVERRIDE], { BREEZE_API_SLOTS: 'api-1,api-2,api-3', BREEZE_AI_SLOT: 'api-2' });
    for (const name of ['caddy', 'api', 'api-2']) {
      expect(custom.services[name]!.environment, name).toMatchObject({ BREEZE_API_SLOTS: 'api-1,api-2,api-3', BREEZE_AI_SLOT: 'api-2' });
    }
  });

  it('the proxy renders the shipped file with the slot routes and the pool at start', () => {
    const caddy = project.services.caddy!;
    expect(caddy.volumes!.filter((v) => v.target === '/etc/caddy/Caddyfile').map((v) => v.source))
      .toEqual([path.join(REPO_ROOT, 'docker/Caddyfile.prod')]);
    expect(caddy.volumes!.filter((v) => v.target === '/etc/caddy/render-caddy-api-slots.sh').map((v) => [v.source, v.read_only]))
      .toEqual([[path.join(REPO_ROOT, 'docker/render-caddy-api-slots.sh'), true]]);
    expect(caddy.entrypoint).toEqual(['sh', '-ec']);
    expect(caddy.command!.join('\n')).toContain('sh /etc/caddy/render-caddy-api-slots.sh /etc/caddy/Caddyfile > /tmp/Caddyfile');
    expect(caddy.command!.join('\n')).toContain('exec caddy run --config /tmp/Caddyfile --adapter caddyfile');
    // It does not wait for every API process: one that fails to start must not
    // keep the proxy down. The health check keeps it out of the pool instead.
    expect(Object.keys(caddy.depends_on!).sort()).toEqual(Object.keys(base.services.caddy!.depends_on!).sort());
  });

  it('internal callers keep `api:3001`: web and portal server rendering reach slot 1, not the proxy', () => {
    for (const name of ['web', 'portal']) {
      expect(project.services[name]!.environment!.INTERNAL_API_URL, name).toBe(base.services[name]!.environment!.INTERNAL_API_URL);
      expect(project.services[name]!.depends_on, name).toEqual(base.services[name]!.depends_on);
    }
  });

  // With FORCE_HTTPS a plain-HTTP call inside the network is served only for a
  // Host in INTERNAL_API_HOSTS. Prometheus calls each slot by its name (#15338).
  it('every API process answers a plain-HTTP call to any slot, and keeps the operator\'s own hosts', () => {
    const slots = ['api-1:3001', 'api-2:3001', 'api-3:3001', 'api-4:3001'];
    const hosts = (p: RenderedProject, name: string) => (p.services[name]!.environment!.INTERNAL_API_HOSTS ?? '').split(',');
    const custom = render(['docker-compose.yml', OVERRIDE], { INTERNAL_API_HOSTS: 'api:3001,breeze.internal:3001' });
    for (const name of ['api', 'api-2']) {
      expect(hosts(project, name), name).toEqual([base.services.api!.environment!.INTERNAL_API_HOSTS, ...slots]);
      expect(hosts(custom, name), name).toEqual(['api:3001', 'breeze.internal:3001', ...slots]);
    }
  });

  it('shares the upload, screenshot and transcript directories across every process (#14253)', () => {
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
      expect(service.depends_on?.['api-shared-init'], name).toMatchObject({ condition: 'service_completed_successfully' });
    }
    // The volume starts owned by root; a one-shot step hands it to the API image's user.
    const init = project.services['api-shared-init']!;
    expect(init.image).toBe(project.services.api!.image);
    expect(init.restart).toBe('no');
    expect(init.user).toBe('0:0');
    const script = (init.command ?? []).join('\n');
    expect(script).toMatch(/^mkdir -p \/shared\/uploads \/shared\/screenshots \/shared\/claude$/m);
    // Not recursive: bounded work at every start, whatever the volume holds.
    expect(script).toMatch(/^chown hono:nodejs \/shared \/shared\/uploads \/shared\/screenshots \/shared\/claude$/m);
    expect(init.volumes).toContainEqual(expect.objectContaining({ source: 'api_shared' }));
    expect(project.volumes).toHaveProperty('api_shared');
  });

  it('keeps every other property of the shipped `api` service on each API process', () => {
    for (const name of ['api', 'api-2']) {
      const service = project.services[name]!;
      for (const key of ['healthcheck', 'cap_drop', 'security_opt', 'tmpfs', 'secrets', 'restart'] as const) {
        expect(service[key], `${name}.${key}`).toEqual(base.services.api![key]);
      }
      expect(service.ports ?? [], name).toEqual([]);
      for (const volume of base.services.api!.volumes!) expect(service.volumes, name).toContainEqual(volume);
    }
  });

  // #14262 (W5c): SIGTERM lets a running operator drain finish (index.ts
  // SHUTDOWN_DRAIN_WAIT_MS, 300 s) before the shutdown phases. The grace covers
  // them also when each runs into its timeout (#14792), or the process is killed
  // before it has closed its database pool. Only the override waits that long.
  it('gives every API process a stop grace that covers a running drain and the shutdown after it', () => {
    const seconds = (value: string | undefined) => {
      const m = /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(value ?? '');
      return m ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : NaN;
    };
    const index = readFileSync(path.join(REPO_ROOT, 'apps/api/src/index.ts'), 'utf8');
    const drainWaitMs = Number(/const SHUTDOWN_DRAIN_WAIT_MS = ([\d_]+);/.exec(index)![1]!.replaceAll('_', ''));
    const requestsMs = Number(/envInt\('SHUTDOWN_DRAIN_MS', (\d+)\)/.exec(index)![1]);
    const phases = /await runShutdownPhases\(\[\n([\s\S]*?)\n  \]\);/.exec(index)![1]!;
    const defaults = [...phases.matchAll(/\bname: '/g)].length;
    const own = [...phases.matchAll(/\btimeoutMs: ([\d_]+)/g)].map((m) => Number(m[1]!.replaceAll('_', '')));
    expect({ defaults, own, workers: phases.includes('workersShutdownPhase(') }).toEqual({ defaults: 7, own: [5_000], workers: true });
    const worstCaseMs = drainWaitMs + SHUTDOWN_TAKERS_READ_TIMEOUT_MS + requestsMs + WORKERS_PHASE_TIMEOUT_MS
      + (defaults - own.length) * DEFAULT_PHASE_TIMEOUT_MS + own.reduce((sum, ms) => sum + ms, 0);
    expect(worstCaseMs).toBe(492_000);
    expect(seconds(base.services.api!.stop_grace_period)).toBe(90);
    for (const name of ['api', 'api-2']) {
      expect(seconds(project.services[name]!.stop_grace_period) * 1000, name).toBeGreaterThan(worstCaseMs);
    }
    expect(seconds(project.services.worker!.stop_grace_period)).toBe(90);
  });

  it('passes the drain token to every API process and to nothing else (#14262)', () => {
    const withToken = render(['docker-compose.yml', OVERRIDE], { BREEZE_API_DRAIN_TOKEN: 'x'.repeat(48) });
    for (const name of ['api', 'api-2']) expect(withToken.services[name]!.environment!.BREEZE_API_DRAIN_TOKEN, name).toBe('x'.repeat(48));
    for (const [name, service] of Object.entries(withToken.services)) {
      if (!['api', 'api-2'].includes(name)) expect(service.environment ?? {}, name).not.toHaveProperty('BREEZE_API_DRAIN_TOKEN');
    }
    expect(project.services.api!.environment!.BREEZE_API_DRAIN_TOKEN).toBe('');
  });

  it('changes no shipped service but api, the proxy and the database (the worker is opt-in in the base)', () => {
    const changed = Object.keys(base.services).filter((name) =>
      JSON.stringify(project.services[name]) !== JSON.stringify(base.services[name]));
    expect(changed.sort()).toEqual(['api', 'caddy', 'postgres']);
    // The worker exists only under its profile in the base.
    expect(Object.keys(base.services)).not.toContain('worker');
  });

  it('sizes the pools by the budget rule, and the budget script passes it in --enforce', async () => {
    expect(maxConnections(project)).toBe(200);
    const result = await budget(project);
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain('PASS');
  });

  it('runs api-3 and api-4 only under their profiles', () => {
    expect(Object.keys(project.services)).not.toContain('api-3');
    expect(Object.keys(project.services)).not.toContain('api-4');
  });

  it('a third and a fourth process, enabled as the header shows, get distinct slots and still pass the budget', async () => {
    const four = render(['docker-compose.yml', OVERRIDE], { BREEZE_API_SLOTS: 'api-1,api-2,api-3,api-4' }, ['api-3', 'api-4']);
    expect(apiProcesses(four)).toEqual(['api', 'api-2', 'api-3', 'api-4']);
    const slots = apiProcesses(four).map((name) => four.services[name]!.environment!.BREEZE_INSTANCE_SLOT);
    expect(slots).toEqual(['api-1', 'api-2', 'api-3', 'api-4']);
    const containers = apiProcesses(four).map((name) => four.services[name]!.container_name);
    expect(new Set(containers).size).toBe(4);
    for (const name of [...apiProcesses(four), 'caddy']) {
      expect(four.services[name]!.environment, name).toMatchObject({ BREEZE_API_SLOTS: 'api-1,api-2,api-3,api-4', BREEZE_AI_SLOT: '' });
    }
    for (const name of apiProcesses(four)) {
      expect(four.services[name]!.volumes, name).toContainEqual(expect.objectContaining({ source: 'api_shared' }));
    }
    expect((await budget(four)).code).toBe(0);
  });

  it('a fifth process fails the budget until max_connections is raised', async () => {
    const files = ['docker-compose.yml', OVERRIDE, fifthProcessFile()];
    const profiles = ['api-3', 'api-4'];
    const five = await budget(render(files, {}, profiles));
    expect(five.code, five.out).toBe(1);
    expect(five.out).toMatch(/connection budget exceeded/);
    expect((await budget(render(files, { POSTGRES_MAX_CONNECTIONS: '250' }, profiles))).code).toBe(0);
  });
});

// #15338: the shipped scrape job knows `api` only, which is slot 1.
describe('deploy/docker-compose.multi-api.monitoring.yml', () => {
  const MONITORING = 'docker-compose.monitoring.yml';
  const SCRAPE_OVERRIDE = 'deploy/docker-compose.multi-api.monitoring.yml';
  const monitoringEnv = { GRAFANA_ADMIN_PASSWORD: 'x', METRICS_SCRAPE_TOKEN: 'x' };
  interface ScrapeJob {
    job_name: string;
    static_configs?: Array<{ targets: string[] }>;
    file_sd_configs?: Array<{ files: string[] }>;
    relabel_configs?: Array<{ source_labels?: string[]; regex?: string; action?: string; target_label?: string; replacement?: string }>;
  }
  const apiJob = () => (load(readFileSync(path.join(REPO_ROOT, 'monitoring/prometheus.yml'), 'utf8')) as { scrape_configs: ScrapeJob[] })
    .scrape_configs.find((j) => j.job_name === 'breeze-api')!;

  /** The `instance` and address of each target the job ends with, given the content of the target file (null: no file). */
  function scraped(targetFile: string | null): Array<[string, string]> {
    const job = apiJob();
    const discovered = targetFile === null ? [] : (load(targetFile) as Array<{ targets: string[] }>).flatMap((g) => g.targets);
    const targets = [...job.static_configs!.flatMap((c) => c.targets), ...discovered];
    return targets.flatMap((address): Array<[string, string]> => {
      const labels: Record<string, string> = { __address__: address };
      for (const rule of job.relabel_configs ?? []) {
        const value = (rule.source_labels ?? []).map((l) => labels[l] ?? '').join(';');
        const match = new RegExp(`^(?:${rule.regex ?? '(.*)'})$`).exec(value);
        if (rule.action === 'drop') { if (match) return []; continue; }
        if (match) labels[rule.target_label!] = (rule.replacement ?? '$1').replace(/\$\{?(\d)\}?/g, (_m, i: string) => match[Number(i)] ?? '');
      }
      return [[labels.instance!, labels.__address__!]];
    });
  }
  function targetFile(extraEnv: Record<string, string> = {}): { content: string; target: string } {
    const project = render(['docker-compose.yml', OVERRIDE, MONITORING, SCRAPE_OVERRIDE], { ...monitoringEnv, ...extraEnv }) as RenderedProject & {
      configs: Record<string, { content: string }>;
      services: { prometheus: { configs: Array<{ source: string; target: string }> } };
    };
    const [mount] = project.services.prometheus.configs;
    return { content: project.configs[mount!.source]!.content, target: mount!.target };
  }

  it('without it, the shipped job scrapes `api` as before: the target file is absent', () => {
    const plain = render(['docker-compose.yml', MONITORING], monitoringEnv) as unknown as { services: { prometheus: { configs?: unknown } } };
    expect(plain.services.prometheus.configs).toBeUndefined();
    expect(scraped(null)).toEqual([['api', 'api:3001']]);
  });

  it('with it, every slot is scraped once, slot 1 under the name it always had', () => {
    const { content, target } = targetFile();
    expect(apiJob().file_sd_configs!.flatMap((c) => c.files)).toEqual([target]);
    // A directory of the Prometheus image: without this file, one that does not
    // exist is an error line in the log at every refresh.
    expect(path.posix.dirname(target)).toBe('/etc/prometheus');
    expect(scraped(content)).toEqual([['api', 'api:3001'], ['api-2', 'api-2:3001']]);
    expect(scraped(targetFile({ BREEZE_API_SLOTS: 'api-1, api-2, api-3' }).content).map(([instance]) => instance)).toEqual(['api', 'api-2', 'api-3']);
  });
});

export function parsePublishedPort(output: string): number {
  const line = output.split('\n').map((l) => l.trim()).find(Boolean);
  const m = line?.match(/:(\d+)$/);
  if (!m) throw new Error(`Could not find a published port in compose output: ${JSON.stringify(output)} (no published port)`);
  return Number(m[1]);
}

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SEED_SQL = path.join(ROOT, 'e2e-tests', 'seed-fixtures.sql');

export function composeArgs(project: string): string[] {
  if (!existsSync(path.join(ROOT, '.env'))) {
    throw new Error('Missing root .env (needed for digest-pinned image refs). Copy .env.example and fill it first.');
  }
  return [
    'compose', '-p', project,
    '--env-file', '.env', '--env-file', '.env.stack',
    '-f', 'docker-compose.yml',
    '-f', 'docker-compose.override.yml.dev',
    '-f', 'docker-compose.override.yml.worktree',
  ];
}

function docker(args: string[], opts: { input?: string } = {}): string {
  return execFileSync('docker', args, {
    cwd: ROOT,
    input: opts.input,
    encoding: 'utf8',
    stdio: opts.input ? ['pipe', 'pipe', 'inherit'] : ['inherit', 'pipe', 'inherit'],
  });
}

/**
 * #6443 — keys wt-stack pins in `.env.stack`. Compose lets an exported shell
 * variable beat every --env-file, and a shell value can never match this
 * stack's random caddy port, so container-creating calls drop them.
 */
export const STACK_PINNED_ENV_KEYS = ['WEBAUTHN_ORIGIN', 'WEBAUTHN_RP_ID'] as const;

export function stackProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of STACK_PINNED_ENV_KEYS) delete out[k];
  return out;
}

export function composeUp(project: string, opts: { rebuild: boolean }): void {
  const args = [...composeArgs(project), 'up', '-d'];
  if (opts.rebuild) args.push('--build');
  execFileSync('docker', args, { cwd: ROOT, stdio: 'inherit', env: stackProcessEnv() });
}

/** Recreate one service so it re-reads the env files (a restart does not). */
export function recreateService(project: string, service: string): void {
  execFileSync('docker', [...composeArgs(project), 'up', '-d', '--no-deps', service], { cwd: ROOT, stdio: 'inherit', env: stackProcessEnv() });
}

export function containerName(project: string, service: string): string {
  const cid = docker([...composeArgs(project), 'ps', '-q', service]).trim();
  if (!cid) throw new Error(`Service ${service} has no container in project ${project}.`);
  return docker(['inspect', '-f', '{{ .Name }}', cid]).trim().replace(/^\//, '');
}

export function publishedPort(project: string, service: string, containerPort: number): number {
  const out = docker([...composeArgs(project), 'port', service, String(containerPort)]);
  return parsePublishedPort(out);
}

export function waitHealthy(project: string, services: string[], timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (const svc of services) {
    const cid = docker([...composeArgs(project), 'ps', '-q', svc]).trim();
    if (!cid) throw new Error(`Service ${svc} has no container — did it fail to start? Check \`docker compose -p ${project} logs ${svc}\`.`);
    for (;;) {
      const status = docker(['inspect', '-f', '{{ if .State.Health }}{{ .State.Health.Status }}{{ else }}{{ .State.Status }}{{ end }}', cid]).trim();
      if (status === 'healthy' || status === 'running') break;
      if (status === 'unhealthy' || status === 'exited') {
        throw new Error(`Service ${svc} is ${status}. Logs: \`docker compose -p ${project} logs ${svc}\`.`);
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${svc} to become healthy (last status: ${status}).`);
      execFileSync('sleep', ['2']);
    }
  }
}

export function seedDatabase(project: string, sqlPath = SEED_SQL): void {
  if (!existsSync(sqlPath)) throw new Error(`Seed file not found: ${sqlPath}`);
  execFileSync('docker', [...composeArgs(project), 'exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'breeze', '-d', 'breeze'],
    { cwd: ROOT, input: readFileSync(sqlPath, 'utf8'), stdio: ['pipe', 'inherit', 'inherit'] });
}

/** #13687 — `up --org-users`: the Org Admin and Org Viewer of orgUsers.ts. */
export function seedOrgUsers(project: string): void {
  seedDatabase(project, path.join(ROOT, 'scripts', 'dev', 'wt-stack', 'seed-org-users.sql'));
}

function composeLsNames(): string[] {
  const out = execFileSync('docker', ['compose', 'ls', '-a', '--format', 'json'], { encoding: 'utf8' });
  return (JSON.parse(out) as Array<{ Name: string }>).map((p) => p.Name);
}

/** Breeze compose projects Docker knows about, including stopped ones. */
export function listBreezeProjects(): string[] {
  return composeLsNames().filter((n) => n === 'breeze' || n.startsWith('breeze-wt-'));
}

/**
 * #9864 — true when the project still has containers or volumes. `compose ls`
 * drops a project once its containers are gone, so a stack taken down with
 * `--keep-volumes` is found through its volume labels.
 */
export function composeProjectExists(project: string): boolean {
  if (composeLsNames().includes(project)) return true;
  const vols = execFileSync('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`], { encoding: 'utf8' });
  return vols.trim().length > 0;
}

/**
 * #9864 — parse `docker ps --format '{{.Label "com.docker.compose.project"}}|{{.Ports}}'`
 * and return the project label ('' when unlabelled) of each container whose
 * HOST side publishes `port` (`0.0.0.0:8443->80/tcp`, `[::]:8443->80/tcp`).
 * Parsed here rather than via `docker ps --filter publish=`, whose match on the
 * host vs container side of a binding is not something to rely on.
 */
export function parsePortOwners(output: string, port: number): string[] {
  const hostSide = new RegExp(`:${port}(?:-\\d+)?->`);
  const owners: string[] = [];
  for (const line of output.split('\n')) {
    const sep = line.indexOf('|');
    if (sep < 0) continue;
    const ports = line.slice(sep + 1).split(',').map((p) => p.trim());
    if (ports.some((p) => hostSide.test(p))) owners.push(line.slice(0, sep).trim());
  }
  return owners;
}

/** #9864 — compose project label of each running container publishing host `port`. */
export function portOwners(port: number): string[] {
  const out = execFileSync('docker', ['ps', '--format', '{{.Label "com.docker.compose.project"}}|{{.Ports}}'], { encoding: 'utf8' });
  return parsePortOwners(out, port);
}

export function composeDown(project: string, removeVolumes: boolean): void {
  const args = [...composeArgs(project), 'down'];
  if (removeVolumes) args.push('-v');
  execFileSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
}

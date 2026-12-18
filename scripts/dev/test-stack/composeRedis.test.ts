// Contract for the integration-test Redis (docker-compose.test.yml redis-test).
//
// The test Redis requires a password, like every deployed one: a process that
// carries the hosted signal refuses a Redis URL without one whatever NODE_ENV
// says, and many integration suites run with that signal. The password is a
// fixed, public, test-only value. Every place that starts the store or builds
// its address must agree on it, or the suites fail with NOAUTH or with the
// API's own password refusal.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TEST_REDIS_PASSWORD = 'breeze_test';
const DOCKER_SPAWN_TIMEOUT_MS = 60_000;

beforeAll(() => {
  execFileSync('docker', ['compose', 'version'], { cwd: REPOSITORY_ROOT, encoding: 'utf8' });
}, DOCKER_SPAWN_TIMEOUT_MS);

type RenderedService = {
  command?: string[];
  environment?: Record<string, string>;
  healthcheck?: { test?: string[] };
};

function renderRedisTest(): RenderedService {
  const rendered = execFileSync('docker', [
    'compose', '--project-directory', REPOSITORY_ROOT,
    '-f', path.join(REPOSITORY_ROOT, 'docker-compose.test.yml'),
    'config', '--format', 'json',
  ], { cwd: REPOSITORY_ROOT, encoding: 'utf8' });
  return (JSON.parse(rendered) as { services: Record<string, RenderedService> }).services['redis-test']!;
}

const read = (rel: string) => readFileSync(path.join(REPOSITORY_ROOT, rel), 'utf8');

describe('docker-compose.test.yml redis-test service', () => {
  it('starts Redis with the test password', () => {
    const svc = renderRedisTest();
    const command = svc.command ?? [];
    expect(command).toContain('--requirepass');
    expect(command[command.indexOf('--requirepass') + 1]).toBe(TEST_REDIS_PASSWORD);
  }, DOCKER_SPAWN_TIMEOUT_MS);

  it('lets valkey-cli in the container authenticate, so the healthcheck and readiness pings pass', () => {
    const svc = renderRedisTest();
    expect(svc.environment?.REDISCLI_AUTH).toBe(TEST_REDIS_PASSWORD);
    expect(svc.healthcheck?.test).toEqual(expect.arrayContaining(['valkey-cli', 'ping']));
  }, DOCKER_SPAWN_TIMEOUT_MS);
});

describe('every address of the integration-test Redis carries the test password', () => {
  const authenticated = `redis://:${TEST_REDIS_PASSWORD}@localhost:6380`;

  it.each([
    '.github/workflows/ci.yml',
    '.github/workflows/postgres-compat.yml',
    'apps/api/src/__tests__/integration/loadEnv.ts',
    'apps/api/src/__tests__/integration/setup.ts',
    'apps/api/src/__tests__/integration/clusterCache.integration.test.ts',
    'apps/api/src/__tests__/fixtures/remoteWsLeaseServer.ts',
  ])('%s', (rel) => {
    const text = read(rel);
    const addresses = text.match(/redis:\/\/[^\s'"`]*:6380/g) ?? [];
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(address).toBe(authenticated);
  });
});

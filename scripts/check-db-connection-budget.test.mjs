// node --test scripts/check-db-connection-budget.test.mjs
//
// The connection budget rule (#13656 W5p) and the effective-reserve check. The
// pure cases need nothing; the compose cases render real files with
// `docker compose config` and need Docker. In CI (CI=true) a missing Docker
// fails them instead of skipping, so they cannot silently never run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  POSTGRES_DEFAULT_MAX_CONNECTIONS,
  effectiveInteractiveReserve,
  evaluateBudget,
  main,
  parseMaxConnections,
  processesFromComposeConfig,
  renderComposeConfig,
} from './check-db-connection-budget.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function hasDocker() {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const DOCKER = hasDocker();
const dockerSkip = DOCKER ? false : (process.env.CI ? false : 'docker compose is not available');

// A sanitized environment: a developer's exported DB_POOL_MAX or
// POSTGRES_MAX_CONNECTIONS must not change what the compose cases render.
function cleanEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (process.env.DOCKER_HOST) env.DOCKER_HOST = process.env.DOCKER_HOST;
  if (process.env.DOCKER_CONFIG) env.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
  return { ...env, ...extra };
}

const DEFAULT_ARGS = ['--env-file', '.env.example', '-f', 'docker-compose.yml'];
const SHIPPED_MULTI_API_ARGS = [
  '--env-file', '.env.example',
  '-f', 'docker-compose.yml', '-f', 'deploy/docker-compose.multi-api.yml',
];
const MULTI_API_ARGS = [
  '--env-file', 'docker/multi-api.test.env',
  '-f', 'docker-compose.yml', '-f', 'deploy/docker-compose.multi-api.yml', '-f', 'docker/docker-compose.multi-api.test.yml',
];

function api(pool, replicas = 1, extra = {}) {
  return { service: 'api', role: 'api', pool, replicas, auditAdmin: false, reserveRaw: '', ...extra };
}
function worker(pool, replicas = 1) {
  return { service: 'worker', role: 'worker', pool, replicas, auditAdmin: false, reserveRaw: '' };
}

// The plan's worked-example table ("Pool lanes with N processes, and the
// connection budget"): P_api = 15, P_worker = 30, s = 4 unless stated.
const WORKED_EXAMPLES = [
  { name: 'one all container (default)', processes: [{ ...api(30), role: 'all' }], sum: 34, noOverlap: 43 },
  { name: "today's split: api 30 + worker 30", processes: [api(30), worker(30)], sum: 68, noOverlap: 85 },
  { name: '2 x api + 1 worker', processes: [api(15, 2), worker(30)], sum: 72, apiOverlap: 114, workerOverlap: 133 },
  { name: '3 x api + 1 worker', processes: [api(15, 3), worker(30)], sum: 91, apiOverlap: 138, workerOverlap: 157 },
  { name: '4 x api + 2 worker', processes: [api(15, 4), worker(30, 2)], sum: 144, apiOverlap: 204, workerOverlap: 223 },
  { name: '16 x api (P 12) + 3 worker', processes: [api(12, 16), worker(30, 3)], sum: 358, apiOverlap: 468, workerOverlap: 490 },
];

for (const row of WORKED_EXAMPLES) {
  test(`worked example: ${row.name}`, () => {
    const result = evaluateBudget(row.processes, { maxConnections: 10_000, sideConnections: 4 });
    assert.equal(result.sum, row.sum, 'sum of (P + s)');
    if (row.noOverlap !== undefined) {
      assert.equal(result.needed.none, row.noOverlap, 'needed, no overlap');
      // One API process: compose stops it before it starts the replacement.
      assert.equal(result.overlapMode, 'none');
    }
    if (row.apiOverlap !== undefined) {
      assert.equal(result.needed.api, row.apiOverlap, 'needed, API overlap');
      assert.equal(result.needed.worker, row.workerOverlap, 'needed, worker overlap');
      // Several API processes: the larger of the two overlaps applies.
      assert.equal(result.overlapMode, 'max');
      assert.equal(result.required, Math.max(row.apiOverlap, row.workerOverlap));
    }
  });
}

test('an override with 2 api at 30 and max_connections 100 fails', () => {
  const result = evaluateBudget([api(30, 2), worker(30)], { maxConnections: 100, sideConnections: 4 });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => /budget/i.test(f)), result.failures.join('\n'));
});

test('the overlap counts: 2 api at 15 alone fits 100 without it, not with it', () => {
  // Σ = 2 × 19 + 34 = 72: needed 90 without overlap (fits 100), 133 with the
  // worker overlap (+34). Dropping the overlap would pass this topology.
  const result = evaluateBudget([api(15, 2), worker(30)], { maxConnections: 100, sideConnections: 4 });
  assert.equal(result.needed.none, 90);
  assert.equal(result.ok, false, 'the worker overlap (+34) must push 2 x api + worker past 100');
});

test('s is a parameter, and the audit-admin pool adds 2', () => {
  const four = evaluateBudget([api(15, 2), worker(30)], { maxConnections: 10_000, sideConnections: 4 });
  const six = evaluateBudget([api(15, 2), worker(30)], { maxConnections: 10_000, sideConnections: 6 });
  assert.equal(four.sum, 72);
  assert.equal(six.sum, 78);
  const audit = evaluateBudget([api(15, 2, { auditAdmin: true }), worker(30)], { maxConnections: 10_000, sideConnections: 4 });
  assert.equal(audit.sum, 76);
});

test('an explicit overlap mode overrides auto', () => {
  const none = evaluateBudget([api(15, 2), worker(30)], { maxConnections: 10_000, sideConnections: 4, overlap: 'none' });
  assert.equal(none.required, 90);
  const apiOnly = evaluateBudget([api(15, 2), worker(30)], { maxConnections: 10_000, sideConnections: 4, overlap: 'api' });
  assert.equal(apiOnly.required, 114);
  const forced = evaluateBudget([{ ...api(30), role: 'all' }], { maxConnections: 10_000, sideConnections: 4, overlap: 'max' });
  assert.equal(forced.required, 85);
});

test('an api service with DB_POOL_MAX 9 fails', () => {
  const result = evaluateBudget([api(9)], { maxConnections: 10_000, sideConnections: 4 });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => /DB_POOL_MAX=9/.test(f) && /below 10/.test(f)), result.failures.join('\n'));
});

test('an all-role service is console-serving too: DB_POOL_MAX 9 fails', () => {
  const result = evaluateBudget([{ ...api(9), role: 'all' }], { maxConnections: 10_000, sideConnections: 4 });
  assert.equal(result.ok, false);
});

test('a worker with DB_POOL_MAX 9 passes the reserve check: it serves no console traffic', () => {
  const result = evaluateBudget([api(15), worker(9)], { maxConnections: 10_000, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
});

test('an explicit DB_POOL_INTERACTIVE_RESERVE giving R < 2 fails', () => {
  for (const reserveRaw of ['1', '0']) {
    const result = evaluateBudget([api(15, 1, { reserveRaw })], { maxConnections: 10_000, sideConnections: 4 });
    assert.equal(result.ok, false, `R=${reserveRaw}`);
    assert.ok(result.failures.some((f) => /DB_POOL_INTERACTIVE_RESERVE/.test(f)), result.failures.join('\n'));
  }
});

test('an explicit reserve the runtime rejects falls back to the default, as at runtime', () => {
  // P 15: max R = 15 - 1 - 1 = 13. 14 is rejected → default 3 → passes.
  const result = evaluateBudget([api(15, 1, { reserveRaw: '14' })], { maxConnections: 10_000, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
  assert.ok(result.warnings.some((w) => /DB_POOL_INTERACTIVE_RESERVE/.test(w)), result.warnings.join('\n'));
});

test('an explicit reserve of 2 or more on P >= 10 passes', () => {
  const result = evaluateBudget([api(10, 1, { reserveRaw: '2' })], { maxConnections: 10_000, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
});

test('effectiveInteractiveReserve mirrors the runtime lane rule', () => {
  // Lane table from the plan.
  for (const [pool, reserve, cap] of [[30, 6, 3], [20, 4, 2], [15, 3, 1], [12, 2, 1], [9, 1, 1], [4, 0, null]]) {
    const r = effectiveInteractiveReserve(pool, '', 'api');
    assert.equal(r.reserve, reserve, `P=${pool}`);
    assert.equal(r.preAuthCap, cap, `P=${pool} cap`);
  }
  assert.equal(effectiveInteractiveReserve(30, '', 'worker').reserve, 0);
  assert.equal(effectiveInteractiveReserve(30, '0', 'api').preAuthCap, null, 'R = 0 removes the pre-auth cap');
  assert.equal(effectiveInteractiveReserve(30, 'abc', 'api').reserve, 6);
});

test('parseMaxConnections reads -c max_connections in each form, else the Postgres default', () => {
  assert.equal(POSTGRES_DEFAULT_MAX_CONNECTIONS, 100);
  assert.equal(parseMaxConnections(['postgres']), 100);
  assert.equal(parseMaxConnections(undefined), 100);
  assert.equal(parseMaxConnections(['postgres', '-c', 'max_connections=200']), 200);
  assert.equal(parseMaxConnections(['postgres', '-c', 'shared_buffers=1GB', '-c', 'max_connections=250']), 250);
  assert.equal(parseMaxConnections('postgres -c max_connections=300'), 300);
  assert.equal(parseMaxConnections(['postgres', '-cmax_connections=120']), 120);
  assert.equal(parseMaxConnections(['postgres', '--max_connections=150']), 150);
  assert.equal(parseMaxConnections(['postgres', '-N', '175']), 175);
});

test('processesFromComposeConfig reads role, pool, replicas, the audit pool and the reserve', () => {
  const config = {
    services: {
      api: { environment: { BREEZE_ROLE: 'api', DB_POOL_MAX: '15', DB_POOL_INTERACTIVE_RESERVE: '', AUDIT_ADMIN_DATABASE_URL: '' } },
      'api-2': { environment: { BREEZE_ROLE: 'api', DB_POOL_MAX: '15', AUDIT_ADMIN_DATABASE_URL: 'postgres://x' }, deploy: { replicas: 2 } },
      worker: { environment: { BREEZE_ROLE: 'worker', DB_POOL_MAX: '' }, scale: 3 },
      web: { environment: { NODE_ENV: 'production' } },
      postgres: { command: ['postgres', '-c', 'max_connections=200'] },
    },
  };
  const { processes, maxConnections } = processesFromComposeConfig(config);
  assert.equal(maxConnections, 200);
  assert.deepEqual(processes.map((p) => [p.service, p.role, p.pool, p.replicas, p.auditAdmin]), [
    ['api', 'api', 15, 1, false],
    ['api-2', 'api', 15, 2, true],
    ['worker', 'worker', 30, 3, false],
  ]);
});

test('a project without a postgres service needs --max-connections: warn, and enforce fails', () => {
  const config = { services: { api: { environment: { BREEZE_ROLE: 'all', DB_POOL_MAX: '' } } } };
  const { maxConnections } = processesFromComposeConfig(config);
  assert.equal(maxConnections, null);
  const result = evaluateBudget(processesFromComposeConfig(config).processes, { maxConnections: null, sideConnections: 4 });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => /max_connections/.test(f)));
});

test('main: warn mode exits 0 on a failing budget, --enforce exits 1', async () => {
  const config = JSON.stringify({
    services: {
      api: { environment: { BREEZE_ROLE: 'api', DB_POOL_MAX: '30' }, deploy: { replicas: 2 } },
      postgres: { command: ['postgres'] },
    },
  });
  const out = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => out.push(s), readConfig: async () => config };
  assert.equal(await main(['--config-json', '-'], io), 0);
  assert.match(out.join('\n'), /WARN/);
  assert.equal(await main(['--config-json', '-', '--enforce'], io), 1);
});

test('an unknown BREEZE_ROLE counts as all, as the API treats it (console-serving)', () => {
  const config = { services: { api: { environment: { BREEZE_ROLE: 'apii', DB_POOL_MAX: '9' } } } };
  const { processes } = processesFromComposeConfig(config);
  assert.equal(processes[0].role, 'all');
  assert.equal(evaluateBudget(processes, { maxConnections: 1000, sideConnections: 4 }).ok, false);
});

test('a project with no API process fails instead of passing an empty sum', () => {
  for (const processes of [[], [api(30, 0)]]) {
    const result = evaluateBudget(processes, { maxConnections: 100, sideConnections: 4 });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => /no API or worker process/.test(f)), result.failures.join('\n'));
  }
});

test('an unreadable replica count fails', () => {
  const config = { services: { api: { environment: { BREEZE_ROLE: 'api', DB_POOL_MAX: '15' }, deploy: { replicas: 'abc' } } } };
  const { processes } = processesFromComposeConfig(config);
  const result = evaluateBudget(processes, { maxConnections: 1000, sideConnections: 4 });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => /replicas/.test(f)), result.failures.join('\n'));
});

function ioFor(config) {
  const out = [];
  return { out, io: { stdout: (s) => out.push(s), stderr: (s) => out.push(s), readConfig: async () => config } };
}

test('main: --max-connections overrides the detected value', async () => {
  const config = JSON.stringify({
    services: { api: { environment: { BREEZE_ROLE: 'all', DB_POOL_MAX: '' } }, postgres: { command: ['postgres'] } },
  });
  // 43 needed: 100 (detected) passes, an explicit 40 fails.
  assert.equal(await main(['--config-json', '-', '--enforce'], ioFor(config).io), 0);
  const { out, io } = ioFor(config);
  assert.equal(await main(['--config-json', '-', '--enforce', '--max-connections', '40'], io), 1);
  assert.match(out.join('\n'), /max_connections >= 43, but it is 40/);
});

test('main: an external database without --max-connections fails under --enforce', async () => {
  const config = JSON.stringify({ services: { api: { environment: { BREEZE_ROLE: 'all' } } } });
  assert.equal(await main(['--config-json', '-', '--enforce'], ioFor(config).io), 1);
  assert.equal(await main(['--config-json', '-', '--enforce', '--max-connections', '100'], ioFor(config).io), 0);
});

test('main: a bad flag or an unreadable config exits 2, even without --enforce', async () => {
  assert.equal(await main(['--overlap', 'sideways'], ioFor('{}').io), 2);
  assert.equal(await main(['--max-connections', 'many'], ioFor('{}').io), 2);
  assert.equal(await main(['--config-json', '-'], ioFor('not json').io), 2);
});

test('main: --json prints the evaluation', async () => {
  const config = JSON.stringify({ services: { api: { environment: { BREEZE_ROLE: 'all' } }, postgres: {} } });
  const { out, io } = ioFor(config);
  assert.equal(await main(['--config-json', '-', '--json'], io), 0);
  assert.equal(JSON.parse(out[0]).required, 43);
});

test('main renders a real compose project', { skip: dockerSkip }, async () => {
  const out = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => out.push(s), render: (args) => renderComposeConfig(args, { cwd: ROOT, env: cleanEnv() }) };
  assert.equal(await main([...MULTI_API_ARGS, '--enforce'], io), 0);
  assert.match(out.join('\n'), /required 133/);
  assert.match(out.join('\n'), /PASS/);
});

test('the default compose passes', { skip: dockerSkip }, () => {
  const config = renderComposeConfig(DEFAULT_ARGS, { cwd: ROOT, env: cleanEnv() });
  const { processes, maxConnections } = processesFromComposeConfig(config);
  assert.deepEqual(processes.map((p) => [p.service, p.role, p.pool, p.replicas]), [['api', 'all', 30, 1]]);
  assert.equal(maxConnections, 100);
  const result = evaluateBudget(processes, { maxConnections, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
  assert.equal(result.required, 43);
});

test('the default compose with the worker-split profile passes', { skip: dockerSkip }, () => {
  const config = renderComposeConfig([...DEFAULT_ARGS, '--profile', 'worker-split'], { cwd: ROOT, env: cleanEnv() });
  const { processes, maxConnections } = processesFromComposeConfig(config);
  const result = evaluateBudget(processes, { maxConnections, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
  assert.equal(result.required, 85);
});

test('one-process parity: the default postgres command keeps max_connections at 100', { skip: dockerSkip }, () => {
  // Before W5p the command was ['postgres'], which runs with the Postgres
  // default of 100. The default project must render exactly that value.
  for (const extra of [{}, { POSTGRES_MAX_CONNECTIONS: '' }]) {
    const config = renderComposeConfig(DEFAULT_ARGS, { cwd: ROOT, env: cleanEnv(extra) });
    assert.deepEqual(config.services.postgres.command, ['postgres', '-c', 'max_connections=100']);
    assert.equal(parseMaxConnections(config.services.postgres.command), parseMaxConnections(['postgres']));
  }
  const raised = renderComposeConfig(DEFAULT_ARGS, { cwd: ROOT, env: cleanEnv({ POSTGRES_MAX_CONNECTIONS: '250' }) });
  assert.deepEqual(raised.services.postgres.command, ['postgres', '-c', 'max_connections=250']);
});

test('the multi-API test overlay passes with the budget enforced', { skip: dockerSkip }, () => {
  const config = renderComposeConfig(MULTI_API_ARGS, { cwd: ROOT, env: cleanEnv() });
  const { processes, maxConnections } = processesFromComposeConfig(config);
  assert.equal(maxConnections, 200);
  assert.deepEqual(
    processes.map((p) => [p.service, p.role, p.pool]).sort(),
    [['api', 'api', 15], ['api-2', 'api', 15], ['worker', 'worker', 30]],
  );
  const result = evaluateBudget(processes, { maxConnections, sideConnections: 4 });
  assert.deepEqual(result.failures, []);
  assert.equal(result.overlapMode, 'max');
  assert.equal(result.required, 133);
});

// #14260 (W5a): the shipped override, as its header tells an operator to check it.
test('the shipped multi-API override passes with the budget enforced, up to four API processes', { skip: dockerSkip }, async () => {
  for (const [profiles, apis, required] of [[[], 2, 133], [['api-3'], 3, 157], [['api-3', 'api-4'], 4, 180]]) {
    const args = [...SHIPPED_MULTI_API_ARGS, ...profiles.flatMap((p) => ['--profile', p])];
    const config = renderComposeConfig(args, { cwd: ROOT, env: cleanEnv() });
    const { processes, maxConnections } = processesFromComposeConfig(config);
    assert.equal(maxConnections, 200);
    assert.equal(processes.filter((p) => p.role === 'api' && p.pool === 15).length, apis);
    assert.deepEqual(processes.filter((p) => p.role !== 'api').map((p) => [p.service, p.role, p.pool]), [['worker', 'worker', 30]]);
    const out = [];
    const io = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), render: (a) => renderComposeConfig(a, { cwd: ROOT, env: cleanEnv() }) };
    assert.equal(await main([...args, '--enforce'], io), 0, out.join('\n'));
    assert.match(out.join('\n'), new RegExp(`required ${required}`));
  }
});

test('the shipped multi-API override fails the enforced budget when the database keeps 100 connections', { skip: dockerSkip }, async () => {
  const out = [];
  const env = cleanEnv({ POSTGRES_MAX_CONNECTIONS: '100' });
  const io = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), render: (a) => renderComposeConfig(a, { cwd: ROOT, env }) };
  assert.equal(await main([...SHIPPED_MULTI_API_ARGS, '--enforce'], io), 1);
  assert.match(out.join('\n'), /FAIL: connection budget exceeded/);
});

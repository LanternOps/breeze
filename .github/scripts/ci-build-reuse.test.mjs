import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { dependencies, pullImage } from '../../scripts/smoke-pull.mjs';

const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
const loader = readFileSync(new URL('../actions/load-smoke-images/action.yml', import.meta.url), 'utf8');
const guided = readFileSync(new URL('../../scripts/smoke-guided-setup.sh', import.meta.url), 'utf8');
const job = (name) => {
  const body = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:|$(?![\\s\\S]))`, 'm'))?.[1];
  assert.ok(body, `Missing job ${name}`);
  return body;
};
const shellBlock = (text, indentation) => {
  const lines = text.split('run: |\n')[1]?.split('\n');
  assert.ok(lines, 'Missing run script');
  return lines.filter((line) => line.startsWith(' '.repeat(indentation)))
    .map((line) => line.slice(indentation)).join('\n');
};

test('unit tests avoid app compilation while dedicated builds remain required', () => {
  for (const [app, command] of [
    ['api', 'pnpm --filter=@breeze/api test:run'],
    ['web', 'pnpm --filter=@breeze/web test --run'],
    ['portal', 'pnpm --filter=@breeze/portal test'],
  ]) {
    // test-api/test-web run under the whole-shard retry wrapper (W1, #10744).
    const run = new RegExp(`run: (?:node \\.github/scripts/retry-shard\\.mjs [^\\n]*? -- )?${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u');
    assert.match(job(`test-${app}`), run);
    assert.doesNotMatch(job(`test-${app}`), /run: pnpm test --filter=/u);
    assert.ok(job(`build-${app}`).includes(`pnpm build --filter=@breeze/${app}`));
    assert.ok(job('ci-success').includes(`[[ "\${BUILD_${app.toUpperCase()}_RESULT}" != "success" ]]`));
  }
});

test('each smoke image is built once, with matching build args and its own cache', () => {
  const producer = job('build-smoke-images');
  const compose = readFileSync(new URL('../../docker-compose.override.yml.ci', import.meta.url), 'utf8');
  for (const app of ['api', 'web', 'portal']) assert.ok(producer.includes(`- image: ${app}`));
  for (const file of ['docker/Dockerfile.api', 'docker/Dockerfile.web', 'apps/portal/Dockerfile']) {
    assert.ok(producer.includes(`dockerfile: ${file}`));
    assert.ok(compose.includes(`dockerfile: ${file}`));
  }
  assert.match(producer, /build-args: PUBLIC_API_URL=/u);
  assert.match(producer, /PORTAL_BASE_PATH=\/portal\n\s+PUBLIC_API_URL=/u);
  assert.match(producer, /platforms: linux\/amd64/u);
  assert.match(producer, /push: false/u);
  assert.doesNotMatch(producer, /packages: write|secrets\.|login-action/u);
  assert.match(producer, /cache-from: type=gha,scope=ci-smoke-\$\{\{ matrix.image \}\}/u);
  // Restore-only: PR and queue refs never save buildx cache (W1, #10744); main seeds it.
  assert.doesNotMatch(producer, /cache-to:/u);
  assert.match(producer, /outputs: type=docker,dest=\$\{\{ runner.temp \}\}\/\$\{\{ matrix.image \}\}.tar/u);
  assert.match(producer, /name: ci-smoke-image-\$\{\{ matrix.image \}\}/u);
  assert.match(producer, /if-no-files-found: error/u);
  assert.match(loader, /pattern: ci-smoke-image-\*/u);
  assert.doesNotMatch(loader, /github-token:|run-id:|repository:/u, 'download only this run, including fork PRs');
});

test('both suites depend on and load shared images instead of rebuilding', () => {
  for (const name of ['smoke-test', 'guided-setup-smoke']) {
    const body = job(name);
    assert.match(body, /needs: \[[^\]]*build-smoke-images[^\]]*\]/u);
    assert.match(body, /uses: \.\/\.github\/actions\/load-smoke-images/u);
    assert.doesNotMatch(body, /docker build|up --build/u);
  }
  assert.match(job('smoke-test'), /config --format json \| node scripts\/smoke-pull\.mjs[\s\S]*up --no-build -d --pull never/u);
  assert.match(guided, /config --format json \s*\\\s*\| node .*smoke-pull\.mjs" --guided/u);
  assert.match(guided, /unset BREEZE_VERSION BREEZE_API_IMAGE_REF BREEZE_WEB_IMAGE_REF BREEZE_PORTAL_IMAGE_REF BREEZE_BINARIES_IMAGE_REF/u);
  assert.doesNotMatch(job('smoke-test'), /BREEZE_(API|WEB|PORTAL)_IMAGE_REF=.*:latest/u);
  assert.match(job('lint'), /node --test --test-timeout=\d+ \.github\/scripts\/ci-build-reuse.test.mjs/u);
});

test('guided smoke can start once images are ready, with independent CI Success gates', () => {
  assert.match(job('guided-setup-smoke'), /needs: \[changes, build-smoke-images\]/u);
  for (const gate of ['LINT', 'TYPECHECK', 'GUIDED_SETUP_SMOKE']) {
    assert.ok(job('ci-success').includes(`[[ "\${${gate}_RESULT}" != "success" ]]`));
  }
});

test('pre-pull selects only dependencies, even when Caddy depends on all apps', () => {
  const services = Object.fromEntries(['postgres', 'redis', 'binaries-init', 'caddy', 'api', 'web', 'portal']
    .map((name) => [name, { image: `example.org/${name}:1` }]));
  services.caddy.depends_on = { api: {}, web: {}, portal: {} };
  const refs = ['example.org/postgres:1', 'example.org/redis:1', 'example.org/binaries-init:1'];
  assert.deepEqual(dependencies({ services }), refs);
  assert.deepEqual(dependencies({ services }, true), [...refs, 'example.org/caddy:1', 'registry:2']);
  for (const image of [undefined, 'ghcr.io/breeze/api@sha256:123', 'local:ci-smoke-123']) {
    services.redis = { image };
    assert.throws(() => dependencies({ services }), /Invalid smoke dependency for redis/u);
  }
});

test('multi-API pre-pulls only registry dependencies for both stack layouts', () => {
  const api = { image: 'breeze-api:multi-api-123' };
  const services = {
    postgres: { image: 'example.org/pg:16' },
    redis: { image: 'example.org/redis:8' },
    'binaries-init': { image: 'example.org/alpine:3' },
    caddy: { image: 'example.org/caddy:2', depends_on: { api: {}, 'api-2': {} } },
    api, 'api-2': api, worker: api,
  };
  const refs = ['example.org/pg:16', 'example.org/redis:8', 'example.org/alpine:3', 'example.org/caddy:2'];
  assert.deepEqual(dependencies({ services }), refs);
  services['llm-stub'] = { image: 'example.org/node:22' };
  assert.deepEqual(dependencies({ services }), [...refs, 'example.org/node:22']);
  const single = { ...services };
  delete single['api-2'];
  assert.deepEqual(dependencies({ services: single }), refs.slice(0, 3));
  assert.deepEqual(dependencies({ services: single }, true), [...refs, 'registry:2']);
  services['llm-stub'] = api;
  assert.throws(() => dependencies({ services }), /Invalid smoke dependency for llm-stub/u);
  delete services.caddy;
  assert.throws(() => dependencies({ services }), /Invalid smoke dependency for caddy/u);
});

test('a truncated Compose config fails without printing interpolated secrets', () => {
  const script = fileURLToPath(new URL('../../scripts/smoke-pull.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', input: '{"POSTGRES_PASSWORD": "example-secret"' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot read the smoke stack configuration/u);
  assert.doesNotMatch(result.stdout + result.stderr, /example-secret/u);
});

test('pre-pull retries transient registry failures twice with bounded jitter', async () => {
  const failures = [
    'failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 500 Internal Server Error',
    'net/http: TLS handshake timeout',
  ];
  const waits = [];
  await pullImage('redis', {
    pull: async () => {
      if (failures.length) throw Object.assign(new Error('pull failed'), { stderr: failures.shift() });
    },
    wait: (ms) => waits.push(ms),
  });
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 2000 && waits[0] < 3000);
  assert.ok(waits[1] >= 4000 && waits[1] < 5000);
});

test('pre-pull propagates persistent outages and fails fast on other errors', async () => {
  for (const [stderr, expectedAttempts] of [
    ['503 Service Unavailable', 3],
    ['connection reset by peer', 3],
    ['401 Unauthorized', 1],
    ['denied: forbidden', 1],
    ['manifest unknown', 1],
    ['404 Not Found', 1],
    ['unexpected error', 1],
  ]) {
    let attempts = 0;
    const error = Object.assign(new Error('pull failed'), { stderr });
    await assert.rejects(pullImage('postgres', {
      pull: async () => { attempts++; throw error; },
      wait: () => {},
    }), (e) => e === error);
    assert.equal(attempts, expectedAttempts, stderr);
  }
});

test('guided smoke stages only loopback port changes to the packaged Compose file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'breeze-caddy-ports-'));
  try {
    const stage = guided.match(/^sed -e .*80:80[\s\S]*?^done$/mu)[0];
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const run = spawnSync('bash', ['-euc', stage], {
      encoding: 'utf8',
      env: { ...process.env, WORK_DIR: dir, REPO_ROOT: root },
    });
    assert.equal(run.status, 0, run.stderr);
    const template = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
    const staged = readFileSync(join(dir, 'docker-compose.yml'), 'utf8');
    assert.equal(staged, template.replace("'80:80'", "'127.0.0.1::80'").replace("'443:443'", "'127.0.0.1::443'"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guided smoke resolves the loopback binding after startup and after restart', () => {
  const resolve = guided.match(/^resolve_caddy\(\) \{[\s\S]*?^\}/mu)[0];
  const http = guided.match(/^http\(\) \{[\s\S]*?^\}/mu)[0];
  const check = (binding) => spawnSync('bash', ['-euc', `
    fail() { exit 1; }
    docker() { echo "$BINDING"; }
    curl() { echo "$*"; }
    ${resolve}
    ${http}
    resolve_caddy
    http https://localhost/health
    BINDING=127.0.0.1:55599
    resolve_caddy
    http https://localhost/health
  `], { encoding: 'utf8', env: { ...process.env, BINDING: binding } });
  const checkValid = check('127.0.0.1:55501');
  assert.equal(checkValid.status, 0, checkValid.stderr);
  assert.match(checkValid.stdout, /--connect-to localhost:443:127\.0\.0\.1:55501 .*https:\/\/localhost\/health\n--connect-to localhost:443:127\.0\.0\.1:55599/u);
  for (const bad of ['', '0.0.0.0:443']) assert.equal(check(bad).status, 1);
  assert.equal(guided.match(/^resolve_caddy$/gmu).length, 2);
  assert.ok(guided.includes('"TCP:${CADDY_HTTPS}"'));
  assert.equal(job('guided-setup-smoke').match(/--connect-to "localhost:443:/gu).length, 3);
});

// Exercise the actual loader shell without building or loading local images.
// A missing artifact, failed docker load, or wrong checkout must stop both
// consumers before their application references are exported to later steps.
for (const [label, missing, loadFailure, revision, expectedStatus] of [
  ['all images match', '', '', 'current-sha', 0],
  ['missing portal archive', 'portal', '', 'current-sha', 1],
  ['docker load fails', '', 'web', 'current-sha', 1],
  ['stale image revision', '', '', 'previous-sha', 1],
]) {
  test(`loader: ${label}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'breeze-image-loader-'));
    try {
      for (const app of ['api', 'web', 'portal']) {
        if (app !== missing) writeFileSync(join(dir, `${app}.tar`), 'fixture');
      }
      writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "load" ]]; then
  [[ "$2" == "--input" && -f "$3" ]] || exit 1
  [[ -z "$LOAD_FAILURE" || "$3" != */"$LOAD_FAILURE".tar ]] || exit 1
elif [[ "$1 $2" == "image inspect" ]]; then
  [[ "\${@: -1}" == ghcr.io/lanternops/breeze/*:ci-smoke-123 ]] || exit 1
  echo "$TEST_REVISION"
elif [[ "$1" == "tag" ]]; then
  [[ "$2" == ghcr.io/lanternops/breeze/*:ci-smoke-123 && "$3" == ghcr.io/lanternops/breeze/*:0.112.0-ci-smoke-123 ]] || exit 1
  echo "$3" >> "$TAG_LOG"
else
  exit 1
fi
`, { mode: 0o755 });
      const envFile = join(dir, 'github-env');
      writeFileSync(envFile, '');
      const execution = spawnSync('bash', ['-e', '-c', shellBlock(loader, 8)], {
        encoding: 'utf8',
        env: {
          ...process.env, PATH: `${dir}:${process.env.PATH}`, IMAGE_ARCHIVE_DIR: dir,
          CI_IMAGE_VERSION: 'ci-smoke-123', GUIDED_IMAGE_VERSION: '0.112.0-ci-smoke-123',
          CI_IMAGE_REVISION: 'current-sha', TAG_LOG: join(dir, 'tags'),
          TEST_REVISION: revision, LOAD_FAILURE: loadFailure, GITHUB_ENV: envFile,
        },
      });
      assert.equal(execution.status, expectedStatus, execution.stdout + execution.stderr);
      const output = readFileSync(envFile, 'utf8');
      if (expectedStatus !== 0) assert.equal(output, '');
      else {
        // guided-setup.sh rejects a non-semver BREEZE_VERSION and version-floors
        // the signed-inventory check, so the guided tag must be semver-shaped.
        assert.ok(output.includes('GUIDED_SMOKE_VERSION=0.112.0-ci-smoke-123\n'));
        assert.match(output, /GUIDED_SMOKE_VERSION=\d+\.\d+\.\d+/u);
        const tagged = readFileSync(join(dir, 'tags'), 'utf8').trim().split('\n').sort();
        assert.deepEqual(tagged, ['api', 'portal', 'web'].map((app) => `ghcr.io/lanternops/breeze/${app}:0.112.0-ci-smoke-123`));
        for (const app of ['api', 'web', 'portal']) {
          assert.ok(output.includes(`BREEZE_${app.toUpperCase()}_IMAGE_REF=ghcr.io/lanternops/breeze/${app}:ci-smoke-123\n`));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

const summary = job('ci-success');
const passing = Object.fromEntries(
  [...summary.matchAll(/^          (\w+_RESULT):/gmu)].map((match) => [match[1], 'success']),
);
for (const result of ['failure', 'cancelled', 'skipped', '']) {
  for (const isPr of ['true', 'false']) {
    test(`summary: image producer ${result || 'missing'}, PR=${isPr}`, () => {
      const execution = spawnSync('bash', ['-e', '-c', shellBlock(summary, 10)], {
        encoding: 'utf8',
        env: {
          ...process.env, ...passing, IS_PR: isPr, CODE_CHANGED: 'true', DOCS_CHANGED: 'false',
          // Non-`_RESULT` classifier outputs the fail-closed gates require
          // (see the AGENT_CHANGED/APP_CHANGED three-branch checks below).
          AGENT_CHANGED: 'true', APP_CHANGED: 'true',
          // Every per-area flag true: the producer runs because the stack changed.
          API_CHANGED: 'true', WEB_CHANGED: 'true', PORTAL_CHANGED: 'true', ADDINS_CHANGED: 'true', M365_CHANGED: 'true', RUST_CHANGED: 'true',
          INTEGRATION_CHANGED: 'true',
          // W3 (#10744): the path-read and agent-area flags are tri-state too.
          PATH_READERS_CHANGED: 'true', AGENT_CODE_CHANGED: 'true',
          MOBILE_NATIVE_REQUIRED: 'true', BUILD_SMOKE_IMAGES_RESULT: result,
          SMOKE_TEST_RESULT: 'skipped', GUIDED_SETUP_SMOKE_RESULT: 'skipped',
        },
      });
      assert.equal(execution.status, isPr === 'true' ? 0 : 1, execution.stdout + execution.stderr);
    });
  }
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./prepare-integration.sh', import.meta.url));

// The two sides of each overlap have to see each other before returning.
// This proves concurrency without making assumptions about runner speed.
const stub = `#!/bin/bash
set -e
record() { echo "$1" >> calls; touch "$1"; }
meet() {
  record "$1"
  for _ in {1..250}; do
    if [[ -e "$2" ]]; then return; fi
    /bin/sleep 0.02
  done
  echo "Never saw $2 alongside $1" >&2
  exit 98
}
case "$0" in
  */pnpm)
    [[ "$*" == 'install --frozen-lockfile' ]]
    # Remain in-flight on the pull exhaustion path so the parent must reap us.
    if [[ "$PULL_FAILURES" == 3 ]]; then
      trap 'record stopped; exit 143' TERM
      record install
      for _ in {1..250}; do /bin/sleep 0.02; done
      exit 98
    fi
    meet install pull
    if [[ "$FAIL" == install ]]; then exit 7; fi
    ;;
  */sleep)
    # End an unhealthy readiness loop at its first retry. Pull backoff uses 10/20.
    if [[ $1 == 1 ]]; then exit 124; fi
    record "backoff-$1"
    ;;
  */timeout)
    [[ $1 == 60 && $2 == bash && $3 == -c ]]
    exec bash -e -c "$4"
    ;;
  */docker)
    [[ "$BREEZE_TEST_PG_IMAGE" == pgvector/pgvector:pg18 ]]
    case "$*" in
      'compose -f docker-compose.test.yml pull')
        meet pull install
        if (( $(grep -c '^pull$' calls) <= PULL_FAILURES )); then exit 1; fi
        record pulled
        ;;
      'compose -f docker-compose.test.yml up -d')
        [[ -f pulled && -z "$COMPOSE_PROJECT_NAME" ]]
        meet first second
        if [[ "$FAIL" == first ]]; then exit 8; fi
        ;;
      'compose -f docker-compose.test.yml up -d --wait --wait-timeout 60')
        [[ -f pulled && "$COMPOSE_PROJECT_NAME" == breeze-test-b ]]
        [[ "$BREEZE_TEST_PG_PORT:$BREEZE_TEST_REDIS_PORT" == 5434:6381 ]]
        [[ "$BREEZE_TEST_PG_CONTAINER" == breeze-postgres-test-b ]]
        [[ "$BREEZE_TEST_REDIS_CONTAINER" == breeze-redis-test-b ]]
        [[ "$BREEZE_TEST_NETWORK" == breeze-test-network-b ]]
        meet second first
        if [[ "$FAIL" == second ]]; then exit 9; fi
        ;;
      'exec breeze-postgres-test pg_isready -h 127.0.0.1 -U breeze_test -d breeze_test')
        record postgres
        if [[ "$FAIL" == postgres ]]; then exit 2; fi
        ;;
      'exec breeze-redis-test valkey-cli ping')
        record redis
        if [[ "$FAIL" == redis ]]; then echo LOADING; else echo PONG; fi
        ;;
      *) echo "Unexpected Docker command: $*" >&2; exit 99 ;;
    esac
    ;;
esac
`;

function prepare(fail = '', pullFailures = 0) {
  const cwd = mkdtempSync(join(tmpdir(), 'prepare-integration-'));
  try {
    for (const bin of ['pnpm', 'docker', 'sleep', 'timeout']) {
      writeFileSync(join(cwd, bin), stub, { mode: 0o755 });
    }
    const result = spawnSync('bash', [script], {
      cwd, encoding: 'utf8', timeout: 15000,
      env: {
        PATH: `${cwd}:/usr/bin:/bin`,
        FAIL: fail,
        PULL_FAILURES: String(pullFailures),
        BREEZE_TEST_PG_IMAGE: 'pgvector/pgvector:pg18',
      },
    });
    assert.ifError(result.error);
    const calls = readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n');
    return { ...result, calls };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('overlaps install with pull and starts both isolated projects after the shared pull', () => {
  const { status, calls, stderr } = prepare();
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls.sort(), ['first', 'install', 'postgres', 'pull', 'pulled', 'redis', 'second']);
});

test('only pull retries, with the original backoff and one frozen install', () => {
  const { status, calls, stderr } = prepare('', 2);
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls.filter(s => s.startsWith('backoff') || s === 'pull'),
    ['pull', 'backoff-10', 'pull', 'backoff-20', 'pull']);
  assert.equal(calls.filter(s => s === 'install').length, 1);
});

test('three failed pulls stop the install before either stack starts', () => {
  const { status, calls } = prepare('', 3);
  assert.equal(status, 1);
  assert.equal(calls.filter(s => s === 'pull').length, 3);
  assert.ok(calls.includes('stopped'), 'orphaned the install on pull failure');
  assert.ok(!calls.includes('first') && !calls.includes('second'));
});

for (const [failure, expected] of Object.entries({ install: 1, first: 8, second: 1, postgres: 124, redis: 124 })) {
  test(`a failed ${failure} blocks the integration run`, () => {
    const { status, stdout, stderr, calls } = prepare(failure);
    if (expected === 124) assert.ok(calls.includes(failure));
    assert.equal(status, expected, stdout + stderr);
    if (failure === 'install') assert.match(stdout, /Frozen pnpm install failed/);
    if (failure === 'second') assert.match(stdout, /Second test stack failed/);
  });
}

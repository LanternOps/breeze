import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { budgetSkipReason, buildReport, decide, goRetryCommand, lastTestFile, ledgerPaths, ledgerRunner, noRetryReason, parseFailures } from './retry-shard.mjs';

// Whole-shard retry (W1, #10744). The merge queue has no retry, so one flaky
// test ejects the PR and rebuilds every entry behind it. The wrapper re-runs a
// failed shard once — the whole vitest shard, or the failed Go packages — and
// only when it could see which tests failed.

const SCRIPT = fileURLToPath(new URL('./retry-shard.mjs', import.meta.url));
const fixture = (name) => readFileSync(new URL(`./fixtures/retry-shard/${name}`, import.meta.url), 'utf8');
const ids = (r) => r.failures.map((f) => f.id);
// The schema-1 fields of a flake report; schema 2 keeps their meaning.
const V1 = (r) => ({ label: r.label, attempts: r.attempts, flaky: r.flaky, quarantined: r.quarantined, exitCode: r.exitCode });

const AGENT = 'github.com/breeze-rmm/agent';

// ── parseFailures: vitest ────────────────────────────────────────────────

test('vitest: parses the FAIL summary lines of a real CI log (ANSI colour on)', () => {
  const r = parseFailures('vitest', fixture('vitest-two-failures.txt'));
  assert.equal(r.buildFailed, false);
  assert.deepEqual(ids(r), [
    'src/routes/mcpServer.tasks.test.ts > B-W06 byte identity when Tasks are not effective, not declared, or legacy > MCP_TASKS_ENABLED off → discover, tasks/* (-32601 / 404) and the Mcp-Name rule equal the pre-W06 bytes',
    'src/routes/mcpServer.tasks.test.ts > B-W06 byte identity when Tasks are not effective, not declared, or legacy > MCP_TASKS_ENABLED off, not declared → discover, tasks/* (-32601 / 404) and the Mcp-Name rule equal the pre-W06 bytes',
  ]);
  for (const f of r.failures) {
    assert.equal(f.file, 'src/routes/mcpServer.tasks.test.ts');
    assert.equal(f.pkg, null);
  }
});

test('vitest: splits file on the first " > " only, dedupes, and reads failed suites', () => {
  const out = [
    ' FAIL  src/early.test.ts > looks like a summary but precedes it',
    '',
    '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  src/broken.test.ts [ src/broken.test.ts ]',
    "Error: Cannot find module './gone'",
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  src/a.test.ts > suite > handles a > b ordering',
    ' FAIL  src/a.test.ts > suite > handles a > b ordering',
    ' FAIL  src/b.test.ts > top-level test',
    '',
  ].join('\n');
  const r = parseFailures('vitest', out);
  assert.deepEqual(ids(r), [
    'src/broken.test.ts [ src/broken.test.ts ]',
    'src/a.test.ts > suite > handles a > b ordering',
    'src/b.test.ts > top-level test',
  ]);
  assert.deepEqual(r.failures.map((f) => f.file), ['src/broken.test.ts', 'src/a.test.ts', 'src/b.test.ts']);
});

test('vitest: an Unhandled Errors section → unattributed (failures alone do not explain the exit)', () => {
  assert.equal(parseFailures('vitest', '\x1b[31m⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯\x1b[39m\nError: boom\n').unattributed, true);
  assert.equal(parseFailures('vitest', 'Unhandled Rejection\nError: boom\n').unattributed, true);
  assert.equal(parseFailures('vitest', fixture('vitest-two-failures.txt')).unattributed, false);
});

test('vitest: no summary section → no failures (setup/infra failure)', () => {
  const r = parseFailures('vitest', 'ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\n FAIL  this is console noise\n');
  assert.deepEqual(r, { failures: [], buildFailed: false, raceDetected: false, timedOut: false, unattributed: false });
});

// ── parseFailures: go ────────────────────────────────────────────────────

test('go: failing tests and failing subtests; parents implied by a failing child are dropped', () => {
  const r = parseFailures('go', fixture('go-test-failures.jsonl'));
  assert.equal(r.buildFailed, false);
  assert.deepEqual(ids(r), [
    `${AGENT}/sessionbroker.TestSessionManager_AddRemoteICECandidateAfterAnswer`,
    `${AGENT}/sessionbroker.TestSessionManager_Subtests/fails`,
  ]);
  for (const f of r.failures) {
    assert.equal(f.pkg, `${AGENT}/sessionbroker`);
    assert.equal(f.file, null);
  }
});

test('go: a parent that fails on its own (no failing child) is reported; package-only fail → id = package', () => {
  const lines = [
    { Action: 'pass', Package: 'p/a', Test: 'TestParent/child' },
    { Action: 'fail', Package: 'p/a', Test: 'TestParent' },
    { Action: 'fail', Package: 'p/a' },
    { Action: 'output', Package: 'p/b', Output: 'panic: TestMain exploded\n' },
    { Action: 'fail', Package: 'p/b' },
    { Action: 'pass', Package: 'p/c' },
  ].map((o) => JSON.stringify(o));
  const r = parseFailures('go', [...lines, 'not json at all', ''].join('\n'));
  assert.deepEqual(r.failures, [
    { id: 'p/a.TestParent', file: null, pkg: 'p/a' },
    { id: 'p/b', file: null, pkg: 'p/b' },
  ]);
  assert.equal(r.buildFailed, false);
});

test('go: build-fail → buildFailed', () => {
  assert.equal(parseFailures('go', fixture('go-build-fail.jsonl')).buildFailed, true);
});

test('go: [setup failed] package → buildFailed', () => {
  assert.equal(parseFailures('go', fixture('go-setup-fail.jsonl')).buildFailed, true);
});

test('go: a real -race report → raceDetected (and the racy test is still a failure)', () => {
  const r = parseFailures('go', fixture('go-race.jsonl'));
  assert.equal(r.raceDetected, true);
  assert.equal(r.buildFailed, false);
  assert.deepEqual(ids(r), [`${AGENT}/racy.TestCounterRace`]);
});

test('raceDetected is false for plain go failures and always false for vitest', () => {
  assert.equal(parseFailures('go', fixture('go-test-failures.jsonl')).raceDetected, false);
  assert.equal(parseFailures('vitest', ' FAIL  noise\n⎯ Failed Tests 1 ⎯\n FAIL  src/a.test.ts > WARNING: DATA RACE\n').raceDetected, false);
});

// ── parseFailures: go, unattributed package failures ─────────────────────
// Real `go test -json` output (go 1.27) from a throwaway module, one package
// per case, each with a TestFlaky and a TestOther. The dedupe above keeps the
// package-level fail out of `failures` (retry targeting), so anything the
// failed tests do not fully explain must surface as `unattributed`.

const QPKG = (n) => `${AGENT}/internal/q${n}`;

test('go: a test that panics → unattributed (later tests in the package never ran)', () => {
  const r = parseFailures('go', fixture('go-quarantine-panic.jsonl'));
  assert.deepEqual(ids(r), [`${QPKG('panic')}.TestFlaky`]);
  assert.equal(r.unattributed, true);
});

test('go: TestMain fails after m.Run → unattributed', () => {
  const r = parseFailures('go', fixture('go-quarantine-main.jsonl'));
  assert.deepEqual(ids(r), [`${QPKG('main')}.TestFlaky`]);
  assert.equal(r.unattributed, true);
});

test('go: -timeout hit → unattributed (a test ran and never finished)', () => {
  const r = parseFailures('go', fixture('go-quarantine-timeout.jsonl'));
  assert.equal(r.unattributed, true);
});

// A package that hit `go test -timeout` used the whole timeout; a second
// attempt of it cannot fit in the job, so it is never retried (like a race).
test('go: `panic: test timed out` → timedOut; plain failures and vitest never are', () => {
  const r = parseFailures('go', fixture('go-quarantine-timeout.jsonl'));
  assert.equal(r.timedOut, true);
  assert.equal(r.failures.length > 0, true, 'the timed-out package is still a failure');
  assert.equal(parseFailures('go', fixture('go-quarantine-clean.jsonl')).timedOut, false);
  assert.equal(parseFailures('go', fixture('go-test-failures.jsonl')).timedOut, false);
  assert.equal(parseFailures('go', fixture('go-quarantine-panic.jsonl')).timedOut, false, 'an ordinary panic is not a timeout');
  // t.Log output is indented, so a test that merely logs the phrase is not a timeout.
  const logged = [
    { Action: 'output', Package: 'p/a', Test: 'TestA', Output: '    a_test.go:9: panic: test timed out after 1s\n' },
    { Action: 'fail', Package: 'p/a', Test: 'TestA' },
    { Action: 'fail', Package: 'p/a' },
  ].map((o) => JSON.stringify(o)).join('\n');
  assert.equal(parseFailures('go', logged).timedOut, false);
  assert.equal(parseFailures('vitest', ' FAIL  x\n⎯ Failed Tests 1 ⎯\n FAIL  src/a.test.ts > panic: test timed out after 1s\n').timedOut, false);
});

test('go: a plain test failure in an otherwise clean package → not unattributed', () => {
  const r = parseFailures('go', fixture('go-quarantine-clean.jsonl'));
  assert.deepEqual(ids(r), [`${QPKG('clean')}.TestFlaky`]);
  assert.equal(r.unattributed, false);
  assert.equal(parseFailures('go', fixture('go-test-failures.jsonl')).unattributed, false);
});

test('go: a test with `run` but no terminal event → unattributed; standard package lines are not', () => {
  const ev = (o) => JSON.stringify({ Package: 'p/a', ...o });
  const base = [
    ev({ Action: 'run', Test: 'TestA' }),
    ev({ Action: 'fail', Test: 'TestA' }),
    ev({ Action: 'output', Output: 'FAIL\n' }),
    ev({ Action: 'output', Output: 'coverage: 12.5% of statements\n' }),
    ev({ Action: 'output', Output: 'exit status 1\n' }),
    ev({ Action: 'output', Output: 'FAIL\tp/a\t0.10s\n' }),
    ev({ Action: 'fail' }),
  ];
  assert.equal(parseFailures('go', base.join('\n')).unattributed, false);
  assert.equal(parseFailures('go', [ev({ Action: 'run', Test: 'TestB' }), ...base].join('\n')).unattributed, true);
});

// ── decide ───────────────────────────────────────────────────────────────

const F = [{ id: 'src/a.test.ts > t', file: 'src/a.test.ts', pkg: null }];
const base = { quarantine: new Set(), changedFiles: null };
const run = (first, second = null) => decide({ ...base, first: { failures: [], buildFailed: false, ...first }, second });

test('decide: first attempt passes → exit 0, no retry', () => {
  assert.deepEqual(run({ code: 0 }), { exitCode: 0, retry: false, flaky: [], quarantined: [] });
});

test('decide: first fails with visible failures → retry', () => {
  assert.equal(run({ code: 1, failures: F }).retry, true);
});

test('decide: fails then passes → exit 0, flaky = first ids', () => {
  assert.deepEqual(run({ code: 1, failures: F }, { code: 0, failures: [] }), {
    exitCode: 0,
    retry: true,
    flaky: ['src/a.test.ts > t'],
    quarantined: [],
  });
});

test('decide: fails twice → exit 1', () => {
  const d = run({ code: 1, failures: F }, { code: 1, failures: F });
  assert.equal(d.exitCode, 1);
  assert.deepEqual(d.flaky, []);
});

test('decide: second attempt killed by a signal → exit 1', () => {
  assert.equal(run({ code: 1, failures: F }, { code: null, failures: [] }).exitCode, 1);
});

test('decide: exit 2 with no parsed failures → exit 2, no retry (Review Focus 1)', () => {
  assert.deepEqual(run({ code: 2 }), { exitCode: 2, retry: false, flaky: [], quarantined: [] });
});

test('decide: signal-killed first attempt → exit 1, no retry', () => {
  assert.deepEqual(run({ code: null, failures: F }), { exitCode: 1, retry: false, flaky: [], quarantined: [] });
});

test('decide: data race on attempt 1 → exit first code, never retried', () => {
  assert.deepEqual(run({ code: 1, failures: F, raceDetected: true }), {
    exitCode: 1,
    retry: false,
    flaky: [],
    quarantined: [],
  });
});

test('decide: a go -timeout on attempt 1 → exit first code, never retried', () => {
  assert.deepEqual(run({ code: 1, failures: F, timedOut: true }), {
    exitCode: 1,
    retry: false,
    flaky: [],
    quarantined: [],
  });
});

test('decide: build failure → first code, no retry', () => {
  assert.deepEqual(run({ code: 1, failures: F, buildFailed: true }), {
    exitCode: 1,
    retry: false,
    flaky: [],
    quarantined: [],
  });
});

// ── decide: quarantine (Task 3) ──────────────────────────────────────────
// A quarantined test may fail both attempts only when the PR touched neither
// it nor its sibling source, and only when the changed-file list is known.

const QF = { id: 'src/services/foo.test.ts > foo > flaky', file: 'src/services/foo.test.ts', pkg: null };
const OTHER = { id: 'src/services/bar.test.ts > bar > real', file: 'src/services/bar.test.ts', pkg: null };
const Q = new Set([QF.id]);
const API_PATHS = { prefix: 'apps/api/' };
const twice = (failures, ctx, second = {}) =>
  decide({
    first: { code: 1, failures, buildFailed: false, raceDetected: false },
    second: { code: 1, failures, buildFailed: false, raceDetected: false, ...second },
    paths: API_PATHS,
    ...ctx,
  });

test('decide: quarantined test fails twice, its file untouched → exit 0, quarantined=[id]', () => {
  assert.deepEqual(twice([QF], { quarantine: Q, changedFiles: new Set(['apps/api/src/other.ts']) }), {
    exitCode: 0,
    retry: true,
    flaky: [],
    quarantined: [QF.id],
  });
});

test('decide: quarantined test whose file the PR touched → exit 1 (Review Focus 3)', () => {
  const d = twice([QF], { quarantine: Q, changedFiles: new Set(['apps/api/src/services/foo.test.ts']) });
  assert.equal(d.exitCode, 1);
  assert.deepEqual(d.quarantined, []);
});

test('decide: quarantined test whose sibling source the PR touched → exit 1', () => {
  assert.equal(twice([QF], { quarantine: Q, changedFiles: new Set(['apps/api/src/services/foo.ts']) }).exitCode, 1);
});

test('decide: changedFiles unknown (null) → no quarantine, exit 1 (Review Focus 4)', () => {
  const d = twice([QF], { quarantine: Q, changedFiles: null });
  assert.equal(d.exitCode, 1);
  assert.deepEqual(d.quarantined, []);
});

test('decide: quarantined + one non-quarantined failure → exit 1', () => {
  const d = twice([QF, OTHER], { quarantine: Q, changedFiles: new Set() });
  assert.equal(d.exitCode, 1);
  assert.deepEqual(d.quarantined, []);
});

test('decide: quarantine never applies without a real failing second attempt', () => {
  // Second attempt: signal-killed, build failure, data race, unattributed
  // failure (e.g. vitest Unhandled Errors), or no parsed failures.
  for (const second of [
    { code: null },
    { buildFailed: true },
    { raceDetected: true },
    { schemaDrift: true },
    { unattributed: true },
    { failures: [] },
  ]) {
    const d = twice([QF], { quarantine: Q, changedFiles: new Set() }, second);
    assert.notEqual(d.exitCode, 0, JSON.stringify(second));
    assert.deepEqual(d.quarantined, [], JSON.stringify(second));
  }
});

test('decide: quarantine never stops a no-retry first attempt from failing', () => {
  for (const first of [{ buildFailed: true }, { raceDetected: true }, { timedOut: true }, { schemaDrift: true }, { code: null }]) {
    const d = decide({
      first: { code: 1, failures: [QF], buildFailed: false, raceDetected: false, ...first },
      second: null,
      quarantine: Q,
      changedFiles: new Set(),
      paths: API_PATHS,
    });
    assert.deepEqual({ retry: d.retry, quarantined: d.quarantined }, { retry: false, quarantined: [] });
    assert.notEqual(d.exitCode, 0);
  }
});

test('decide (go): a quarantined top-level test covers its failing subtest; a package failure never', () => {
  const pkg = `${AGENT}/internal/x`;
  const sub = { id: `${pkg}.TestX/sub`, file: null, pkg };
  const paths = { goModule: AGENT, goDir: 'agent' };
  const go = (failures, changedFiles) =>
    decide({
      first: { code: 1, failures, buildFailed: false, raceDetected: false },
      second: { code: 1, failures, buildFailed: false, raceDetected: false },
      quarantine: new Set([`${pkg}.TestX`, pkg]),
      changedFiles,
      paths,
    });
  assert.deepEqual(go([sub], new Set(['apps/api/x.ts'])).quarantined, [sub.id]);
  assert.equal(go([sub], new Set(['agent/internal/x/x.go'])).exitCode, 1);
  assert.equal(go([{ id: pkg, file: null, pkg }], new Set()).exitCode, 1);
});

const goFixtureVerdict = (name) => {
  const r = parseFailures('go', fixture(`go-quarantine-${name}.jsonl`));
  const attempt = { code: 1, ...r };
  return decide({
    first: attempt,
    second: attempt,
    quarantine: new Set([`${QPKG(name)}.TestFlaky`]),
    changedFiles: new Set(['README.md']),
    paths: { goModule: AGENT, goDir: 'agent' },
  });
};

test('decide (go fixtures): quarantined TestFlaky panics / TestMain fails / timeout → non-zero', () => {
  for (const name of ['panic', 'main', 'timeout']) {
    const d = goFixtureVerdict(name);
    assert.notEqual(d.exitCode, 0, name);
    assert.deepEqual(d.quarantined, [], name);
  }
});

test('decide (go fixtures): plain quarantined failure in a clean package → still excused', () => {
  assert.deepEqual(goFixtureVerdict('clean'), {
    exitCode: 0,
    retry: true,
    flaky: [],
    quarantined: [`${QPKG('clean')}.TestFlaky`],
  });
});

test('decide: an unattributed FIRST attempt also refuses quarantine (retry still happens)', () => {
  const first = { code: 1, failures: [QF], buildFailed: false, raceDetected: false, unattributed: true };
  assert.equal(decide({ first, second: null, quarantine: Q, changedFiles: new Set(), paths: API_PATHS }).retry, true);
  const d = decide({ first, second: { ...first, unattributed: false }, quarantine: Q, changedFiles: new Set(), paths: API_PATHS });
  assert.equal(d.exitCode, 1);
  assert.deepEqual(d.quarantined, []);
});

test('decide: a quarantined verdict keeps first-attempt flaky ids (failed once, passed on retry)', () => {
  const d = decide({
    first: { code: 1, failures: [QF, OTHER], buildFailed: false, raceDetected: false },
    second: { code: 1, failures: [QF], buildFailed: false, raceDetected: false },
    quarantine: Q,
    changedFiles: new Set(),
    paths: API_PATHS,
  });
  assert.deepEqual(d, { exitCode: 0, retry: true, flaky: [OTHER.id], quarantined: [QF.id] });
});

// ── Retry budget ─────────────────────────────────────────────────────────
// `--budget-minutes N` = the job's timeout minus its setup allowance. A retry
// is skipped when a second attempt as long as the first would not fit in what
// is left of N; a job timeout reports `cancelled` and hides the real failure.

const MIN = 60_000;

test('budgetSkipReason: no budget → never skips', () => {
  assert.equal(budgetSkipReason({ budgetMinutes: null, elapsedMs: 500 * MIN, attemptMs: 400 * MIN }), null);
});

test('budgetSkipReason: a second attempt that fits → null', () => {
  // 50-min budget, attempt 1 took 20 min, 21 min elapsed → 29 left ≥ 20.
  assert.equal(budgetSkipReason({ budgetMinutes: 50, elapsedMs: 21 * MIN, attemptMs: 20 * MIN }), null);
  // Exactly fits.
  assert.equal(budgetSkipReason({ budgetMinutes: 50, elapsedMs: 25 * MIN, attemptMs: 25 * MIN }), null);
});

test('budgetSkipReason: a second attempt that would overrun → reason naming the numbers', () => {
  // 35-min budget, attempt 1 took 18 min, 18.5 elapsed → 16.5 left < 18.
  const why = budgetSkipReason({ budgetMinutes: 35, elapsedMs: 18.5 * MIN, attemptMs: 18 * MIN });
  assert.equal(typeof why, 'string');
  assert.match(why, /18\.0 min/);
  assert.match(why, /16\.5 min/);
  assert.match(why, /35-min/);
  // Elapsed past the budget already.
  assert.notEqual(budgetSkipReason({ budgetMinutes: 10, elapsedMs: 12 * MIN, attemptMs: 1 * MIN }), null);
});

// ── Go retry command ─────────────────────────────────────────────────────

test('goRetryCommand: same flags and packages, plus -count=1 so the test cache cannot replay passes', () => {
  assert.deepEqual(
    goRetryCommand(['go', 'test', '-json', '-v', '-coverprofile=coverage.out', './...']),
    ['go', 'test', '-count=1', '-json', '-v', '-coverprofile=coverage.out', './...'],
  );
  // A command's own later -count still wins, and -args stays last.
  assert.deepEqual(
    goRetryCommand(['go', 'test', '-json', '-race', '-count=1', '-timeout', '20m', './...', '-args', '-flag']),
    ['go', 'test', '-count=1', '-json', '-race', '-count=1', '-timeout', '20m', './...', '-args', '-flag'],
  );
});

// ── CLI ──────────────────────────────────────────────────────────────────

function cli(args, { cwd, env = {} }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: join(cwd, 'summary.md'), ...env },
  });
}

// Fails attempt 1 with a vitest-shaped summary, passes attempt 2.
const FLAKY_VITEST = `
const fs = require('fs');
const n = Number(fs.existsSync('count') ? fs.readFileSync('count', 'utf8') : 0) + 1;
fs.writeFileSync('count', String(n));
if (n === 1) {
  console.log('\\n⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\\n\\n FAIL  src/a.test.ts > suite > flaky one\\n');
  process.exit(Number(process.env.N ?? 1));
}
`;

test('CLI vitest: fail then pass → exit 0, report attempts 2, flaky warning, step summary', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const r = cli(['--runner', 'vitest', '--label', 'api-3', '--', process.execPath, '-e', FLAKY_VITEST], { cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '2');
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-api-3.json'), 'utf8'));
  assert.deepEqual(V1(report), {
    label: 'api-3',
    attempts: 2,
    flaky: ['src/a.test.ts > suite > flaky one'],
    quarantined: [],
    exitCode: 0,
  });
  assert.match(r.stdout, /^::warning title=Flaky test::src\/a\.test\.ts > suite > flaky one$/m);
  assert.doesNotMatch(r.stdout, /integration-profile:/);
  // The child's own output still reaches the log.
  assert.match(r.stdout, / FAIL {2}src\/a\.test\.ts > suite > flaky one/);
  assert.match(readFileSync(join(cwd, 'summary.md'), 'utf8'), /\| api-3 \| 2 \|/);
});

const profiles = (output) => [...output.matchAll(/^integration-profile: (.+)$/gm)].map((m) => JSON.parse(m[1]));

test('CLI vitest: shared schema drift stops a retry even with an unrelated failing test', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const guard = 'Error: This file left 2 \x1b[31mshared schema object(s)\x1b[39m different from how it found them (#12773).';
  const script = 'console.error(' + JSON.stringify(guard) + ');\n' + FLAKY_VITEST;
  const r = cli(['--runner', 'vitest', '--label', 'integration-1-a', '--', process.execPath, '-e', script], { cwd, env: { N: '3' } });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '1');
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-integration-1-a.json'), 'utf8'));
  assert.equal(report.noRetry, 'schema_drift');
  assert.equal(report.first.schemaDrift, true);
  assert.equal(report.second, null);
  assert.match(r.stdout, /::error title=Shared schema drift::/);
  assert.deepEqual(profiles(r.stdout), [{
    schema: 1, label: 'integration-1-a', attempt: 1, resetMs: null, resets: null,
    catalogMs: null, snapshots: null, importMs: null, testsMs: null, durationMs: null,
  }]);
});

test('CLI vitest: isolated hook totals per integration attempt with Vitest import, tests and duration', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const row = { resetMs: 404.4, resets: 2, catalogMs: 12.15, snapshots: 2 };
  const script = [
    "require('fs').appendFileSync(process.env.BREEZE_INTEGRATION_PROFILE, " + JSON.stringify((JSON.stringify(row) + '\n').repeat(2)) + ');',
    "console.log('   \\x1b[32mDuration\\x1b[0m  2.51s (transform 30ms, setup 47ms, import 25ms, tests 1.70s, environment 0ms)');",
    FLAKY_VITEST,
  ].join('\n');
  const r = cli(['--runner', 'vitest', '--label', 'integration-3-b', '--', process.execPath, '-e', script], { cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(profiles(r.stdout), [1, 2].map((attempt) => ({
    schema: 1, label: 'integration-3-b', attempt, resetMs: 809, resets: 4,
    catalogMs: 24, snapshots: 4, importMs: 25, testsMs: 1700, durationMs: 2510,
  })));
});

test('CLI vitest: a malformed profile never fails the tests or invents zero timings', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = "require('fs').appendFileSync(process.env.BREEZE_INTEGRATION_PROFILE, '{'); console.log(' Duration 98ms (tests 15ms)');";
  const r = cli(['--runner', 'vitest', '--label', 'integration-1', '--', process.execPath, '-e', script], { cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(profiles(r.stdout), [{
    schema: 1, label: 'integration-1', attempt: 1, resetMs: null, resets: null,
    catalogMs: null, snapshots: null, importMs: null, testsMs: 15, durationMs: 98,
  }]);
});

test('CLI vitest: exit 2 with nothing parsed → runs once, exit 2, no flake (Review Focus 1)', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const script = `const fs=require('fs');fs.appendFileSync('count','x');console.error('DB not ready');process.exit(2)`;
  const r = cli(['--runner', 'vitest', '--label', 'integration-1', '--', process.execPath, '-e', script], { cwd });
  assert.equal(r.status, 2);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), 'x');
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-integration-1.json'), 'utf8'));
  assert.deepEqual(report.flaky, []);
  assert.equal(report.attempts, 1);
  assert.equal(report.exitCode, 2);
  assert.doesNotMatch(r.stdout, /Flaky test/);
});

test('CLI vitest: clean first pass → exit 0 and no report file', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const r = cli(['--runner', 'vitest', '--label', 'web-1', '--', process.execPath, '-e', 'process.exit(0)'], { cwd });
  assert.equal(r.status, 0);
  assert.equal(existsSync(join(cwd, 'flake-report-web-1.json')), false);
});

test('CLI vitest: fails twice → exit 1, report attempts 2, nothing flaky', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const script = `console.log('⎯ Failed Tests 1 ⎯\\n FAIL  src/a.test.ts > real break');process.exit(1)`;
  const r = cli(['--runner', 'vitest', '--label', 'api-1', '--', process.execPath, '-e', script], { cwd });
  assert.equal(r.status, 1);
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-api-1.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'api-1', attempts: 2, flaky: [], quarantined: [], exitCode: 1 });
});

// A fake `go` on PATH: records argv, emits -json events, writes a coverprofile.
const FAKE_GO = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync('go-calls.json', JSON.stringify(args) + '\\n');
const n = fs.readFileSync('go-calls.json', 'utf8').trim().split('\\n').length;
const cov = (args.find((a) => a.startsWith('-coverprofile=')) || '').slice('-coverprofile='.length);
const ev = (o) => console.log(JSON.stringify(o));
if (n === 1) {
  ev({ Action: 'output', Package: 'p/a', Test: 'TestA', Output: '--- PASS: TestA (0.00s)\\n' });
  ev({ Action: 'pass', Package: 'p/a', Test: 'TestA' });
  ev({ Action: 'pass', Package: 'p/a' });
  ev({ Action: 'output', Package: 'p/b', Test: 'TestB', Output: '--- FAIL: TestB (0.01s)\\n' });
  ev({ Action: 'fail', Package: 'p/b', Test: 'TestB' });
  ev({ Action: 'fail', Package: 'p/b' });
  fs.writeFileSync(cov, 'mode: set\\np/a/a.go:1.1,2.2 1 1\\np/b/b.go:1.1,2.2 1 0\\n');
  process.exit(1);
}
ev({ Action: 'pass', Package: 'p/a', Test: 'TestA' });
ev({ Action: 'pass', Package: 'p/a' });
ev({ Action: 'output', Package: 'p/b', Test: 'TestB', Output: '--- PASS: TestB (0.01s)\\n' });
ev({ Action: 'pass', Package: 'p/b', Test: 'TestB' });
ev({ Action: 'pass', Package: 'p/b' });
fs.writeFileSync(cov, 'mode: set\\np/a/a.go:1.1,2.2 1 1\\np/b/b.go:1.1,2.2 1 1\\n');
`;

test('CLI go: adds -json, re-prints Output, retries the whole shard uncached, keeps its coverage', () => {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  writeFileSync(join(bin, 'go'), FAKE_GO);
  chmodSync(join(bin, 'go'), 0o755);
  const godir = join(root, 'agent');
  spawnSync('mkdir', [godir]);
  const r = cli(
    ['--runner', 'go', '--go-dir', 'agent', '--label', 'agent', '--', 'go', 'test', '-v', '-coverprofile=coverage.out', './...'],
    { cwd: root, env: { PATH: `${bin}:${process.env.PATH}` } },
  );
  assert.equal(r.status, 0, r.stderr);
  const calls = readFileSync(join(godir, 'go-calls.json'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [
    ['test', '-json', '-v', '-coverprofile=coverage.out', './...'],
    ['test', '-count=1', '-json', '-v', '-coverprofile=coverage.out', './...'],
  ]);
  assert.equal(readFileSync(join(godir, 'coverage.out'), 'utf8'), 'mode: set\np/a/a.go:1.1,2.2 1 1\np/b/b.go:1.1,2.2 1 1\n');
  // Human-readable output, not raw JSON.
  assert.match(r.stdout, /^--- FAIL: TestB \(0\.01s\)$/m);
  assert.doesNotMatch(r.stdout, /"Action"/);
  assert.match(r.stdout, /^::warning title=Flaky test::p\/b\.TestB$/m);
  const report = JSON.parse(readFileSync(join(root, 'flake-report-agent.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'agent', attempts: 2, flaky: ['p/b.TestB'], quarantined: [], exitCode: 0 });
});

// A failure that needs the other packages running beside it: TestB fails only
// when the whole shard really executes. Narrowing to p/b, or re-running with
// the test cache replaying p/a, removes the contention and would turn it green.
const FAKE_GO_CONTENTION = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync('go-calls.json', JSON.stringify(args) + '\\n');
const first = fs.readFileSync('go-calls.json', 'utf8').trim().split('\\n').length === 1;
const contended = first || (args.includes('./...') && args.includes('-count=1'));
const ev = (o) => console.log(JSON.stringify(o));
if (args.includes('./...')) {
  ev({ Action: 'pass', Package: 'p/a', Test: 'TestA' });
  ev({ Action: 'pass', Package: 'p/a' });
}
ev({ Action: contended ? 'fail' : 'pass', Package: 'p/b', Test: 'TestB' });
ev({ Action: contended ? 'fail' : 'pass', Package: 'p/b' });
process.exit(contended ? 1 : 0);
`;

test('CLI go: a failure that reproduces on every full-shard run stays red', () => {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  writeFileSync(join(bin, 'go'), FAKE_GO_CONTENTION);
  chmodSync(join(bin, 'go'), 0o755);
  const r = cli(['--runner', 'go', '--label', 'agent', '--', 'go', 'test', './...'], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 1, r.stdout);
  assert.doesNotMatch(r.stdout, /Flaky test/);
  const report = JSON.parse(readFileSync(join(root, 'flake-report-agent.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'agent', attempts: 2, flaky: [], quarantined: [], exitCode: 1 });
});

test('CLI go: a data race fails the job on attempt 1 with an ::error annotation, no retry', () => {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  writeFileSync(
    join(bin, 'go'),
    `#!/usr/bin/env node\nrequire('fs').appendFileSync('go-calls', 'x');\nprocess.stdout.write(${JSON.stringify(fixture('go-race.jsonl'))});\nprocess.exit(1);\n`,
  );
  chmodSync(join(bin, 'go'), 0o755);
  const r = cli(['--runner', 'go', '--label', 'agent-race', '--', 'go', 'test', '-race', './...'], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 1);
  assert.equal(readFileSync(join(root, 'go-calls'), 'utf8'), 'x', 'must not retry');
  assert.match(r.stdout, /^::error title=Data race::/m);
  assert.doesNotMatch(r.stdout, /Flaky test|Retrying test shard/);
  const report = JSON.parse(readFileSync(join(root, 'flake-report-agent-race.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'agent-race', attempts: 1, flaky: [], quarantined: [], exitCode: 1 });
});

test('CLI go: interleaved -json events print as one block per package, like plain go test', () => {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  const events = [
    { Action: 'output', Package: 'p/a', Output: '=== RUN   TestA\n' },
    { Action: 'output', Package: 'p/b', Output: '=== RUN   TestB\n' },
    { Action: 'output', Package: 'p/a', Output: 'ok  \tp/a\n' },
    { Action: 'pass', Package: 'p/a' },
    { Action: 'output', Package: 'p/b', Output: 'ok  \tp/b\n' },
    { Action: 'pass', Package: 'p/b' },
  ];
  writeFileSync(join(bin, 'go'), `#!/usr/bin/env node\n${events.map((e) => `console.log(${JSON.stringify(JSON.stringify(e))});`).join('\n')}\n`);
  chmodSync(join(bin, 'go'), 0o755);
  const r = cli(['--runner', 'go', '--label', 'agent-race', '--', 'go', 'test', './...'], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '=== RUN   TestA\nok  \tp/a\n=== RUN   TestB\nok  \tp/b\n');
});

test('CLI: rejects a missing --label or a non-`go test` command for the go runner', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  assert.equal(cli(['--runner', 'vitest', '--', 'true'], { cwd }).status, 2);
  assert.equal(cli(['--runner', 'go', '--label', 'x', '--', 'gofmt', '-l', '.'], { cwd }).status, 2);
});

test('CLI: rejects a --budget-minutes that is not a positive number', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  for (const v of ['0', '-5', 'abc', '']) {
    assert.equal(cli(['--runner', 'vitest', '--label', 'x', '--budget-minutes', v, '--', 'true'], { cwd }).status, 2, v);
  }
});

test('CLI go: a package that hit -timeout fails on attempt 1 with an ::error annotation, no retry', () => {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  writeFileSync(
    join(bin, 'go'),
    `#!/usr/bin/env node\nrequire('fs').appendFileSync('go-calls', 'x');\nprocess.stdout.write(${JSON.stringify(fixture('go-quarantine-timeout.jsonl'))});\nprocess.exit(1);\n`,
  );
  chmodSync(join(bin, 'go'), 0o755);
  const r = cli(['--runner', 'go', '--label', 'agent-race', '--', 'go', 'test', '-race', '-timeout', '20m', './...'], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 1);
  assert.equal(readFileSync(join(root, 'go-calls'), 'utf8'), 'x', 'must not retry');
  assert.match(r.stdout, /^::error title=Test timeout::agent-race: /m);
  assert.doesNotMatch(r.stdout, /Flaky test|Retrying test shard/);
  const report = JSON.parse(readFileSync(join(root, 'flake-report-agent-race.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'agent-race', attempts: 1, flaky: [], quarantined: [], exitCode: 1 });
});

// The clock is real here but needs no sleep: a node child takes far longer
// than 0.0001 min (6 ms) to start, so attempt 1 alone overruns that budget,
// while 600 min always leaves room.
test('CLI vitest: a retry that would overrun --budget-minutes is skipped (::error, attempt 1 stands)', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const r = cli(['--runner', 'vitest', '--label', 'api-4', '--budget-minutes', '0.0001', '--', process.execPath, '-e', FLAKY_VITEST], { cwd });
  assert.equal(r.status, 1);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '1', 'must not retry');
  assert.match(r.stdout, /^::error title=Retry skipped::api-4: /m);
  assert.doesNotMatch(r.stdout, /Flaky test|Retrying test shard/);
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-api-4.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'api-4', attempts: 1, flaky: [], quarantined: [], exitCode: 1 });
});

test('CLI vitest: a retry that fits --budget-minutes runs as usual', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const r = cli(['--runner', 'vitest', '--label', 'api-4', '--budget-minutes', '600', '--', process.execPath, '-e', FLAKY_VITEST], { cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '2');
  assert.doesNotMatch(r.stdout, /Retry skipped/);
});

// ── CLI: flaky ledger (Task 3) ───────────────────────────────────────────

test('ledgerRunner: --runner + --label prefix → ledger runner; anything else → null (no quarantine)', () => {
  assert.equal(ledgerRunner('vitest', 'api-3'), 'vitest-api');
  assert.equal(ledgerRunner('vitest', 'web-1'), 'vitest-web');
  assert.equal(ledgerRunner('vitest', 'integration-16'), 'vitest-integration');
  assert.equal(ledgerRunner('go', 'agent'), 'go');
  assert.equal(ledgerRunner('go', 'agent-race'), 'go');
  assert.equal(ledgerRunner('vitest', 'portal-1'), null);
  assert.equal(ledgerRunner('vitest', 'apix-1'), null);
});

const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

// A repo whose BASE commit quarantines `entries`; HEAD then touches `touched`.
function ledgerRepo(entries, touched) {
  const root = mkdtempSync(join(tmpdir(), 'retry-shard-ledger-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ci@example.com');
  git(root, 'config', 'user.name', 'ci');
  spawnSync('mkdir', ['-p', join(root, '.github'), join(root, 'agent/internal/x'), join(root, 'apps/api/src')]);
  writeFileSync(join(root, '.github/flaky-tests.json'), JSON.stringify(entries));
  writeFileSync(join(root, 'agent/go.mod'), 'module github.com/breeze-rmm/agent\n\ngo 1.25\n');
  writeFileSync(join(root, 'README.md'), 'base\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const baseSha = git(root, 'rev-parse', 'HEAD');
  for (const f of touched) writeFileSync(join(root, f), 'changed\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'head');
  return { root, baseSha };
}

const vitestEntry = {
  id: 'src/a.test.ts > suite > flaky one',
  runner: 'vitest-api',
  file: 'apps/api/src/a.test.ts',
  issue: 10744,
  added: today(),
  expires: plusDays(7),
};
const ALWAYS_FAILS = `console.log('⎯ Failed Tests 1 ⎯\\n FAIL  src/a.test.ts > suite > flaky one');process.exit(1)`;

test('CLI vitest: a base-ledger test failing twice, untouched → exit 0, quarantined in report + annotation', () => {
  const { root, baseSha } = ledgerRepo([vitestEntry], ['README.md']);
  const r = cli(['--runner', 'vitest', '--label', 'api-2', '--', process.execPath, '-e', ALWAYS_FAILS], {
    cwd: root,
    env: { CI_BASE_SHA: baseSha },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const report = JSON.parse(readFileSync(join(root, 'flake-report-api-2.json'), 'utf8'));
  assert.deepEqual(V1(report), { label: 'api-2', attempts: 2, flaky: [], quarantined: [vitestEntry.id], exitCode: 0 });
  assert.match(r.stdout, /^::warning title=Quarantined test::src\/a\.test\.ts > suite > flaky one$/m);
});

test('CLI vitest: the PR touched the sibling source → exit 1', () => {
  const { root, baseSha } = ledgerRepo([vitestEntry], ['apps/api/src/a.ts']);
  const r = cli(['--runner', 'vitest', '--label', 'api-2', '--', process.execPath, '-e', ALWAYS_FAILS], {
    cwd: root,
    env: { CI_BASE_SHA: baseSha },
  });
  assert.equal(r.status, 1);
});

test('CLI vitest: no CI_BASE_SHA → no quarantine, exit 1', () => {
  const { root } = ledgerRepo([vitestEntry], ['README.md']);
  const r = cli(['--runner', 'vitest', '--label', 'api-2', '--', process.execPath, '-e', ALWAYS_FAILS], {
    cwd: root,
    env: { CI_BASE_SHA: '' },
  });
  assert.equal(r.status, 1);
});

test('CLI vitest: quarantined failure + Unhandled Errors reaches decide() as unattributed → exit 1', () => {
  const { root, baseSha } = ledgerRepo([vitestEntry], ['README.md']);
  const script = `console.log('⎯ Failed Tests 1 ⎯\\n FAIL  src/a.test.ts > suite > flaky one\\n\\n⎯⎯ Unhandled Errors ⎯⎯\\nError: leaked');process.exit(1)`;
  const r = cli(['--runner', 'vitest', '--label', 'api-2', '--', process.execPath, '-e', script], {
    cwd: root,
    env: { CI_BASE_SHA: baseSha },
  });
  assert.equal(r.status, 1, r.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'flake-report-api-2.json'), 'utf8')).quarantined, []);
});

test('CLI vitest: a ledger entry added only on HEAD is ignored → exit 1', () => {
  const { root, baseSha } = ledgerRepo([], ['README.md']);
  writeFileSync(join(root, '.github/flaky-tests.json'), JSON.stringify([vitestEntry]));
  git(root, 'commit', '-q', '-am', 'head quarantines its own failure');
  const r = cli(['--runner', 'vitest', '--label', 'api-2', '--', process.execPath, '-e', ALWAYS_FAILS], {
    cwd: root,
    env: { CI_BASE_SHA: baseSha },
  });
  assert.equal(r.status, 1);
});

test('CLI vitest: a ledger entry for another runner does not apply (web label) → exit 1', () => {
  const { root, baseSha } = ledgerRepo([vitestEntry], ['README.md']);
  const r = cli(['--runner', 'vitest', '--label', 'web-2', '--', process.execPath, '-e', ALWAYS_FAILS], {
    cwd: root,
    env: { CI_BASE_SHA: baseSha },
  });
  assert.equal(r.status, 1);
});

test('CLI go: a quarantined test failing twice in an untouched package → exit 0; module path from go.mod', () => {
  const pkg = `${AGENT}/internal/x`;
  const goEntry = { ...vitestEntry, id: `${pkg}.TestFlaky`, runner: 'go', file: 'agent/internal/x/x_test.go' };
  const { root, baseSha } = ledgerRepo([goEntry], ['README.md']);
  const bin = mkdtempSync(join(tmpdir(), 'retry-shard-bin-'));
  const events = [
    { Action: 'output', Package: pkg, Test: 'TestFlaky', Output: '--- FAIL: TestFlaky (0.01s)\n' },
    { Action: 'fail', Package: pkg, Test: 'TestFlaky' },
    { Action: 'fail', Package: pkg },
  ];
  writeFileSync(join(bin, 'go'), `#!/usr/bin/env node\n${events.map((e) => `console.log(${JSON.stringify(JSON.stringify(e))});`).join('\n')}\nprocess.exit(1);\n`);
  chmodSync(join(bin, 'go'), 0o755);
  const args = ['--runner', 'go', '--go-dir', 'agent', '--label', 'agent', '--', 'go', 'test', './...'];
  const env = { PATH: `${bin}:${process.env.PATH}`, CI_BASE_SHA: baseSha };
  const r = cli(args, { cwd: root, env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'flake-report-agent.json'), 'utf8')).quarantined, [`${pkg}.TestFlaky`]);

  writeFileSync(join(root, 'agent/internal/x/x.go'), 'package x\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'touch the package');
  assert.equal(cli(args, { cwd: root, env }).status, 1);
});

// ── ci.yml wiring ────────────────────────────────────────────────────────
// Every wrapped job states its timeout, passes `--budget-minutes` = timeout −
// SETUP_ALLOWANCE, and has room for two attempts at the slowest measured step.
// SETUP_ALLOWANCE covers the steps before and after the wrapped one: measured
// at most 1.3 min before and 1.4 min after (test-api / integration shard 1,
// six CI runs 2026-10-29..30); 5 leaves room for a cold pnpm/Go cache.
// MAX_STEP_MIN is the slowest successful wrapped step in those runs, except
// test-agent-race: the slowest first attempt of the unsplit job (2026-12-16); each
// of its two shards (#15190) runs about half of that work; and test-web: the slowest
// attempt in the first run with six shards (2026-12-28).

const SETUP_ALLOWANCE = 5;
const MAX_STEP_MIN = {
  'test-api': 11.7,
  'test-web': 14.9,
  'test-agent': 5.9,
  'test-agent-race': 27.6,
  'integration-test': 24.3,
};
const workflowYml = (file) => readFileSync(new URL(`../workflows/${file}`, import.meta.url), 'utf8');
const ciYml = workflowYml('ci.yml');
function workflowJobs(yml) {
  const out = new Map();
  let cur = null;
  for (const line of yml.slice(yml.search(/^jobs:\s*$/m)).split('\n')) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (m) out.set((cur = m[1]), []);
    else if (/^\S/.test(line)) cur = null;
    else if (cur) out.get(cur).push(line);
  }
  return new Map([...out].map(([k, v]) => [k, v.join('\n')]));
}
const ciJobs = () => workflowJobs(ciYml);
const jobMinutes = (body) => Number(/^ {4}timeout-minutes: (\d+)$/m.exec(body)?.[1] ?? 360);

test('ci.yml: every retry-shard job has a timeout and passes --budget-minutes = timeout − allowance', () => {
  const wrapped = [...ciJobs()].filter(([, body]) => /^\s+run: .*retry-shard\.mjs /m.test(body));
  assert.deepEqual(wrapped.map(([name]) => name).sort(), Object.keys(MAX_STEP_MIN).sort());
  for (const [name, body] of wrapped) {
    const t = /^ {4}timeout-minutes: (\d+)$/m.exec(body);
    assert.ok(t, `${name} has no job-level timeout-minutes`);
    const timeout = Number(t[1]);
    const runs = [...body.matchAll(/^\s+run: .*retry-shard\.mjs (.*)$/gm)];
    assert.equal(runs.length, 1, name);
    assert.match(runs[0][1], new RegExp(`--budget-minutes ${timeout - SETUP_ALLOWANCE} `), `${name}: budget must be ${timeout} − ${SETUP_ALLOWANCE}`);
    const need = 2 * MAX_STEP_MIN[name] + SETUP_ALLOWANCE;
    assert.ok(timeout >= need, `${name}: timeout ${timeout} < 2 × ${MAX_STEP_MIN[name]} + ${SETUP_ALLOWANCE} — a retry cannot fit`);
  }
});

// Workflows whose jobs all have a time limit, with the number of jobs each has at least.
const LIMITED = { 'ci.yml': 50, 'codeql.yml': 1, 'security.yml': 8 };
for (const [file, fewest] of Object.entries(LIMITED)) {
  const yml = workflowYml(file);
  const jobs = [...workflowJobs(yml)];

  // Without its own limit a job inherits GitHub's 360 minutes. A checkout that hung
  // in the merge queue held every entry behind it for 52 minutes (2026-12-28).
  test(`${file}: every job has a time limit of at most 65 minutes`, () => {
    assert.ok(jobs.length >= fewest, `parsed only ${jobs.length} jobs`);
    assert.deepEqual(jobs.filter(([, body]) => jobMinutes(body) > 65).map(([name]) => name), []);
  });

  // A step that may run longer than its job is cut off without its own message.
  test(`${file}: no step may run as long as its whole job`, () => {
    const late = [];
    for (const [name, body] of jobs) {
      const job = jobMinutes(body);
      for (const [, step] of body.matchAll(/^ {8}timeout-minutes: (\d+)$/gm)) if (Number(step) >= job) late.push(`${name}: ${step} of ${job}`);
    }
    assert.deepEqual(late, []);
  });

  // The cause of those hangs: some fetches of the 148 MiB checkout crawl along at 70 to
  // 270 KB/s. actions/checkout passes the workflow env to git, and git then gives up on
  // a transfer slower than LIMIT bytes/s for TIME seconds; checkout tries three times.
  // LIMIT has to lie between the crawling and the healthy ones (2 MB/s and up): with
  // 1000, a fetch crawled on for 15 minutes. All three attempts must fit in the shortest
  // job limit, or the retry never helps.
  test(`${file}: git gives up on a crawling transfer soon enough for checkout to retry`, () => {
    const env = /^env:\n((?: {2}.*\n)+)/m.exec(yml)?.[1] ?? '';
    const value = (name) => Number(new RegExp(`^ {2}${name}: '(\\d+)'$`, 'm').exec(env)?.[1]);
    const limit = value('GIT_HTTP_LOW_SPEED_LIMIT');
    assert.ok(limit >= 300_000 && limit <= 1_500_000, `${limit} bytes/s does not separate crawling from healthy`);
    const seconds = value('GIT_HTTP_LOW_SPEED_TIME');
    assert.ok(seconds >= 60, `${seconds} s could abort a healthy but slow start`);
    const shortest = Math.min(...jobs.map(([, body]) => jobMinutes(body)));
    const MAX_RETRY_WAIT = 20;
    assert.ok(3 * seconds + 2 * MAX_RETRY_WAIT < shortest * 60, `three attempts of ${seconds} s do not fit in ${shortest} min`);
  });

  // The same setting fails a fetch that a step runs itself, so those try again too.
  test(`${file}: every git fetch in a step is tried three times`, () => {
    const lines = yml.split('\n');
    const fetches = lines.flatMap((line, i) => (/^ +(?:(?:- )?run: )?(?:if )?git fetch /.test(line) ? [i] : []));
    if (file === 'ci.yml') assert.ok(fetches.length >= 8, `found only ${fetches.length}`);
    assert.deepEqual(fetches.filter((i) => lines[i - 1].trim() !== 'for attempt in 1 2 3; do').map((i) => `${i + 1}: ${lines[i].trim()}`), []);
  });
}

// With one shared group, a merge to main cancels the weekly scan of main, which is
// the one that applies new queries to code that did not change.
test('codeql.yml: the weekly scan has its own concurrency group', () => {
  assert.match(workflowYml('codeql.yml'), /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\$\{\{ github\.event_name == 'schedule' && '-weekly' \|\| '' \}\}\n {2}cancel-in-progress: true$/m);
});

test('ci.yml: agent race shards start the slow packages first and together cover the entire module', () => {
  const body = ciJobs().get('test-agent-race');
  const run = body.match(/^ +run: CGO_ENABLED=1 .*retry-shard\.mjs .* -- (go test .+)$/m);
  assert.equal(run?.[1], 'go test -race -count=1 -timeout 30m ${{ matrix.first }} ${RACE_PACKAGES}');
  assert.deepEqual([...body.matchAll(/^ {10}- shard: (\d+)$/gm)].map((m) => m[1]), ['1', '2']);

  // Run the step itself on a stand-in for `go list`: every package must land in
  // exactly one shard, and a failed or empty list must fail the step.
  const step = body.split(/\n(?= {6}(?:- |#))/).find((s) => s.includes('- name: Choose the packages of this shard'));
  const script = step.slice(step.indexOf('run: |\n') + 7).replace(/^ {10}/gm, '');
  const pattern = /^ +SHARD_1: '(.+)'$/m.exec(step)[1];
  const mod = 'github.com/breeze-rmm/agent/';
  const all = ['cmd/breeze-agent', 'cmd/breeze-backup', 'internal/backup', 'internal/backup/bmr', 'internal/backupipc', 'internal/heartbeat', 'internal/yarascan/yarac'].map((p) => mod + p);
  const choose = (shard, goList) => {
    const root = mkdtempSync(join(tmpdir(), 'race-shard-'));
    const env = join(root, 'env');
    writeFileSync(env, '');
    // GitHub runs `shell: bash` with these options.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', `go() { ${goList}; }\n${script}`],
      { encoding: 'utf8', env: { PATH: process.env.PATH, SHARD: shard, SHARD_1: pattern, GITHUB_ENV: env } });
    return { status: r.status, packages: /^RACE_PACKAGES=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1].split(' ') };
  };
  const list = `printf '%s\\n' ${all.join(' ')}`;
  const [one, two] = [choose('1', list), choose('2', list)];
  assert.deepEqual([one.status, two.status], [0, 0]);
  assert.deepEqual(one.packages, ['cmd/breeze-backup', 'internal/backup', 'internal/backup/bmr', 'internal/heartbeat'].map((p) => mod + p));
  assert.deepEqual([...one.packages, ...two.packages].sort(), all);
  for (const broken of ['return 1', 'true']) assert.notEqual(choose('2', broken).status, 0, broken);
});

test('ci.yml: every flake-report upload overwrites (a "re-run failed jobs" attempt reuses the name)', () => {
  const uploads = ciYml.split(/\n(?= {6}- )/).filter((s) => /^\s+name: flake-report-/m.test(s));
  assert.equal(uploads.length, 6); // Two independent integration reports.
  for (const suffix of ['a', 'b']) {
    const name = 'flake-report-integration-${{ matrix.shard }}-' + suffix;
    assert.ok(uploads.some(s => s.includes(`name: ${name}\n`) && s.includes(`path: ${name}.json\n`)));
  }
  for (const s of uploads) {
    assert.match(s, /uses: actions\/upload-artifact@/);
    assert.match(s, /^\s+overwrite: true$/m, s);
  }
});

// ── Flake report schema 2 (W06a, #10750) ─────────────────────────────────
// The shepherd classifies a merge-queue failure from this report. Schema 1
// named no failing test when both attempts failed, so it could not tell a
// flake (different tests each attempt) from a real break (the same test).

const attempt = (code, failures, extra = {}) => ({
  code,
  failures,
  buildFailed: false,
  raceDetected: false,
  timedOut: false,
  unattributed: false,
  ...extra,
});

const ENV = {
  GITHUB_RUN_ID: '42451439098',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_JOB: 'test-web',
  GITHUB_SHA: 'c5e2ad9f61f07778d619156fbc70cadf1eb6c694',
  GITHUB_EVENT_NAME: 'merge_group',
  GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-11312-4514157ba45f374f45027ccbdabd3a86ffe0ae5c',
};

test("report v2 lists both attempts' failure ids when both fail", () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const logPath = join(cwd, 'two-failures.txt');
  writeFileSync(logPath, fixture('vitest-two-failures.txt'));
  const script = `process.stdout.write(require('fs').readFileSync(${JSON.stringify(logPath)}, 'utf8'));process.exit(1)`;
  const r = cli(['--runner', 'vitest', '--label', 'api-5', '--', process.execPath, '-e', script], { cwd, env: ENV });
  assert.equal(r.status, 1);
  const report = JSON.parse(readFileSync(join(cwd, 'flake-report-api-5.json'), 'utf8'));
  const expected = ids(parseFailures('vitest', fixture('vitest-two-failures.txt')));
  assert.equal(expected.length, 2);
  assert.equal(report.schema, 2);
  assert.equal(report.runner, 'vitest');
  assert.equal(report.noRetry, null);
  assert.deepEqual(report.first.failures, expected);
  assert.deepEqual(report.second.failures, expected);
  assert.equal(report.first.code, 1);
  assert.equal(report.second.code, 1);
  assert.equal(report.first.truncated, false);
  assert.deepEqual(report.provenance, {
    runId: '42451439098',
    runAttempt: '1',
    job: 'test-web',
    sha: 'c5e2ad9f61f07778d619156fbc70cadf1eb6c694',
    event: 'merge_group',
    ref: 'refs/heads/gh-readonly-queue/main/pr-11312-4514157ba45f374f45027ccbdabd3a86ffe0ae5c',
  });
  assert.deepEqual(V1(report), { label: 'api-5', attempts: 2, flaky: [], quarantined: [], exitCode: 1 });
});

test('noRetry names why no retry happened', () => {
  const ok = [{ id: 'src/a.test.ts > t', file: 'src/a.test.ts', pkg: null }];
  const rows = [
    [attempt(null, ok), {}, 'signal'],
    [attempt(1, ok, { buildFailed: true }), {}, 'build_failed'],
    [attempt(1, ok, { raceDetected: true }), {}, 'race'],
    [attempt(1, ok, { timedOut: true }), {}, 'go_timeout'],
    [attempt(2, []), {}, 'no_parsed_failures'],
    [attempt(1, ok), { budgetSkipped: true }, 'budget'],
    // A stall is killed by the wrapper (code null), but says so, not `signal`.
    [attempt(null, [], { stalled: true }), {}, 'stalled'],
  ];
  for (const [first, opts, want] of rows) assert.equal(noRetryReason(first, opts), want, want);
  // A retry happened (or attempt 1 passed): nothing to explain.
  assert.equal(noRetryReason(attempt(1, ok)), null);
  assert.equal(noRetryReason(attempt(0, [])), null);
});

test('noRetry reaches the CLI report: nothing parsed, and a budget skip', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const crash = cli(['--runner', 'vitest', '--label', 'integration-2', '--', process.execPath, '-e', 'process.exit(2)'], { cwd });
  assert.equal(crash.status, 2);
  const a = JSON.parse(readFileSync(join(cwd, 'flake-report-integration-2.json'), 'utf8'));
  assert.equal(a.noRetry, 'no_parsed_failures');
  assert.equal(a.second, null);
  assert.deepEqual(a.first.failures, []);
  const skip = cli(['--runner', 'vitest', '--label', 'api-6', '--budget-minutes', '0.0001', '--', process.execPath, '-e', FLAKY_VITEST], { cwd });
  assert.equal(skip.status, 1);
  const b = JSON.parse(readFileSync(join(cwd, 'flake-report-api-6.json'), 'utf8'));
  assert.equal(b.noRetry, 'budget');
  assert.deepEqual(b.first.failures, ['src/a.test.ts > suite > flaky one']);
});

test("v1 fields unchanged: flaky/quarantined/exitCode are the verdict's for every decide row", () => {
  const qf = { id: 'src/services/foo.test.ts > foo > flaky', file: 'src/services/foo.test.ts', pkg: null };
  const other = { id: 'src/services/bar.test.ts > bar > real', file: 'src/services/bar.test.ts', pkg: null };
  const q = { quarantine: new Set([qf.id]), changedFiles: new Set(['apps/api/src/other.ts']), paths: { prefix: 'apps/api/' } };
  const rows = [
    { first: attempt(1, [qf]), second: attempt(0, []) },
    { first: attempt(1, [qf]), second: attempt(1, [qf]) },
    { first: attempt(1, [qf]), second: attempt(null, []) },
    { first: attempt(2, []), second: null },
    { first: attempt(null, [qf]), second: null },
    { first: attempt(1, [qf], { raceDetected: true }), second: null },
    { first: attempt(1, [qf], { timedOut: true }), second: null },
    { first: attempt(1, [qf], { buildFailed: true }), second: null },
    { first: attempt(1, [qf]), second: attempt(1, [qf]), ...q },
    { first: attempt(1, [qf, other]), second: attempt(1, [qf]), ...q },
    { first: attempt(1, [qf]), second: attempt(1, [qf, other]), ...q },
  ];
  for (const row of rows) {
    const verdict = decide(row);
    const report = buildReport({
      label: 'api-1',
      runner: 'vitest',
      attempts: row.second ? 2 : 1,
      verdict,
      first: row.first,
      second: row.second,
      noRetry: null,
      env: {},
    });
    assert.deepEqual(
      { flaky: report.flaky, quarantined: report.quarantined, exitCode: report.exitCode },
      { flaky: verdict.flaky, quarantined: verdict.quarantined, exitCode: verdict.exitCode },
      JSON.stringify(row.first),
    );
  }
});

test('failure ids cap at 200', () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ id: `src/t${i}.test.ts > t`, file: `src/t${i}.test.ts`, pkg: null }));
  const verdict = decide({ first: attempt(1, many), second: attempt(1, many) });
  const report = buildReport({ label: 'api-1', runner: 'vitest', attempts: 2, verdict, first: attempt(1, many), second: attempt(1, many), noRetry: null, env: {} });
  assert.equal(report.first.failures.length, 200);
  assert.equal(report.first.truncated, true);
  assert.equal(report.second.failures.length, 200);
  assert.equal(report.second.truncated, true);
  assert.equal(report.first.failures[199], 'src/t199.test.ts > t');
  const few = buildReport({ label: 'api-1', runner: 'vitest', attempts: 1, verdict, first: attempt(1, many.slice(0, 200)), second: null, noRetry: null, env: {} });
  assert.equal(few.first.truncated, false);
  assert.equal(few.second, null);
});

test('report v2 carries each attempt\'s flags (the shepherd refuses a flake pair on them)', () => {
  const ok = [{ id: 'src/a.test.ts > t', file: 'src/a.test.ts', pkg: null }];
  const flags = { unattributed: true, buildFailed: true, raceDetected: true, timedOut: true };
  const first = attempt(1, ok, flags);
  const second = attempt(null, ok, flags);
  const verdict = decide({ first, second: null });
  const report = buildReport({ label: 'api-1', runner: 'vitest', attempts: 2, verdict, first, second, noRetry: null, env: {} });
  for (const a of [report.first, report.second]) {
    assert.deepEqual({ unattributed: a.unattributed, buildFailed: a.buildFailed, raceDetected: a.raceDetected, timedOut: a.timedOut }, flags);
  }
  assert.equal(report.second.code, null);
  // End to end: vitest's Unhandled Errors section marks the attempt unattributed.
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const script = `console.log('⎯ Unhandled Errors ⎯\\nError: boom\\n⎯ Failed Tests 1 ⎯\\n FAIL  src/a.test.ts > t');process.exit(1)`;
  const r = cli(['--runner', 'vitest', '--label', 'api-7', '--', process.execPath, '-e', script], { cwd });
  assert.equal(r.status, 1);
  const cliReport = JSON.parse(readFileSync(join(cwd, 'flake-report-api-7.json'), 'utf8'));
  assert.equal(cliReport.first.unattributed, true);
  assert.equal(cliReport.second.unattributed, true);
});

test('ledgerPaths is exported for the shepherd: vitest prefixes and the go module mapping', () => {
  assert.deepEqual(ledgerPaths('vitest-web', {}), { prefix: 'apps/web/' });
  // A migration or schema change touches every integration test, whatever its covers.
  assert.deepEqual(ledgerPaths('vitest-integration', {}), { prefix: 'apps/api/', sourceRoot: 'apps/api/src/', schemaRoots: ['apps/api/migrations/', 'apps/api/src/db/'] });
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  assert.deepEqual(ledgerPaths('go', { repoRoot, goDir: join(repoRoot, 'agent') }), { goModule: AGENT, goDir: 'agent' });
  assert.equal(ledgerPaths('portal', {}), null);
});

// ── Stall watchdog (#12113) ──────────────────────────────────────────────
//
// vitest's testTimeout/hookTimeout are timers inside the test worker, so they
// cannot end a run whose worker is not running timers (a synchronous loop, GC
// thrash, a teardown waiting on a pool). Nothing outside the worker did: a
// silent run held the job to its limit and named nothing. `--stall-minutes N`
// kills the whole run after N minutes with no output, names the last test file
// the output mentioned, and prints a resource heartbeat on the way so a later
// runner loss leaves a memory/load trail in the log.

test('lastTestFile: the last test file the output names, ANSI stripped', () => {
  const out = [
    '\x1b[32m✓\x1b[39m src/__tests__/integration/a.integration.test.ts \x1b[2m(7 tests)\x1b[22m',
    '\x1b[90mstdout\x1b[2m | src/__tests__/integration/aiAgentNarrative.integration.test.ts\x1b[2m > \x1b[22mnarrative > re-running',
    '[AiAgentSweepScheduler] schedule occurrence fanned out {',
    "  occurrenceKey: '2026-08-31T07:00@UTC',",
  ].join('\n');
  assert.equal(lastTestFile(out), 'src/__tests__/integration/aiAgentNarrative.integration.test.ts');
  assert.equal(lastTestFile('services/autopay/charging.integration.test.mts done'), 'services/autopay/charging.integration.test.mts');
  assert.equal(lastTestFile('no file here'), null);
  assert.equal(lastTestFile(''), null);
});

// Prints a vitest-shaped line, starts a grandchild that records its pid (the
// pnpm → vitest → fork tree), then goes silent forever.
const SILENT_HANG = `
const { spawn } = require('child_process');
const fs = require('fs');
fs.writeFileSync('runs', String(Number(fs.existsSync('runs') ? fs.readFileSync('runs', 'utf8') : 0) + 1));
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
fs.writeFileSync('grandchild.pid', String(g.pid));
console.log('stdout | src/__tests__/integration/stuck.integration.test.ts > suite > the hung one');
setInterval(() => {}, 1e6);
`;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('CLI --stall-minutes: a silent run is killed with its whole tree, named, not retried, exit 1', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  const started = Date.now();
  // 0.1 min = 6 s of silence: wide enough that a slow child start on a loaded
  // host cannot trip it before the child's first line.
  const r = cli(['--runner', 'vitest', '--label', 'integration-5', '--stall-minutes', '0.1', '--', process.execPath, '-e', SILENT_HANG], { cwd });
  const pidFile = join(cwd, 'grandchild.pid');
  const gpid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
  try {
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 60_000, 'the stall ended the run, not some outer timeout');
    assert.match(
      r.stdout,
      /^::error title=Test stall::integration-5: attempt 1: no test output for 0\.1 min; last test file in the output: src\/__tests__\/integration\/stuck\.integration\.test\.ts; killed the run, not retrying$/m,
    );
    // Not retried: a second attempt would only stall again.
    assert.equal(readFileSync(join(cwd, 'runs'), 'utf8'), '1');
    const report = JSON.parse(readFileSync(join(cwd, 'flake-report-integration-5.json'), 'utf8'));
    assert.equal(report.noRetry, 'stalled');
    assert.equal(report.first.stalled, true);
    assert.equal(report.attempts, 1);
    // The grandchild went down with the run, so it cannot hold the job open.
    assert.ok(gpid, 'the child never started its grandchild');
    let dead = !alive(gpid);
    for (let i = 0; i < 50 && !dead; i++) {
      spawnSync('sleep', ['0.1']);
      dead = !alive(gpid);
    }
    assert.ok(dead, 'grandchild survived the stall kill');
  } finally {
    if (gpid && alive(gpid)) process.kill(gpid, 'SIGKILL');
  }
});

// Prints at once, then every 100 ms for ~4 s, then passes: output keeps
// resetting the clock.
const CHATTY_PASS = `
let n = 0;
console.log('stdout | src/a.test.ts > start');
const t = setInterval(() => {
  console.log('stdout | src/a.test.ts > tick ' + n);
  if (++n === 40) { clearInterval(t); process.exit(0); }
}, 100);
`;

test('CLI --stall-minutes: steady output never trips it; heartbeat lines carry memory and load', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  // 0.05 min = 3 s: shorter than the run, far longer than any gap in it; the
  // heartbeat (every 1.5 s) still lands inside the run.
  const r = cli(['--runner', 'vitest', '--label', 'integration-6', '--stall-minutes', '0.05', '--', process.execPath, '-e', CHATTY_PASS], { cwd });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /Test stall/);
  assert.match(r.stdout, /^retry-shard: integration-6 heartbeat \+\d+\.\d min, last output \d+ s ago, mem free \d+\/\d+ MiB, load [\d.]+ [\d.]+ [\d.]+$/m);
  assert.equal(existsSync(join(cwd, 'flake-report-integration-6.json')), false);
});

test('CLI: rejects a --stall-minutes that is not a positive number', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-shard-'));
  for (const v of ['0', '-1', 'abc', '']) {
    assert.equal(cli(['--runner', 'vitest', '--label', 'x', '--stall-minutes', v, '--', 'true'], { cwd }).status, 2, v);
  }
  // The control: a valid value is accepted (an unknown option is also exit 2).
  assert.equal(cli(['--runner', 'vitest', '--label', 'x', '--stall-minutes', '10', '--', 'true'], { cwd }).status, 0);
});

const pairScript = fileURLToPath(new URL('./run-integration-pair.py', import.meta.url));
const stackA = {
  DATABASE_URL: 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test',
  DATABASE_URL_APP: 'postgresql://breeze_app:breeze_test@localhost:5433/breeze_test',
  REDIS_URL: 'redis://:breeze_test@localhost:6380',
};

// Exercise the actual entry point, including the wait status of a signalled child.
test('integration pair exits zero only when both processes succeed', () => {
  const child = `
    const [label, shard] = process.argv.slice(-2);
    const odd = label === 'integration-16-a';
    const urls = ['DATABASE_URL', 'DATABASE_URL_APP', 'REDIS_URL'].map(k => new URL(process.env[k]).port);
    require('node:assert/strict').deepEqual(urls, odd ? ['5433','5433','6380'] : ['5434','5434','6381']);
    // The second stack keeps the job's credentials (the test Redis has a password).
    const creds = ['DATABASE_URL', 'DATABASE_URL_APP', 'REDIS_URL'].map(k => { const u = new URL(process.env[k]); return u.username + ':' + u.password; });
    require('node:assert/strict').deepEqual(creds, ['breeze_test:breeze_test', 'breeze_app:breeze_test', ':breeze_test']);
    require('node:assert/strict').equal(shard, odd ? '--shard=31/32' : '--shard=32/32');
    const mode = process.env[odd ? 'ODD' : 'EVEN'];
    if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
    else process.exit(Number(mode));
  `;
  for (const [a, b, expected] of [['0', '0', 0], ['3', '0', 1], ['0', '4', 1], ['3', '4', 1], ['signal', '0', 1]]) {
    const r = spawnSync('python3', [pairScript, '16', process.execPath, '-e', child, '--', '--label', 'integration-16'], {
      encoding: 'utf8', env: { ...process.env, ...stackA, ODD: a, EVEN: b },
    });
    assert.equal(r.status, expected, r.stderr);
    assert.match(r.stdout, new RegExp(`integration-16-a shard=31/32 exit=${a === 'signal' ? -15 : a}\\n`));
    assert.match(r.stdout, new RegExp(`integration-16-b shard=32/32 exit=${b}\\n`));
  }
});

test('only the failing process retries, and its second failure stays red', t => {
  for (const repeat of [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), 'integration-pair-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const child = `
      const fs = require('node:fs');
      const even = process.argv.at(-1) === '--shard=2/32';
      fs.appendFileSync(even ? 'even' : 'odd', 'x');
      // Both first attempts must start before either can finish.
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(even ? 'odd' : 'even')) {
        if (Date.now() > deadline) throw Error('sibling did not start');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      if (even && (${repeat} || fs.statSync('even').size === 1)) {
        console.log(${JSON.stringify(fixture('vitest-two-failures.txt'))});
        process.exitCode = 1;
      }
    `;
    const r = spawnSync('python3', [pairScript, '1', process.execPath, SCRIPT, '--runner', 'vitest',
      '--label', 'integration-1', '--', process.execPath, '-e', child, '--'], {
      cwd, encoding: 'utf8', env: { ...process.env, ...stackA, CI_BASE_SHA: '' },
    });
    assert.equal(r.status, repeat ? 1 : 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(cwd, 'odd'), 'utf8'), 'x');
    assert.equal(readFileSync(join(cwd, 'even'), 'utf8'), 'xx');
    assert.equal(existsSync(join(cwd, 'flake-report-integration-1-a.json')), false);
    const report = JSON.parse(readFileSync(join(cwd, 'flake-report-integration-1-b.json')));
    assert.equal(report.attempts, 2);
    assert.equal(report.exitCode, repeat ? 1 : 0);
  }
});

for (const [signal, expected] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`integration pair replays finished and interrupted output on ${signal}`, t => {
    const cwd = mkdtempSync(join(tmpdir(), 'integration-pair-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const child = `
import os, signal, sys, time
from pathlib import Path
if sys.argv[-1] == '--shard=1/32':
    print('finished failure', flush=True)
    Path('pid').write_text(str(os.getpid()))
    sys.exit(3)

# Signal the wrapper only after the failed child has actually exited.
deadline = time.monotonic() + 5
while time.monotonic() < deadline:
    try:
        os.kill(int(Path('pid').read_text()), 0)
    except (FileNotFoundError, ValueError):
        pass
    except ProcessLookupError:
        break
    time.sleep(0.02)
else:
    sys.exit('failed sibling did not exit')

def received(signum, frame):
    print('received ${signal}', end='', flush=True)
    if signum == signal.SIGINT:
        sys.exit(0)

signal.signal(signal.${signal}, received)
print('still running', flush=True)
os.kill(os.getppid(), signal.${signal})
time.sleep(6)
print('grace expired')
`;
    const r = spawnSync('python3', [pairScript, '1', 'python3', '-c', child, '--label', 'integration-1'], {
      cwd, encoding: 'utf8', timeout: 12_000, killSignal: 'SIGKILL',
    });
    assert.match(r.stdout, /::group::integration-process integration-1-a shard=1\/32 exit=3\n\[\d+\] finished failure/);
    assert.match(r.stdout, /::group::integration-process integration-1-b shard=2\/32 exit=interrupted\n\[\d+\] still running/);
    assert.match(r.stdout, new RegExp(`received ${signal}\\nintegration-process-end integration-1-b`));
    assert.doesNotMatch(r.stdout, /grace expired/);
    assert.equal(r.status, expected, r.stderr);
  });
}

test('integration pair streams labelled failures before the slow child exits', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'integration-pair-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const lines = [
    ...fixture('vitest-two-failures.txt').split('\n').filter(line => line.includes('2 failed') || line.includes(' FAIL ')).slice(0, 2),
    '     × failed test', '     ✗ failed assertion', '::error::failure', '::warning::retry',
  ];
  const child = `
    if (process.argv.at(-1) === '--shard=1/32') {
      console.log(${JSON.stringify(lines.join('\n'))});
      process.exitCode = 1;
    } else {
      const fs = require('node:fs');
      const timeout = setTimeout(() => process.exit(4), 5000);
      const interval = setInterval(() => {
        if (fs.existsSync('release')) { clearTimeout(timeout); clearInterval(interval); }
      }, 20);
    }
  `;
  const pair = spawn('python3', [pairScript, '1', process.execPath, '-e', child, '--', '--label', 'integration-1'], { cwd });
  let output = '';
  pair.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (!output.includes('::group::') && lines.every(line => output.includes(`[integration-1-a] ${line}\n`))) {
      writeFileSync(join(cwd, 'release'), '');
    }
  });
  const [code] = await once(pair, 'close');
  assert.match(output, /integration-1-b shard=2\/32 exit=0/, output);
  assert.equal(code, 1);
});

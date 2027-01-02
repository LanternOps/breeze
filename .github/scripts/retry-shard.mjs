#!/usr/bin/env node
// Whole-shard retry with a flake report (W1, #10744).
//
// GitHub's merge queue has no retry: one flaky test fails a shard, `CI Success`
// goes red, the PR is ejected and every entry queued behind it rebuilds. This
// wrapper runs a test command and, when it failed with failures it can SEE,
// runs it exactly once more, always the whole shard. A subset would change
// test ordering and isolation, so a failure that needs the rest of the shard
// running beside it would pass the retry and read as a flake:
//   - vitest: the identical command;
//   - go: the identical command plus -count=1, because the test cache would
//     otherwise replay the passed packages and run only the failed ones.
// It never retries what it cannot see (no parsed failures: install error, DB
// not ready, a crash before the summary), shared schema drift, a build failure, a Go data race,
// a Go package that hit `go test -timeout`, or a signal-killed run. A test
// that fails on both attempts fails the job.
//
// `--budget-minutes N` (the job's timeout-minutes less its setup allowance)
// skips the retry when a second attempt as long as the first would not fit in
// what is left of N: a job that hits its timeout reports `cancelled` and hides
// the real failure. A skipped retry leaves attempt 1's failure standing.
//
// `--stall-minutes N` (#12113) kills an attempt that printed nothing for N
// minutes, with its whole process tree, and fails it with a `Test stall`
// annotation naming the last test file the output mentioned. vitest's
// testTimeout is a timer inside the test worker, so it cannot end a run whose
// worker is not running timers (a synchronous loop, GC thrash, a teardown
// waiting on a pool); without this such a run holds the job to its limit and
// names nothing. A stalled attempt is never retried. While armed, the wrapper
// also prints a heartbeat (free memory, load) every min(5 min, N/2), so a run
// whose runner is lost mid-step leaves a resource trail in the log.
//
//   node .github/scripts/retry-shard.mjs --runner vitest|go --label <name> \
//     [--go-dir <dir>] [--budget-minutes N] [--stall-minutes N] -- <command...>
//
// A test that fails both attempts may still pass the job when it is in the
// flaky ledger (.github/flaky-tests.json) AT THE BASE COMMIT ($CI_BASE_SHA)
// and the change touched neither it nor its sibling source — see
// flaky-ledger.mjs. No $CI_BASE_SHA → no quarantine.
//
// When the first attempt fails it writes flake-report-<label>.json (schema 2:
// the schema-1 {label, attempts, flaky, quarantined, exitCode} plus runner,
// each attempt's failure ids, why no retry ran, and the run's provenance — see
// buildReport) in the working directory,
// appends a table to $GITHUB_STEP_SUMMARY and prints a `::warning` per flaky
// test. The exit code is decide().exitCode.

import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { freemem, loadavg, tmpdir, totalmem } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { activeEntries, changedFiles, failureTouched, isQuarantined, loadBaseLedger } from './flaky-ledger.mjs';

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

// ── Failure parsing ──────────────────────────────────────────────────────

// Vitest's default reporter prints a `⎯⎯ Failed Suites N ⎯⎯` / `⎯⎯ Failed
// Tests N ⎯⎯` section after the run, one ` FAIL  <file> > <suite> > <test>`
// line per failure (` FAIL  <file> [ <file> ]` for a suite that failed to
// load). CI turns colour on (`CI` is set), so ANSI codes are stripped first.
// Only lines after the section header count: a test's console output can
// contain anything, including a line starting with FAIL.
const VITEST_SECTION = /Failed (?:Tests|Suites) \d+/;
const VITEST_FAIL = /^\s*FAIL\s+(\S.*?)\s*$/;

// `unattributed`: a failure the per-test parse cannot pin on a test —
// vitest's `Unhandled Errors` section exits 1 even when every test passed. It
// never blocks a retry; it stops quarantine from excusing the attempt, since
// the parsed failures would not explain the whole exit code. Text match
// anywhere (console noise included): a false hit only blocks quarantine.
const VITEST_UNHANDLED = /Unhandled (?:Errors?|Rejection)/;
// The integration guard (#12773) compares a file's starting and ending
// catalogs. Retrying on the same database could bless the leaked schema.
const SHARED_SCHEMA_DRIFT = /This file left \d+ shared schema object\(s\) different from how it found them \(#12773\)/;

function parseVitest(output) {
  const failures = [];
  const seen = new Set();
  let inSummary = false;
  let unattributed = false;
  let schemaDrift = false;
  for (const raw of output.split('\n')) {
    const line = raw.replace(ANSI, '').replace(/\r$/, '');
    if (VITEST_UNHANDLED.test(line)) unattributed = true;
    if (SHARED_SCHEMA_DRIFT.test(line)) schemaDrift = true;
    if (VITEST_SECTION.test(line)) {
      inSummary = true;
      continue;
    }
    if (!inSummary) continue;
    const m = VITEST_FAIL.exec(line);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    // Split on the first ` > ` only: test names may contain ` > ` themselves.
    const head = m[1].split(' > ')[0];
    failures.push({ id: m[1], file: head.replace(/\s+\[.*\]$/, '').trim(), pkg: null });
  }
  return { failures, buildFailed: false, raceDetected: false, timedOut: false, unattributed, ...(schemaDrift && { schemaDrift }) };
}

// `go test -json` events. A failing subtest also fails its parent; the parent
// is dropped when a descendant failed (it adds nothing and would stop a
// subtest from ever being matched on its own), and a package-level fail is
// reported only when no test in that package failed (TestMain, a panic, a
// timeout). Build/setup failures are never retried, and neither is a data
// race: the race detector reports an interleaving that happened, so a clean
// second attempt would only hide a real (intermittent) bug. Nor is a package
// that hit `go test -timeout` (`panic: test timed out after …`, column 0 —
// t.Log output is indented): it already used the whole timeout, so a second
// run of it cannot fit in the job.
const GO_BUILD_FAILED = /^FAIL\t\S+ \[(?:build|setup) failed\]/;
const GO_DATA_RACE = 'WARNING: DATA RACE';
const GO_TIMED_OUT = /^panic: test timed out after /m;

// The package-level fail is deduped out of `failures` when a test in that
// package failed (the test's failure already names it). That must not let a failing
// package look fully explained by its failed tests, so `unattributed` is set
// when a FAILED package shows anything beyond ordinary test failures:
//   - a panic (`panic: …` at column 0, which t.Log never produces — the rest
//     of the package's tests never ran), a `-timeout` (`test timed out`), or
//     `[setup failed]`, in any of the package's output;
//   - a package-level output line (no Test) that is not standard go test
//     framing, e.g. TestMain reporting a leak after m.Run();
// and, in any package, a test that emitted `run` without ever reaching
// pass/fail/skip.
const GO_PANIC_LINE = /^panic: /m;
const GO_PKG_MARKER = /test timed out after|\[setup failed\]/;
const GO_STANDARD_PKG_LINE = [
  /^$/,
  /^(?:PASS|FAIL)$/,
  /^ok\s+\S+/,
  /^FAIL\t\S+\t[\d.]+s(?:\t.*)?$/,
  /^\?\s+\S+\s+\[no test files\]$/,
  /^coverage: /,
  /^exit status \d+$/,
  /^testing: warning: no tests to run$/,
  /^(?:=== (?:RUN|PAUSE|CONT|NAME)|--- (?:FAIL|PASS|SKIP):) /,
];

function goUnattributed(pkgLines, markers, failedPkgs, started, finished) {
  for (const key of started) if (!finished.has(key)) return true;
  for (const pkg of failedPkgs) {
    if (markers.has(pkg)) return true;
    for (const line of pkgLines.get(pkg) ?? []) {
      if (!GO_STANDARD_PKG_LINE.some((re) => re.test(line))) return true;
    }
  }
  return false;
}

function parseGo(output) {
  const fails = [];
  let buildFailed = false;
  let raceDetected = false;
  let timedOut = false;
  const pkgLines = new Map(); // package-level (no Test) output lines
  const markers = new Set(); // packages with a panic/timeout/setup-failed line
  const failedPkgs = new Set();
  const started = new Set();
  const finished = new Set();
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) {
      if (line.includes(GO_DATA_RACE)) raceDetected = true;
      continue;
    }
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      if (line.includes(GO_DATA_RACE)) raceDetected = true;
      continue;
    }
    if (typeof ev.Output === 'string' && ev.Output.includes(GO_DATA_RACE)) raceDetected = true;
    if (ev.Action === 'build-fail') buildFailed = true;
    if (ev.Action === 'output' && typeof ev.Output === 'string' && GO_BUILD_FAILED.test(ev.Output)) buildFailed = true;
    if (ev.Package && ev.Action === 'output' && typeof ev.Output === 'string') {
      if (GO_PANIC_LINE.test(ev.Output) || GO_PKG_MARKER.test(ev.Output)) markers.add(ev.Package);
      if (GO_TIMED_OUT.test(ev.Output)) timedOut = true;
      if (!ev.Test) {
        if (!pkgLines.has(ev.Package)) pkgLines.set(ev.Package, []);
        pkgLines.get(ev.Package).push(...ev.Output.replace(/\r/g, '').split('\n').filter((l) => l !== ''));
      }
    }
    if (ev.Package && ev.Test) {
      const key = `${ev.Package}\0${ev.Test}`;
      if (ev.Action === 'run') started.add(key);
      if (['pass', 'fail', 'skip'].includes(ev.Action)) finished.add(key);
    }
    if (ev.Action !== 'fail' || !ev.Package) continue;
    if (!ev.Test) failedPkgs.add(ev.Package);
    if (ev.FailedBuild) buildFailed = true;
    fails.push({ pkg: ev.Package, test: ev.Test ?? null });
  }
  const failedTests = fails.filter((f) => f.test);
  const failures = [];
  const seen = new Set();
  for (const f of fails) {
    let id;
    if (f.test) {
      const hasFailingChild = failedTests.some((o) => o.pkg === f.pkg && o.test.startsWith(`${f.test}/`));
      if (hasFailingChild) continue;
      id = `${f.pkg}.${f.test}`;
    } else {
      if (failedTests.some((o) => o.pkg === f.pkg)) continue;
      id = f.pkg;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    failures.push({ id, file: null, pkg: f.pkg });
  }
  const unattributed = goUnattributed(pkgLines, markers, failedPkgs, started, finished);
  return { failures, buildFailed, raceDetected, timedOut, unattributed };
}

export function parseFailures(runner, output) {
  if (runner === 'vitest') return parseVitest(output);
  if (runner === 'go') return parseGo(output);
  throw new Error(`unknown runner: ${runner}`);
}

// ── Decision ─────────────────────────────────────────────────────────────

// Pure: called with `second: null` to ask whether to retry, then again with
// the second attempt's result for the final verdict.
//
// Quarantine applies only after a real second attempt failed with parsed
// failures and nothing else (no signal, build failure, data race, and no
// unattributed failure on EITHER attempt), and only when `changedFiles` is
// known: every failure must be in `quarantine` (see isQuarantined) with its
// file/package untouched (failureTouched, `paths` maps it to a repo-relative
// path). Otherwise the second attempt's exit code stands. A quarantined
// verdict still reports as flaky the first-attempt failures that passed on
// the retry.
export function decide({ first, second, quarantine = new Set(), changedFiles = null, paths = {} }) {
  const none = { flaky: [], quarantined: [] };
  if (first.code === 0) return { exitCode: 0, retry: false, ...none };
  if (first.code === null || first.buildFailed || first.raceDetected || first.timedOut || first.schemaDrift || first.failures.length === 0) {
    return { exitCode: first.code ?? 1, retry: false, ...none };
  }
  if (!second) return { exitCode: first.code, retry: true, ...none };
  if (second.code === 0) {
    return { exitCode: 0, retry: true, flaky: [...new Set(first.failures.map((f) => f.id))], quarantined: [] };
  }
  const failed = { exitCode: second.code ?? 1, retry: true, ...none };
  if (second.code === null || second.buildFailed || second.raceDetected || second.schemaDrift || second.unattributed || first.unattributed) return failed;
  if (changedFiles === null || quarantine.size === 0 || second.failures.length === 0) return failed;
  const blocking = second.failures.filter((f) => !isQuarantined(f, quarantine) || failureTouched(f, changedFiles, paths));
  if (blocking.length) return failed;
  const secondIds = new Set(second.failures.map((f) => f.id));
  return {
    exitCode: 0,
    retry: true,
    flaky: [...new Set(first.failures.map((f) => f.id))].filter((id) => !secondIds.has(id)),
    quarantined: [...secondIds],
  };
}

// Pure: null when a second attempt as long as the first fits in what is left
// of the budget, else why not. `elapsedMs` is the wrapper's time so far
// (attempt 1 included); `budgetMinutes` null → no budget.
export function budgetSkipReason({ budgetMinutes, elapsedMs, attemptMs }) {
  if (budgetMinutes === null || budgetMinutes === undefined) return null;
  const remainingMs = budgetMinutes * 60_000 - elapsedMs;
  if (attemptMs <= remainingMs) return null;
  const min = (ms) => `${(Math.max(ms, 0) / 60_000).toFixed(1)} min`;
  return `attempt 1 took ${min(attemptMs)} but only ${min(remainingMs)} of the ${budgetMinutes}-min retry budget is left, so a second attempt would hit the job timeout; attempt 1's failure stands`;
}

// ── Stall watchdog (#12113) ──────────────────────────────────────────────

// vitest names a file on its result line (` ✓ <file> (N tests)`) and on every
// console line (`stdout | <file> > <suite> > <test>`), so the last one in the
// output is the file that was running or had just finished. It is a lead, not
// proof: a file that hangs before printing anything is not named.
const TEST_FILE = /[\w./@-]+\.test\.[cm]?[jt]sx?\b/g;

export function lastTestFile(output) {
  const matches = String(output).replace(ANSI, '').match(TEST_FILE);
  return matches ? matches[matches.length - 1] : null;
}

const heartbeatLine = (label, elapsedMs, silentMs) => {
  const mib = (b) => Math.round(b / 1_048_576);
  const load = loadavg().map((l) => l.toFixed(2)).join(' ');
  return `retry-shard: ${label} heartbeat +${(elapsedMs / 60_000).toFixed(1)} min, last output ${Math.round(silentMs / 1000)} s ago, mem free ${mib(freemem())}/${mib(totalmem())} MiB, load ${load}\n`;
};

// A signal to the attempt's whole process group (pnpm → vitest → its forks);
// the child alone when the group is already gone or was never made.
function signalTree(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }
}

// ── Ledger context ───────────────────────────────────────────────────────

// The ledger runner for a wrapped step: vitest by its label's job prefix
// (`api-3` → vitest-api), go always `go`. Unknown → null → nothing quarantined.
const VITEST_LABELS = { api: 'vitest-api', web: 'vitest-web', integration: 'vitest-integration' };

export function ledgerRunner(runner, label) {
  if (runner === 'go') return 'go';
  if (runner !== 'vitest') return null;
  const m = /^([a-z]+)-/.exec(label);
  return (m && VITEST_LABELS[m[1]]) || null;
}

// Repo-relative path mapping for failureTouched: vitest files are relative to
// the package (vitest-api/-integration run in apps/api, vitest-web in
// apps/web); go packages map through the module path in <go-dir>/go.mod.
export function ledgerPaths(ledger, { repoRoot, goDir }) {
  if (ledger === 'vitest-api') return { prefix: 'apps/api/' };
  // An integration test exercises far beyond its sibling: without a declared
  // `covers`, any non-test change under apps/api/src/ touches it. A migration
  // or schema change touches every integration test, `covers` or not.
  if (ledger === 'vitest-integration') return { prefix: 'apps/api/', sourceRoot: 'apps/api/src/', schemaRoots: ['apps/api/migrations/', 'apps/api/src/db/'] };
  if (ledger === 'vitest-web') return { prefix: 'apps/web/' };
  if (ledger !== 'go') return null;
  try {
    const mod = /^module\s+(\S+)/m.exec(readFileSync(join(goDir, 'go.mod'), 'utf8'));
    const dir = relative(repoRoot, goDir).split('\\').join('/');
    if (!mod || dir.startsWith('..')) return null;
    return { goModule: mod[1], goDir: dir };
  } catch {
    return null;
  }
}

function quarantineContext({ runner, label, goDir }) {
  const none = { quarantine: new Set(), changedFiles: null, paths: {} };
  const ledger = ledgerRunner(runner, label);
  const baseSha = process.env.CI_BASE_SHA ?? '';
  if (!ledger || !baseSha) return none;
  const repoRoot = process.cwd();
  const paths = ledgerPaths(ledger, { repoRoot, goDir });
  if (!paths) return none;
  const today = new Date().toISOString().slice(0, 10);
  const active = activeEntries(loadBaseLedger({ baseSha, repoRoot }), ledger, today);
  if (active.length === 0) return none;
  const quarantine = new Set(active.map((e) => e.id));
  paths.covers = new Map(active.filter((e) => e.covers).map((e) => [e.id, e.covers]));
  const changed = changedFiles({ baseSha, repoRoot });
  if (changed === null) {
    process.stdout.write(`::notice title=Quarantine disabled::${escapeData(`${label}: cannot diff ${baseSha}..HEAD, so no test is quarantined`)}\n`);
  }
  return { quarantine, changedFiles: changed, paths };
}

// ── Go retry command ─────────────────────────────────────────────────────

// `command` starts with `go test`. Placed first, so a later -count of the
// command's own still wins.
export function goRetryCommand(command) {
  return [command[0], command[1], '-count=1', ...command.slice(2)];
}

// ── CLI ──────────────────────────────────────────────────────────────────

class UsageError extends Error {}

function parseCli(argv) {
  const sep = argv.indexOf('--');
  if (sep === -1) throw new UsageError('missing `--` before the command');
  const opts = { runner: null, label: null, goDir: '.', budgetMinutes: null, stallMinutes: null };
  const minuteFlags = { '--budget-minutes': 'budgetMinutes', '--stall-minutes': 'stallMinutes' };
  const flags = argv.slice(0, sep);
  for (let i = 0; i < flags.length; i++) {
    const [k, v] = [flags[i], flags[i + 1]];
    if (k === '--runner') opts.runner = v;
    else if (k === '--label') opts.label = v;
    else if (k === '--go-dir') opts.goDir = v;
    else if (k in minuteFlags) opts[minuteFlags[k]] = v === undefined ? null : Number(v);
    else throw new UsageError(`unknown option ${k}`);
    if (v === undefined) throw new UsageError(`${k} needs a value`);
    if (k in minuteFlags) {
      const n = opts[minuteFlags[k]];
      if (v.trim() === '' || !Number.isFinite(n) || n <= 0) throw new UsageError(`${k} must be a positive number`);
    }
    i++;
  }
  const command = argv.slice(sep + 1);
  if (!['vitest', 'go'].includes(opts.runner)) throw new UsageError('--runner must be vitest or go');
  if (!opts.label || !/^[A-Za-z0-9._-]+$/.test(opts.label)) throw new UsageError('--label is required ([A-Za-z0-9._-])');
  if (command.length === 0) throw new UsageError('no command after `--`');
  if (opts.runner === 'go' && (basename(command[0]) !== 'go' || command[1] !== 'test')) {
    throw new UsageError('the go runner wraps `go test ...` only');
  }
  return { ...opts, command };
}

// setup.ts writes one line per file. Keep missing or corrupt measurements
// distinct from zero, including when Vitest exits before its duration summary.
function hookTotals(path) {
  const totals = { resetMs: 0, resets: 0, catalogMs: 0, snapshots: 0 };
  try {
    for (const line of readFileSync(path, 'utf8').trim().split('\n')) {
      const row = JSON.parse(line);
      for (const key of Object.keys(totals)) {
        if (!Number.isFinite(row[key]) || row[key] < 0) throw new Error('bad hook timing');
        totals[key] += row[key];
      }
    }
    return { ...totals, resetMs: Math.round(totals.resetMs), catalogMs: Math.round(totals.catalogMs) };
  } catch {
    return { resetMs: null, resets: null, catalogMs: null, snapshots: null };
  }
}

function integrationProfile(path, output, label, attempt) {
  // Vitest's tests duration includes the hooks above. Do not add them again.
  const summary = /^\s*Duration\s+(\d+(?:\.\d+)?m?s)\s+\(([^)\n]+)\)/m.exec(output.replace(ANSI, ''));
  const ms = (value) => value ? Math.round(parseFloat(value) * (value.endsWith('ms') ? 1 : 1000)) : null;
  const phases = summary?.[2] ?? '';
  const importMs = ms(/\bimport\s+(\d+(?:\.\d+)?m?s)\b/.exec(phases)?.[1]);
  const testsMs = ms(/\btests\s+(\d+(?:\.\d+)?m?s)\b/.exec(phases)?.[1]);
  return { schema: 1, label, attempt, ...hookTotals(path), importMs, testsMs, durationMs: ms(summary?.[1]) };
}

// Runs one attempt with stdin inherited, teeing stdout/stderr to temp files.
// For go, stdout is `-json` events: each event's Output is re-printed so the
// log reads like plain `go test -v`.
// With `stallMinutes`, the child leads its own process group so a stall can
// take down every descendant, and the result carries `stalled`.
function runAttempt(command, { cwd, runner, label, attempt = 1, stallMinutes = null }) {
  return new Promise((done) => {
    const dir = mkdtempSync(join(tmpdir(), 'retry-shard-'));
    const outPath = join(dir, 'stdout');
    const errPath = join(dir, 'stderr');
    const out = createWriteStream(outPath);
    const err = createWriteStream(errPath);
    let interrupted = false;
    let pending = '';
    // `go test -json` interleaves events from packages running in parallel;
    // plain `go test` prints each package's output as one block when it ends.
    // Buffer per package and flush on the package's final event to match.
    const buffers = new Map();
    const flush = (pkg) => {
      const buf = buffers.get(pkg);
      if (buf) process.stdout.write(buf.join(''));
      buffers.delete(pkg);
    };
    const printGoLine = (line) => {
      if (line.startsWith('{')) {
        let ev = null;
        try {
          ev = JSON.parse(line);
        } catch {
          // not an event — print as-is below
        }
        if (ev) {
          if (typeof ev.Output === 'string') {
            if (ev.Package) {
              if (!buffers.has(ev.Package)) buffers.set(ev.Package, []);
              buffers.get(ev.Package).push(ev.Output);
            } else {
              process.stdout.write(ev.Output);
            }
          }
          if (ev.Package && !ev.Test && ['pass', 'fail', 'skip'].includes(ev.Action)) flush(ev.Package);
          return;
        }
      }
      process.stdout.write(`${line}\n`);
    };

    const watch = stallMinutes !== null;
    const profilePath = ledgerRunner(runner, label) === 'vitest-integration' ? join(dir, 'profile.jsonl') : null;
    const env = profilePath ? { ...process.env, BREEZE_INTEGRATION_PROFILE: profilePath } : process.env;
    const child = spawn(command[0], command.slice(1), { cwd, env, stdio: ['inherit', 'pipe', 'pipe'], detached: watch });
    // In its own group the child no longer receives the terminal's or the
    // runner's signals with us, so forward them to the whole group. One
    // SIGKILL fallback per attempt, however many signals arrive: anything
    // still holding the pipes after the grace period is not exiting.
    let hardKill = null;
    const killGroup = (sig, graceMs = 10_000) => {
      signalTree(child, sig);
      hardKill ??= setTimeout(() => signalTree(child, 'SIGKILL'), graceMs);
    };
    const forward = (sig) => {
      // The pair wrapper allows two seconds before killing this process. Give its
      // detached workers one second, even if a previous stall armed a longer timer.
      const paired = process.env.BREEZE_INTEGRATION_PAIR === '1';
      if (paired && !interrupted) {
        clearTimeout(hardKill);
        hardKill = null;
      }
      interrupted = true;
      if (watch) killGroup(sig, paired ? 1000 : 10_000);
      else child.kill(sig);
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);

    // Every chunk resets the clock. The tail of the output is kept so a stall
    // can name the last test file without re-reading the temp files.
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    let tail = '';
    let stalled = false;
    let watchdog = null;
    let heartbeat = null;
    const seen = (chunk) => {
      lastOutputAt = Date.now();
      if (watch) tail = (tail + chunk.toString('utf8')).slice(-16_384);
    };
    if (watch) {
      const stallMs = stallMinutes * 60_000;
      heartbeat = setInterval(() => {
        const t = Date.now();
        process.stdout.write(heartbeatLine(label, t - startedAt, t - lastOutputAt));
      }, Math.min(5 * 60_000, stallMs / 2));
      watchdog = setInterval(() => {
        if (stalled || Date.now() - lastOutputAt < stallMs) return;
        stalled = true;
        const t = Date.now();
        process.stdout.write(heartbeatLine(label, t - startedAt, t - lastOutputAt));
        process.stdout.write(
          `::error title=Test stall::${escapeData(`${label}: attempt ${attempt}: no test output for ${stallMinutes} min; last test file in the output: ${lastTestFile(tail) ?? 'none'}; killed the run, not retrying`)}\n`,
        );
        killGroup('SIGTERM');
      }, Math.min(15_000, Math.max(stallMs / 6, 100)));
    }

    child.stdout.on('data', (chunk) => {
      seen(chunk);
      out.write(chunk);
      if (runner !== 'go') {
        process.stdout.write(chunk);
        return;
      }
      const lines = (pending + chunk.toString('utf8')).split('\n');
      pending = lines.pop();
      for (const l of lines) printGoLine(l);
    });
    child.stderr.on('data', (chunk) => {
      seen(chunk);
      err.write(chunk);
      process.stderr.write(chunk);
    });

    let spawnError = null;
    child.on('error', (e) => {
      spawnError = e;
    });
    child.on('close', (code, signal) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      clearInterval(watchdog);
      clearInterval(heartbeat);
      clearTimeout(hardKill);
      // `close` means the pipes closed, not that the group is empty: a member
      // that holds no pipe and ignored SIGTERM would outlive the attempt.
      if (watch && (stalled || interrupted)) signalTree(child, 'SIGKILL');
      if (pending) printGoLine(pending);
      for (const pkg of [...buffers.keys()]) flush(pkg);
      if (spawnError) process.stderr.write(`retry-shard: cannot run ${command[0]}: ${spawnError.message}\n`);
      let closed = 0;
      const finish = () => {
        if (++closed < 2) return;
        const output = `${readFileSync(outPath, 'utf8')}\n${readFileSync(errPath, 'utf8')}`;
        if (profilePath) {
          const profile = integrationProfile(profilePath, output, label, attempt);
          process.stdout.write(`integration-profile: ${JSON.stringify(profile)}\n`);
        }
        rmSync(dir, { recursive: true, force: true });
        // A stalled run is a failure whatever the child exited with on SIGTERM.
        const exit = spawnError ? 127 : signal || interrupted || stalled ? null : code;
        done({ code: exit, output, stalled });
      };
      out.end(finish);
      err.end(finish);
    });
  });
}

const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

// ── Flake report (schema 2, W06a #10750) ─────────────────────────────────

const MAX_REPORT_IDS = 200;

// Why attempt 1 was not retried, in decide()'s order; null when it was (or
// when attempt 1 passed). `budgetSkipped`: decide() wanted a retry and
// --budget-minutes refused it.
export function noRetryReason(first, { budgetSkipped = false } = {}) {
  if (first.code === 0) return null;
  if (first.stalled) return 'stalled';
  if (first.code === null) return 'signal';
  if (first.buildFailed) return 'build_failed';
  if (first.raceDetected) return 'race';
  if (first.timedOut) return 'go_timeout';
  if (first.schemaDrift) return 'schema_drift';
  if (first.failures.length === 0) return 'no_parsed_failures';
  if (budgetSkipped) return 'budget';
  return null;
}

const reportAttempt = (a) => {
  const ids = [...new Set(a.failures.map((f) => f.id))];
  return {
    code: a.code,
    failures: ids.slice(0, MAX_REPORT_IDS),
    truncated: ids.length > MAX_REPORT_IDS,
    unattributed: Boolean(a.unattributed),
    buildFailed: Boolean(a.buildFailed),
    raceDetected: Boolean(a.raceDetected),
    timedOut: Boolean(a.timedOut),
    stalled: Boolean(a.stalled),
    ...(a.schemaDrift && { schemaDrift: true }),
  };
};

// Pure. The schema-1 fields (label, attempts, flaky, quarantined, exitCode)
// keep their meaning; `first`/`second` name each attempt's failures so a
// reader can tell a flake (disjoint ids) from a repeat (the same id twice).
export function buildReport({ label, runner, attempts, verdict, first, second, noRetry, env }) {
  const v = (k) => env[k] ?? null;
  return {
    schema: 2,
    label,
    runner,
    attempts,
    exitCode: verdict.exitCode,
    flaky: verdict.flaky,
    quarantined: verdict.quarantined,
    first: reportAttempt(first),
    second: second ? reportAttempt(second) : null,
    noRetry,
    provenance: {
      runId: v('GITHUB_RUN_ID'),
      runAttempt: v('GITHUB_RUN_ATTEMPT'),
      job: v('GITHUB_JOB'),
      sha: v('GITHUB_SHA'),
      event: v('GITHUB_EVENT_NAME'),
      ref: v('GITHUB_REF'),
    },
  };
}

function writeReport({ label, runner, attempts, verdict, first, second, noRetry }) {
  const firstFailures = first.failures;
  const report = buildReport({ label, runner, attempts, verdict, first, second, noRetry, env: process.env });
  writeFileSync(`flake-report-${label}.json`, `${JSON.stringify(report, null, 2)}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const code = (id) => `\`${id.replace(/`/g, "'")}\``;
  const lines = [
    `### Test retry: ${label}`,
    '',
    '| Label | Attempts | Exit | Flaky | Quarantined |',
    '| --- | --- | --- | --- | --- |',
    `| ${label} | ${attempts} | ${verdict.exitCode} | ${verdict.flaky.length} | ${verdict.quarantined.length} |`,
    '',
  ];
  if (verdict.flaky.length) lines.push('Failed, then passed on retry:', '', ...verdict.flaky.map((id) => `- ${code(id)}`), '');
  if (verdict.quarantined.length) lines.push('Quarantined:', '', ...verdict.quarantined.map((id) => `- ${code(id)}`), '');
  if (!verdict.flaky.length && firstFailures.length) {
    lines.push('Failed on attempt 1:', '', ...firstFailures.slice(0, 50).map((f) => `- ${code(f.id)}`), '');
  }
  appendFileSync(summary, `${lines.join('\n')}\n`);
}

// performance.now() counts from process start, so elapsed includes startup.
const now = () => performance.now();

async function main(argv) {
  let opts;
  try {
    opts = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`retry-shard: ${e.message}\nusage: retry-shard.mjs --runner vitest|go --label <name> [--go-dir <dir>] [--budget-minutes N] [--stall-minutes N] -- <command...>\n`);
    return 2;
  }
  const { runner, label } = opts;
  let command = opts.command;
  const cwd = runner === 'go' ? resolve(opts.goDir) : process.cwd();
  if (runner === 'go' && !command.includes('-json')) command = [command[0], 'test', '-json', ...command.slice(2)];

  const attemptOpts = { cwd, runner, label, stallMinutes: opts.stallMinutes };
  const firstStart = now();
  const first = await runAttempt(command, attemptOpts);
  const firstMs = now() - firstStart;
  const p1 = parseFailures(runner, first.output);
  const firstResult = { code: first.code, stalled: first.stalled, ...p1 };
  if (p1.raceDetected && first.code !== 0) {
    process.stdout.write(
      `::error title=Data race::${escapeData(`${label}: the race detector reported a data race; not retrying (a clean re-run would hide it)`)}\n`,
    );
  }
  if (p1.timedOut && first.code !== 0) {
    process.stdout.write(
      `::error title=Test timeout::${escapeData(`${label}: a package hit the go test -timeout; not retrying (a second run of it cannot fit in the job)`)}\n`,
    );
  }
  let verdict = decide({ first: firstResult, second: null });
  let attempts = 1;
  let secondResult = null;
  let budgetSkipped = false;
  if (verdict.retry) {
    const why = budgetSkipReason({ budgetMinutes: opts.budgetMinutes, elapsedMs: now(), attemptMs: firstMs });
    if (why) {
      process.stdout.write(`::error title=Retry skipped::${escapeData(`${label}: ${why}`)}\n`);
      verdict = { ...verdict, retry: false };
      budgetSkipped = true;
    }
  }

  if (verdict.retry) {
    const retryCommand = runner === 'go' ? goRetryCommand(command) : command;
    const n = p1.failures.length;
    process.stdout.write(
      `::warning title=Retrying test shard::${escapeData(`${label}: attempt 1 failed with ${n} failing test(s); re-running the whole shard once`)}\n`,
    );
    const second = await runAttempt(retryCommand, { ...attemptOpts, attempt: 2 });
    attempts = 2;
    const p2 = parseFailures(runner, second.output);
    secondResult = { code: second.code, stalled: second.stalled, ...p2 };
    // The ledger is consulted only when the second attempt failed too.
    const ctx = second.code === 0 ? {} : quarantineContext({ runner, label, goDir: cwd });
    verdict = decide({ first: firstResult, second: secondResult, ...ctx });
  }

  if (first.code !== 0) {
    if (p1.schemaDrift || secondResult?.schemaDrift) {
      process.stdout.write(`::error title=Shared schema drift::${label}: the test changed the shared database schema. Fix the leak and rerun on a clean database.\n`);
    }
    const noRetry = attempts === 2 ? null : noRetryReason(firstResult, { budgetSkipped });
    writeReport({ label, runner, attempts, verdict, first: firstResult, second: secondResult, noRetry });
  }
  for (const id of verdict.flaky) process.stdout.write(`::warning title=Flaky test::${escapeData(id)}\n`);
  for (const id of verdict.quarantined) process.stdout.write(`::warning title=Quarantined test::${escapeData(id)}\n`);
  return verdict.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
